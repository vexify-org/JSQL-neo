/* audit23 S6 回归测试：Mongo 线协议 / CRUD / 聚合 / 索引 15 条缺陷（A23-S6-01..15）
 *
 * 运行：node test/audit23-s6.test.js（仅 Node 内置模块 + 仓库自身代码，无 NODE_PATH 依赖）
 * 协议场景直连内部 mongo_server 的 _dispatch（裸命令路径），不依赖外部 mongodb 驱动。
 */
const assert = require('assert');
const net = require('net');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createMongoServer } = require(path.join(ROOT, 'lib', 'mongo_server.js'));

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

/** 调用 _dispatch，把抛出的协议错误归一为 { __thrown, ok:0, code, errmsg }，便于断言。 */
async function dispatch(srv, cmd, body) {
  try { return await srv._dispatch(cmd, body); }
  catch (e) { return { __thrown: true, ok: 0, code: e && e.code, errmsg: (e && e.message) || String(e) }; }
}

(async () => {
  // ---------- A23-S6-01：$type 操作数为类型数组（多类型白名单）任一命中即匹配 ----------
  await t('A23-S6-01 $type 类型数组白名单：字符串/数值字段均可命中', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1, s: 'abc', n: 5 }] });
      const hitStr = await dispatch(srv, 'find', { find: 'x', $db: 't', filter: { s: { $type: ['string', 'int'] } } });
      const hitNum = await dispatch(srv, 'find', { find: 'x', $db: 't', filter: { n: { $type: ['string', 'int'] } } });
      assert.strictEqual(hitStr.cursor.firstBatch.length, 1, '字符串字段应被 string 类型命中');
      assert.strictEqual(hitNum.cursor.firstBatch.length, 1, '数值字段应被 int 类型命中');
      // 标量形态回归：单类型别名仍按既有口径匹配
      const scalar = await dispatch(srv, 'find', { find: 'x', $db: 't', filter: { n: { $type: 'int' } } });
      assert.strictEqual(scalar.cursor.firstBatch.length, 1, '标量 $type:int 仍应命中');
      const miss = await dispatch(srv, 'find', { find: 'x', $db: 't', filter: { n: { $type: ['string', 'bool'] } } });
      assert.strictEqual(miss.cursor.firstBatch.length, 0, '数组内无匹配类型时不命中');
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-02：findAndModify upsert 回包 lastErrorObject.upserted ----------
  await t('A23-S6-02 fam upsert 插入回包携带 upserted 主键', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [] });
      const r = await dispatch(srv, 'findAndModify', {
        findAndModify: 'x', $db: 't', query: { _id: 99 }, update: { $set: { a: 1 } }, upsert: true, new: true,
      });
      const leo = r.lastErrorObject || {};
      assert.strictEqual(leo.updatedExisting, false);
      assert.notStrictEqual(leo.upserted, undefined, 'lastErrorObject.upserted 必须回插入主键');
      assert.strictEqual(leo.upserted, 99);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-03：create 集合选项落元数据并回显，validator 参与写入校验 ----------
  await t('A23-S6-03 create 选项 capped/size/max/validator 回显并按 validator 校验', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('create', {
        create: 'cap', $db: 't',
        capped: true, size: 4096, max: 100,
        validator: { $jsonSchema: { required: ['a'] } }, validationLevel: 'strict',
      });
      const lc = await dispatch(srv, 'listCollections', { listCollections: 1, $db: 't' });
      const entry = lc.cursor.firstBatch.find(x => x.name === 'cap');
      assert.ok(entry, '应列出 cap 集合');
      const opts = entry.options || {};
      assert.strictEqual(opts.capped, true, 'options.capped 应回显');
      assert.strictEqual(opts.size, 4096, 'options.size 应回显');
      assert.strictEqual(opts.max, 100, 'options.max 应回显');
      assert.deepStrictEqual(opts.validator, { $jsonSchema: { required: ['a'] } });
      assert.strictEqual(opts.validationLevel, 'strict');
      // validator 校验：缺必需字段写 writeError 121
      const bad = await dispatch(srv, 'insert', { insert: 'cap', $db: 't', documents: [{ b: 2 }] });
      assert.ok(Array.isArray(bad.writeErrors) && bad.writeErrors.length === 1);
      assert.strictEqual(bad.writeErrors[0].code, 121);
      const good = await dispatch(srv, 'insert', { insert: 'cap', $db: 't', documents: [{ a: 1 }] });
      assert.strictEqual(good.n, 1);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-04：aggregate 按 cursor.batchSize 分批，剩余行进可续游标 ----------
  await t('A23-S6-04 aggregate batchSize 分批并登记可续游标，getMore 取剩余批次', async () => {
    const srv = await listenMongo();
    try {
      const docs = []; for (let i = 1; i <= 25; i++) docs.push({ _id: i });
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: docs });
      const r = await dispatch(srv, 'aggregate', { aggregate: 'x', $db: 't', pipeline: [], cursor: { batchSize: 10 } });
      assert.strictEqual(r.cursor.firstBatch.length, 10, '首屏应受 batchSize=10 约束');
      const firstId = r.cursor.id && r.cursor.id.$long;
      assert.notStrictEqual(firstId, 0, '超出部分应登记非零可续游标 id');
      const g1 = await dispatch(srv, 'getMore', { getMore: r.cursor.id, $db: 't', collection: 'x', batchSize: 10 });
      assert.strictEqual(g1.cursor.nextBatch.length, 10);
      const g2 = await dispatch(srv, 'getMore', { getMore: g1.cursor.id, $db: 't', collection: 'x', batchSize: 10 });
      assert.strictEqual(g2.cursor.nextBatch.length, 5);
      assert.strictEqual(g2.cursor.id.$long, 0, '取完后游标应关闭（id 归 0）');
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-05：listCollections 过滤器 $ne/$nin/$not ----------
  await t('A23-S6-05 listCollections $ne/$nin/$not 否定算子返回取反结果', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'alpha', $db: 't', documents: [{ _id: 1 }] });
      await srv._dispatch('insert', { insert: 'beta', $db: 't', documents: [{ _id: 1 }] });
      const names = async (f) => (await dispatch(srv, 'listCollections', { listCollections: 1, $db: 't', filter: f }))
        .cursor.firstBatch.map(x => x.name).sort();
      assert.deepStrictEqual(await names({ name: { $ne: 'alpha' } }), ['beta']);
      assert.deepStrictEqual(await names({ name: { $nin: ['alpha'] } }), ['beta']);
      assert.deepStrictEqual(await names({ name: { $not: { $eq: 'alpha' } } }), ['beta']);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-06：纯操作符投影规格不泄漏未投影字段 ----------
  await t('A23-S6-06 纯 $slice/$elemMatch 投影为包含投影，不克隆整份文档', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1, a: 1, b: 2, arr: [1, 2, 3, 4, 5] }] });
      const r = await dispatch(srv, 'find', {
        find: 'x', $db: 't', filter: {}, projection: { arr: { $slice: [1, 2] }, _id: 0 },
      });
      const out = r.cursor.firstBatch[0];
      assert.deepStrictEqual(out.arr, [2, 3]);
      assert.strictEqual(out.a, undefined, '未投影字段 a 不应泄漏');
      assert.strictEqual(out.b, undefined, '未投影字段 b 不应泄漏');
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-07：降序索引自动命名按方向生成 a_-1 ----------
  await t('A23-S6-07 createIndexes 降序索引自动命名 a_-1', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1, a: 1 }] });
      await srv._dispatch('createIndexes', { createIndexes: 'x', $db: 't', indexes: [{ key: { a: -1 } }] });
      const li = await dispatch(srv, 'listIndexes', { listIndexes: 'x', $db: 't' });
      const entry = li.cursor.firstBatch.find(i => i.name !== '_id_');
      assert.ok(entry);
      assert.strictEqual(entry.name, 'a_-1');
      assert.deepStrictEqual(entry.key, { a: -1 });
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-08：$set 数字下标点路径在缺失目标上建数组 ----------
  await t('A23-S6-08 setPath 数字下标建数组而非普通对象', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1 }] });
      await dispatch(srv, 'update', { update: 'x', $db: 't', updates: [{ q: { _id: 1 }, u: { $set: { 'arr.0': 5 } } }] });
      const eng = await srv._getEngine('t');
      const row = (await eng.find('x', { _id: 1 }))[0];
      assert.ok(Array.isArray(row.arr), 'arr 应为数组');
      assert.deepStrictEqual(row.arr, [5]);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-09：$stdDevPop/$stdDevSamp 累加器回列 ----------
  await t('A23-S6-09 $stdDevPop/$stdDevSamp 分组累加器输出标准差列', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'g', $db: 't', documents: [{ _id: 1, v: 2 }, { _id: 2, v: 4 }] });
      const pop = await dispatch(srv, 'aggregate', { aggregate: 'g', $db: 't', pipeline: [
        { $group: { _id: null, s: { $stdDevPop: '$v' } } },
      ] });
      const popRow = pop.cursor.firstBatch[0] || {};
      assert.notStrictEqual(popRow.s, undefined, '总体标准差列不应被静默丢弃');
      assert.ok(Math.abs(popRow.s - 1) < 1e-9, `[2,4] 总体标准差应为 1，ACTUAL=${popRow.s}`);
      const samp = await dispatch(srv, 'aggregate', { aggregate: 'g', $db: 't', pipeline: [
        { $group: { _id: null, s: { $stdDevSamp: '$v' } } },
      ] });
      const sampRow = samp.cursor.firstBatch[0] || {};
      assert.ok(Math.abs(sampRow.s - Math.sqrt(2)) < 1e-9, `[2,4] 样本标准差应约 sqrt(2)，ACTUAL=${sampRow.s}`);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-10：文本索引 weights/default_language 登记并回显 ----------
  await t('A23-S6-10 文本索引 weights/default_language 在 listIndexes 回显', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1, tags: 'hello' }] });
      await srv._dispatch('createIndexes', { createIndexes: 'x', $db: 't', indexes: [{
        key: { tags: 'text' }, name: 'ti', weights: { tags: 5 }, default_language: 'en',
      }] });
      const li = await dispatch(srv, 'listIndexes', { listIndexes: 'x', $db: 't' });
      const entry = li.cursor.firstBatch.find(i => i.name === 'ti');
      assert.ok(entry, '应回显 ti 文本索引');
      assert.deepStrictEqual(entry.weights, { tags: 5 });
      assert.strictEqual(entry.default_language, 'en');
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-11：explain 按 verbosity 展开 executionStats ----------
  await t('A23-S6-11 explain executionStats 详细程度回包携带执行统计', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1 }] });
      const r = await dispatch(srv, 'explain', {
        explain: { find: 'x', filter: {} }, $db: 't', verbosity: 'executionStats',
      });
      assert.ok(r.queryPlanner, 'queryPlanner 段应存在');
      assert.ok(r.executionStats, 'executionStats 详细程度应回包 executionStats 执行统计');
      assert.strictEqual(r.executionStats.nReturned, 1);
      assert.ok(typeof r.executionStats.executionTimeMillis === 'number');
      // queryPlanner 级别不强制 executionStats
      const qp = await dispatch(srv, 'explain', {
        explain: { find: 'x', filter: {} }, $db: 't', verbosity: 'queryPlanner',
      });
      assert.ok(qp.queryPlanner);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-12：$size 非整数操作数按 BadValue(2) 报错 ----------
  await t('A23-S6-12 $size 非整数操作数报错 code 2，不静默空命中', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1, arr: [1, 2] }] });
      const r = await dispatch(srv, 'find', { find: 'x', $db: 't', filter: { arr: { $size: '2' } } });
      assert.strictEqual(r.ok, 0, '非法 $size 操作数不应 ok:1 静默空命中');
      assert.strictEqual(r.code, 2, '应回 BadValue(2)');
      // 合法整数操作数仍正常匹配
      const ok = await dispatch(srv, 'find', { find: 'x', $db: 't', filter: { arr: { $size: 2 } } });
      assert.strictEqual(ok.cursor.firstBatch.length, 1);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-13：空/非法集合名归一为 Mongo 协议错误，不暴露底层 1058 ----------
  await t('A23-S6-13 空集合名 create/insert 回 ok:0 协议错误（code 2），不抛 1058', async () => {
    const srv = await listenMongo();
    try {
      const c = await dispatch(srv, 'create', { create: '', $db: 't' });
      assert.strictEqual(c.ok, 0);
      assert.notStrictEqual(c.code, 1058, '不得暴露底层引擎 1058 错误码');
      assert.strictEqual(c.code, 2);
      assert.ok(c.errmsg, '应带协议错误报文');
      const ins = await dispatch(srv, 'insert', { insert: '', $db: 't', documents: [{ a: 1 }] });
      assert.strictEqual(ins.ok, 0);
      assert.notStrictEqual(ins.code, 1058);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-14：$push $position 非整数校验，不静默末尾追加 ----------
  await t('A23-S6-14 $position 非整数按 BadValue(2) 报错，文档不被末尾追加篡改', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'y', $db: 't', documents: [{ _id: 1, arr: [1, 2] }] });
      const upd = await dispatch(srv, 'update', {
        update: 'y', $db: 't',
        updates: [{ q: { _id: 1 }, u: { $push: { arr: { $each: [9], $position: 1.5 } } } }],
      });
      assert.strictEqual(upd.ok, 0);
      assert.strictEqual(upd.code, 2);
      const eng = await srv._getEngine('t');
      const row = (await eng.find('y', { _id: 1 }))[0];
      assert.deepStrictEqual(row.arr, [1, 2], '非法 position 不得静默退化为末尾追加');
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A23-S6-15：$addToSet 不把缺失/null 字段写入结果数组 ----------
  await t('A23-S6-15 $addToSet 缺失字段不产生 null 元素', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ _id: 1, v: 1 }, { _id: 2, v: 2 }, { _id: 3 }] });
      const r = await dispatch(srv, 'aggregate', { aggregate: 'x', $db: 't', pipeline: [
        { $group: { _id: null, vs: { $addToSet: '$v' } } },
      ] });
      const row = r.cursor.firstBatch[0] || {};
      assert.ok(Array.isArray(row.vs));
      assert.ok(!row.vs.some(x => x == null), '结果数组不应含 null/undefined');
      assert.deepStrictEqual(row.vs.slice().sort((a, b) => a - b), [1, 2]);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
