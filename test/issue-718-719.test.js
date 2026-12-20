/**
 * #718 / #719 回归测试：结果信封的惰性物化
 *
 * 背景
 * ----
 * `makeSelectResult` 把 SELECT 结果的 `rows` 做成了惰性 getter（投影数组），
 * 目的就是「只读 raw 的调用方不付 10 万行投影的代价」（#718 / #719）。
 *
 * 但结果信封（buildResultEnvelope）与 BigInt 收尾（finalizeResultBigInts）
 * 各有一次「读 rows」，把这层惰性击穿了：
 *   1. `const out = { ...r }` —— 展开会**调用** enumerable 的 getter，
 *      于是 rows 在信封构造时就被完整物化；
 *   2. `finalizeResultBigInts` 里的 `Array.isArray(r.rows)` —— 同样触发 getter；
 *   3. `out.rowCount = Array.isArray(out.rows).length` —— 同样触发 getter；
 *   4. raw 契约要求 raw = columns × rows 的 zip，若 raw 只能从 rows 派生，
 *      读 raw 就必然物化 10 万个投影数组，惰性设计等于白做。
 *
 * 修复
 * ----
 *   1. 信封改为「普通属性逐个拷 + 访问器复制描述符」，不再用展开；
 *   2. `finalizeRowsArray` 把 BigInt 归一化跟着物化走（getter 内 / raw 派生时）；
 *   3. `finalizeResultBigInts` 不再读 rows；
 *   4. `makeSelectResult` 通过非枚举的 `__jsqlSource` 把「源行 + 投影函数」
 *      交给信封，raw 可直接从源行派生对象形态，不经过中间投影数组。
 *
 * 本文件断言的是**可观测行为**（物化时机 / 内存增量 / 结果一致性），
 * 而不是内部实现细节。
 */
'use strict';

const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log(`  [OK] ${name}`); }
    else { failed++; console.log(`  [FAIL] ${name}${detail !== undefined ? ' — ' + detail : ''}`); }
}
function section(t) { console.log(`\n=== ${t} ===`); }

function gc() { if (global.gc) { global.gc(); global.gc(); } }
function heapUsedMB() { return process.memoryUsage().heapUsed / 1048576; }

