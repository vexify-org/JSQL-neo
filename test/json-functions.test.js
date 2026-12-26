/*
 * JSON function tests for JSQL-neo
 *   node test/json-functions.test.js
 * Covers: JSON_EXTRACT path fix, JSON_KEYS, JSON_LENGTH, JSON_MERGE,
 * JSON_MERGE_PATCH, JSON_MERGE_PRESERVE, JSON_OBJECTAGG, JSON_ARRAYAGG,
 * JSON_SET, JSON_INSERT, JSON_REMOVE, JSON_UNQUOTE, JSON_QUOTE,
 * JSON_TYPE, JSON_DEPTH, JSON_VALID, JSON_SEARCH
 */
const { executeSQL } = require('../lib/sql.js');
const { Database } = require('../index.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('[OK]', name); }
  else { fail++; console.log('[FAIL]', name, extra !== undefined ? '→ ' + JSON.stringify(extra) : ''); }
};

const engine = {
  hasTable: () => true,
  truncate: async () => {},
  flush: async () => {},
  find: async () => [],
  getTableSchema: async () => ({}),
};

// Helper: execute SQL and return first row as object
async function query(sql) {
  const r = await executeSQL(engine, sql);
  if (!r.rows || r.rows.length === 0) return null;
  const row = {};
  r.columns.forEach((col, i) => { row[col] = r.rows[0][i]; });
  return row;
}

// Helper: execute SQL against a real in-memory database (for DDL / 聚合 / 窗口用例)
async function queryReal(sql, setup) {
  const db = new Database(':memory:', { autoSave: false });
  try {
    if (setup) {
      for (const s of setup) {
        const r0 = await executeSQL(db, s, { safety: false });
        if (r0.error) throw new Error(r0.error);
      }
    }
    const r = await executeSQL(db, sql, { safety: false });
    if (r.error) throw new Error(r.error);
    return r.rows;
  } finally {
    if (typeof db.stop === 'function') db.stop();
  }
}

(async () => {
  // ===== Bug 1: JSON_EXTRACT path parsing =====
  {
    const r1 = await query('SELECT JSON_EXTRACT(\'{"name":"test"}\', \'$.name\') AS val');
    ok('JSON_EXTRACT $.name returns JSON text "test" (quoted)', r1 && r1.val === '"test"', r1 && r1.val);

    const r2 = await query('SELECT JSON_EXTRACT(\'{"a":{"b":42}}\', \'$.a.b\') AS val');
    ok('JSON_EXTRACT $.a.b returns 42', r2 && r2.val === 42, r2 && r2.val);

    const r3 = await query('SELECT JSON_EXTRACT(\'{"items":[10,20,30]}\', \'$.items[1]\') AS val');
    ok('JSON_EXTRACT $.items[1] returns 20', r3 && r3.val === 20, r3 && r3.val);

    const r4 = await query('SELECT JSON_EXTRACT(\'{"name":"test"}\', \'$\') AS val');
    ok('JSON_EXTRACT $ returns whole object', r4 && typeof r4.val === 'object' && r4.val.name === 'test', r4 && r4.val);

    const r5 = await query('SELECT JSON_EXTRACT(\'{"name":"test"}\', \'$.nonexistent\') AS val');
    ok('JSON_EXTRACT $.nonexistent returns null', r5 && (r5.val === null || r5.val === undefined), r5 && r5.val);
  }

  // ===== JSON_KEYS =====
  {
    const r = await query('SELECT JSON_KEYS(\'{"a":1,"b":2,"c":3}\') AS val');
    ok('JSON_KEYS returns all keys', r && Array.isArray(r.val) && r.val.length === 3 && r.val.includes('a') && r.val.includes('b') && r.val.includes('c'), r && r.val);
  }

  // ===== JSON_LENGTH =====
  {
    const r1 = await query('SELECT JSON_LENGTH(\'{"a":1,"b":2,"c":3}\') AS val');
    ok('JSON_LENGTH object returns 3', r1 && r1.val === 3, r1 && r1.val);

    const r2 = await query('SELECT JSON_LENGTH(\'[1,2,3,4,5]\') AS val');
    ok('JSON_LENGTH array returns 5', r2 && r2.val === 5, r2 && r2.val);

    const r3 = await query('SELECT JSON_LENGTH(\'{"a":{"b":1,"c":2}}\', \'$.a\') AS val');
    ok('JSON_LENGTH with path returns 2', r3 && r3.val === 2, r3 && r3.val);
  }

  // ===== JSON_MERGE_PRESERVE =====
  {
    const r = await query('SELECT JSON_MERGE_PRESERVE(\'{"a":1}\', \'{"b":2}\') AS val');
    ok('JSON_MERGE_PRESERVE merges objects', r && typeof r.val === 'object' && r.val.a === 1 && r.val.b === 2, r && r.val);
  }

  // ===== JSON_MERGE_PATCH =====
  {
    const r = await query('SELECT JSON_MERGE_PATCH(\'{"a":1,"b":2}\', \'{"b":99,"c":3}\') AS val');
    ok('JSON_MERGE_PATCH patches objects', r && typeof r.val === 'object' && r.val.a === 1 && r.val.b === 99 && r.val.c === 3, r && r.val);
  }

  // ===== JSON_OBJECTAGG =====
  {
    const r = await query('SELECT JSON_OBJECTAGG(\'key\', \'value\') AS val');
    ok('JSON_OBJECTAGG creates object', r && typeof r.val === 'object' && r.val.key === 'value', r && r.val);
  }

  // ===== JSON_ARRAYAGG =====
  {
    const r = await query('SELECT JSON_ARRAYAGG(42) AS val');
    ok('JSON_ARRAYAGG creates array', r && Array.isArray(r.val) && r.val.length === 1 && r.val[0] === 42, r && r.val);
  }

  // ===== JSON_SET =====
  {
    const r = await query('SELECT JSON_SET(\'{"a":1}\', \'$.b\', 2) AS val');
    ok('JSON_SET adds new key', r && typeof r.val === 'object' && r.val.a === 1 && r.val.b === 2, r && r.val);

    const r2 = await query('SELECT JSON_SET(\'{"a":1}\', \'$.a\', 99) AS val');
    ok('JSON_SET updates existing key', r2 && typeof r2.val === 'object' && r2.val.a === 99, r2 && r2.val);
  }

  // ===== JSON_INSERT =====
  {
    const r = await query('SELECT JSON_INSERT(\'{"a":1}\', \'$.b\', 2) AS val');
    ok('JSON_INSERT adds new key', r && typeof r.val === 'object' && r.val.a === 1 && r.val.b === 2, r && r.val);

    const r2 = await query('SELECT JSON_INSERT(\'{"a":1}\', \'$.a\', 99) AS val');
    ok('JSON_INSERT does not overwrite existing', r2 && typeof r2.val === 'object' && r2.val.a === 1, r2 && r2.val);
  }

  // ===== JSON_REMOVE =====
  {
    const r = await query('SELECT JSON_REMOVE(\'{"a":1,"b":2}\', \'$.b\') AS val');
    ok('JSON_REMOVE deletes key', r && typeof r.val === 'object' && r.val.a === 1 && !('b' in r.val), r && r.val);
  }

  // ===== JSON_UNQUOTE =====
  {
    const r = await query('SELECT JSON_UNQUOTE(\'"hello"\') AS val');
    ok('JSON_UNQUOTE removes quotes', r && r.val === 'hello', r && r.val);
  }

  // ===== JSON_QUOTE =====
  {
    const r = await query('SELECT JSON_QUOTE(\'hello\') AS val');
    ok('JSON_QUOTE adds quotes', r && r.val === '"hello"', r && r.val);
  }

  // ===== JSON_TYPE（MySQL 8.0：大写类型名，数字区分 INTEGER / DOUBLE）=====
  {
    const r1 = await query('SELECT JSON_TYPE(\'{"a":1}\') AS val');
    ok('JSON_TYPE object returns "OBJECT"', r1 && r1.val === 'OBJECT', r1 && r1.val);

    const r2 = await query('SELECT JSON_TYPE(\'[1,2,3]\') AS val');
    ok('JSON_TYPE array returns "ARRAY"', r2 && r2.val === 'ARRAY', r2 && r2.val);

    const r3 = await query('SELECT JSON_TYPE(\'"hello"\') AS val');
    ok('JSON_TYPE string returns "STRING"', r3 && r3.val === 'STRING', r3 && r3.val);

    const r4 = await query('SELECT JSON_TYPE(\'42\') AS val');
    ok('JSON_TYPE integer returns "INTEGER"', r4 && r4.val === 'INTEGER', r4 && r4.val);

    const r5 = await query('SELECT JSON_TYPE(\'4.5\') AS val');
    ok('JSON_TYPE double returns "DOUBLE"', r5 && r5.val === 'DOUBLE', r5 && r5.val);

    const r6 = await query('SELECT JSON_TYPE(\'true\') AS val');
    ok('JSON_TYPE boolean returns "BOOLEAN"', r6 && r6.val === 'BOOLEAN', r6 && r6.val);

    const r7 = await query('SELECT JSON_TYPE(\'null\') AS val');
    ok('JSON_TYPE null returns "NULL"', r7 && r7.val === 'NULL', r7 && r7.val);
  }

  // ===== JSON_DEPTH（MySQL 8.0：标量/空容器=1，非空纯标量容器=2，含容器=3+）=====
  {
    const r0 = await query('SELECT JSON_DEPTH(\'{}\') AS val');
    ok('JSON_DEPTH empty object returns 1', r0 && r0.val === 1, r0 && r0.val);

    const r1 = await query('SELECT JSON_DEPTH(\'{"a":1}\') AS val');
    ok('JSON_DEPTH flat object returns 2', r1 && r1.val === 2, r1 && r1.val);

    const r2 = await query('SELECT JSON_DEPTH(\'{"a":{"b":1}}\') AS val');
    ok('JSON_DEPTH nested object returns 3', r2 && r2.val === 3, r2 && r2.val);

    const r3 = await query('SELECT JSON_DEPTH(\'[10, {"a": 20}]\') AS val');
    ok('JSON_DEPTH mixed array returns 3', r3 && r3.val === 3, r3 && r3.val);

    const r4 = await query('SELECT JSON_DEPTH(\'[[], {}]\') AS val');
    ok('JSON_DEPTH nested empty containers returns 2', r4 && r4.val === 2, r4 && r4.val);

    const r5 = await query('SELECT JSON_DEPTH(\'1\') AS val');
    ok('JSON_DEPTH scalar returns 1', r5 && r5.val === 1, r5 && r5.val);
  }

  // ===== JSON_VALID =====
  {
    const r1 = await query('SELECT JSON_VALID(\'{"a":1}\') AS val');
    ok('JSON_VALID valid JSON returns 1', r1 && r1.val === 1, r1 && r1.val);

    const r2 = await query('SELECT JSON_VALID(\'not json\') AS val');
    ok('JSON_VALID invalid JSON returns 0', r2 && r2.val === 0, r2 && r2.val);
  }

  // ===== JSON_SEARCH =====
  {
    const r = await query('SELECT JSON_SEARCH(\'{"name":"test","desc":"hello world"}\', \'all\', \'test\') AS val');
    ok('JSON_SEARCH finds matching value', r && Array.isArray(r.val) && r.val.length > 0, r && r.val);
  }

  // ===== audit7 H2-8: JSON_ARRAY_APPEND 根路径 '$' 追加到根数组 =====
  {
    const r = await query("SELECT JSON_ARRAY_APPEND('[1,2]', '$', 3) AS val");
    ok('H2-8 JSON_ARRAY_APPEND root $ appends to root array',
      r && Array.isArray(r.val) && r.val.length === 3 && r.val.join() === '1,2,3',
      r && r.val);
  }

  // ===== audit7 H2-11: JSON_ARRAY_APPEND 标量目标保留原值 =====
  {
    const r = await query("SELECT JSON_ARRAY_APPEND('{\"a\":1}', '$.a', 3) AS val");
    ok('H2-11 JSON_ARRAY_APPEND scalar target keeps original value',
      r && r.val && Array.isArray(r.val.a) && r.val.a.join() === '1,3',
      r && r.val);
  }

  // ===== audit7 H2-10: 聚合函数参数接受比较表达式 =====
  {
    const rows = await queryReal(
      'SELECT SUM(a > 1) AS x FROM (SELECT 1 AS a UNION SELECT 2) t'
    );
    ok('H2-10 SUM(a > 1) parses and aggregates comparison expression',
      JSON.stringify(rows) === '[[1]]', rows);

    const rows2 = await queryReal(
      'SELECT SUM(a IS NOT NULL) AS x FROM (SELECT 1 AS a UNION SELECT NULL AS a) t'
    );
    ok('H2-10 SUM(a IS NOT NULL) accepts predicate argument',
      JSON.stringify(rows2) === '[[1]]', rows2);
  }

  // ===== audit7 H2-14: RANGE 窗口帧在文本排序键上不取空帧 =====
  {
    const rows = await queryReal(
      'SELECT grp, SUM(v) OVER (PARTITION BY grp ORDER BY d RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS s FROM w',
      [
        'CREATE TABLE w(grp TEXT, v INT, d TEXT)',
        "INSERT INTO w VALUES ('x',10,'a'),('x',20,'b'),('x',30,'c')"
      ]
    );
    ok('H2-14 RANGE frame on text sort key accumulates peer rows',
      JSON.stringify(rows) === '[["x",10],["x",30],["x",60]]', rows);
  }

  // ===== audit7 H2-15: DATE() 校验非法日历日 =====
  {
    const r1 = await query("SELECT DATE('2020-02-30') AS val");
    ok('H2-15 DATE() rejects invalid calendar day 2020-02-30',
      r1 && (r1.val === null || r1.val === undefined), r1 && r1.val);

    const r2 = await query("SELECT DATE('2020-02-29') AS val");
    ok('H2-15 DATE() keeps valid leap day 2020-02-29',
      r2 && r2.val === '2020-02-29', r2 && r2.val);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})();