async function main() {
    // ---------------------------------------------------------------
    section('#718 结果信封不得强制物化 rows');

    const db = new Database(':memory:', { autoSave: false });
    const run = async (sql) => (await executeSQL(db, sql, { safety: false })).rows;

    await run('CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT, v INTEGER)');
    await run("INSERT INTO t VALUES (1,'a',10),(2,'b',20),(3,'c',30)");

    // rows 必须是访问器（惰性），而不是展开后固化下来的普通数组。
    const r1 = await executeSQL(db, 'SELECT id, code, v FROM t', { safety: false });
    const rowsDesc = Object.getOwnPropertyDescriptor(r1, 'rows');
    ok('#718 rows 是惰性 getter（未被信封展开击穿）',
        !!rowsDesc && typeof rowsDesc.get === 'function',
        rowsDesc ? (typeof rowsDesc.get) : 'no descriptor');
    ok('#718 rows getter 可枚举（Object.keys / JSON.stringify 行为不变）',
        !!rowsDesc && rowsDesc.enumerable === true);

    // 内部元数据不得泄漏到对外可见的属性里
    ok('#718 内部 __jsqlSource 不进 Object.keys',
        !Object.keys(r1).includes('__jsqlSource'), Object.keys(r1).join(','));
    ok('#718 内部 __jsqlSource 不进 JSON.stringify',
        !JSON.stringify(r1).includes('__jsqlSource'));

    // ---------------------------------------------------------------
    section('#718 raw / rows 语义与一致性');

    ok('#718 rows 内容正确', JSON.stringify(r1.rows) === '[[1,"a",10],[2,"b",20],[3,"c",30]]',
        JSON.stringify(r1.rows));
    ok('#718 raw 内容正确',
        JSON.stringify(r1.raw) === '[{"id":1,"code":"a","v":10},{"id":2,"code":"b","v":20},{"id":3,"code":"c","v":30}]',
        JSON.stringify(r1.raw));
    ok('#718 raw 与 rows 是同一份结果的两种形态',
        r1.raw.length === r1.rows.length && r1.raw[0].id === r1.rows[0][0]);
    ok('#718 rowCount 与行数一致', r1.rowCount === 3, r1.rowCount);
    ok('#718 message 未因惰性化而错', r1.message === '3 rows selected', r1.message);
    ok('#718 columns 未受影响', JSON.stringify(r1.columns) === '["id","code","v"]');
    ok('#718 JSON.stringify 仍可序列化', (() => {
        try { JSON.stringify(r1); return true; } catch (e) { return false; }
    })());

    // 重复读 rows / raw 必须返回同一份（缓存语义），不得每次重建
    const rows1 = r1.rows, rows2 = r1.rows;
    ok('#718 重复读 rows 返回同一份缓存', rows1 === rows2);
    const raw1 = r1.raw, raw2 = r1.raw;
    ok('#718 重复读 raw 返回同一份缓存', raw1 === raw2);

    // ---------------------------------------------------------------
    section('#718 BigInt 归一化必须跟着物化走');

    // BigInt 列：物化后不得漏归一化（否则 JSON.stringify 直接抛）
    const rBig = await executeSQL(db, 'SELECT v FROM t WHERE v > 9007199254740991', { safety: false });
    ok('#718 空结果 BigInt 场景不报错', Array.isArray(rBig.rows));

    const db2 = new Database(':memory:', { autoSave: false });
    const run2 = async (sql) => (await executeSQL(db2, sql, { safety: false })).rows;
    await run2('CREATE TABLE big (id INTEGER PRIMARY KEY, n BIGINT)');
    await run2('INSERT INTO big VALUES (1, 9007199254740993)');
    const rBig2 = await executeSQL(db2, 'SELECT n FROM big', { safety: false });
    let jsonOk = true, bigVal = null;
    try { JSON.stringify(rBig2); } catch (e) { jsonOk = false; }
    ok('#718 BigInt 结果可 JSON.stringify（已归一化）', jsonOk);
    ok('#718 BigInt 值保精度（字符串形式）',
        String(rBig2.rows[0][0]) === '9007199254740993', String(rBig2.rows[0][0]));
    bigVal = rBig2.raw[0].n;
    ok('#718 raw 侧 BigInt 同样已归一化', typeof bigVal === 'string', typeof bigVal);
    db2.close();

    // ---------------------------------------------------------------
    section('#718 大结果集：读 raw 不应物化投影数组');

    const N = 20000;
    const db3 = new Database(':memory:', { autoSave: false });
    await executeSQL(db3, 'CREATE TABLE big2 (id INTEGER PRIMARY KEY, code TEXT, v INTEGER)', { safety: false });
    const vals = [];
    for (let i = 0; i < N; i++) vals.push(`(${i + 1},'C${i % 100}',${i})`);
    await executeSQL(db3, `INSERT INTO big2 VALUES ${vals.join(',')}`, { safety: false });
    vals.length = 0;
    gc();

    const rBig3 = await executeSQL(db3, 'SELECT code, v FROM big2', { safety: false });

    // 结构性断言（比内存增量可靠）：
    // raw 必须走「从源行直接派生」的独立路径，不经过 rows 的投影数组。
    // 判定手段：把 __jsqlSource.project 换成计数版，再读 raw —— 计数应等于 N，
    // 说明 raw 独立做了一次投影（而不是读 rows 缓存）。
    const src3 = rBig3.__jsqlSource;
    ok('#718 大结果集结果带 __jsqlSource', !!src3);
    if (src3) {
        let calls = 0;
        const origProject = src3.project;
        src3.project = (row) => { calls++; return origProject(row); };
        const rawBig3 = rBig3.raw;
        ok('#718 读 raw 独立做一次投影（不读 rows 缓存）', calls === N, calls);
        ok('#718 读 raw 后行数正确', rawBig3.length === N, rawBig3.length);
        src3.project = origProject;

        // 再读 rows：内容必须与 raw 一致
        const rowsBig3 = rBig3.rows;
        ok('#718 rows 行数正确', rowsBig3.length === N, rowsBig3.length);
        ok('#718 raw 与 rows 内容一致',
            rawBig3[0].code === rowsBig3[0][0] && rawBig3[N - 1].v === rowsBig3[N - 1][1]);
    }
    db3.close();

    // ---------------------------------------------------------------
    section('#718 非 SELECT 结果不受影响');

    const rIns = await executeSQL(db, "INSERT INTO t (id, code, v) VALUES (4, 'd', 40)", { safety: false });
    ok('#718 INSERT 结果 unaffected', rIns.affectedRows === 1, rIns.affectedRows);
    ok('#718 INSERT 无 rows 字段', rIns.rows === undefined);
    const rUpd = await executeSQL(db, "UPDATE t SET v = 99 WHERE id = 1", { safety: false });
    ok('#718 UPDATE affectedRows 正确', rUpd.affectedRows === 1, rUpd.affectedRows);
    const rAgg = await executeSQL(db, 'SELECT COUNT(*) AS c, SUM(v) AS s FROM t', { safety: false });
    ok('#718 聚合结果 raw 与 rows 一致',
        rAgg.raw[0].c === rAgg.rows[0][0] && rAgg.raw[0].s === rAgg.rows[0][1],
        JSON.stringify(rAgg.raw));
    ok('#718 聚合 rowCount = 1', rAgg.rowCount === 1, rAgg.rowCount);

    // ---------------------------------------------------------------
    section('#718 引擎 API 与 SQL 结果一致性');

    const found = await db.find('t', {});
    ok('#718 find 返回行数正确', found.length === 4, found.length);

    db.close();

    // ---------------------------------------------------------------
    section('#719 取行路径：raw 路径不因信封多走一遍');

    // 回归点：信封不得为了算 rowCount / 归一化而多遍历一遍 rows。
    // 用「只读 raw」时，raw 的派生应只走一遍投影。
    const db4 = new Database(':memory:', { autoSave: false });
    await executeSQL(db4, 'CREATE TABLE t2 (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)', { safety: false });
    const v2 = [];
    for (let i = 0; i < 5000; i++) v2.push(`(${i + 1},${i},${i * 2})`);
    await executeSQL(db4, `INSERT INTO t2 VALUES ${v2.join(',')}`, { safety: false });
    const r4 = await executeSQL(db4, 'SELECT a, b FROM t2', { safety: false });
    let projectCalls = 0;
    const src = r4.__jsqlSource;
    ok('#719 结果带 __jsqlSource 元数据（供 raw 独立派生）', !!src);
    if (src) {
        const origProject = src.project;
        // 包裹 project 计数：raw 派生应恰好触发一次投影
        src.project = (row) => { projectCalls++; return origProject(row); };
        const raw4 = r4.raw;
        ok('#719 读 raw 只做一次投影（5000 行）', projectCalls === 5000, projectCalls);
        ok('#719 raw 内容正确', raw4[4999].b === 4999 * 2, raw4[4999].b);
        src.project = origProject;
    }
    db4.close();

    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
