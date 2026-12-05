/*
 * test/sql-parser.test.js — SQL 解析与执行回归测试
 *
 * 覆盖 jsql-neo 5.5.0 的：
 *   BUG 修复  : 反引号分号误切分 / RLIKE / TRUE|FALSE 字面量 / 限定列回退
 *   新增语法  : CTE、窗口函数、EXISTS、INTERSECT/EXCEPT、? 占位符、INSERT...SELECT
 *   新增能力  : AST 访问与改写
 *
 * 运行：node test/sql-parser.test.js
 */
const { parseSQL, executeSQL, splitStatements, tokenize, AST } = require('../lib/sql.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('[OK]', name); }
  else { fail++; console.log('[FAIL]', name, extra !== undefined ? '→ ' + JSON.stringify(extra) : ''); }
};

const ROWS = [
  { id: 1, dept: 'eng', name: 'a', sal: 100 },
  { id: 2, dept: 'eng', name: 'b', sal: 200 },
  { id: 3, dept: 'ops', name: 'c', sal: 300 },
  { id: 4, dept: 'ops', name: 'd', sal: 300 },
];

const engine = {
  hasTable: () => true,
  truncate: async () => {},
  flush: async () => {},
  find: async () => ROWS.map(r => ({ ...r })),
  getTableSchema: async () => ({
    id: { type: 'integer', primaryKey: true },
    dept: { type: 'string' },
    name: { type: 'string' },
    sal: { type: 'integer' },
  }),
};

const OPTS = { safety: false };
const rowsOf = (r) => (Array.isArray(r) ? r[0] : r).rows;

(async () => {

  /* ================= BUG 1: splitStatements 反引号内的分号 ================= */
  console.log('\n--- BUG 1: 反引号标识符中的分号不再被误切分 ---');
  {
    ok('反引号内含分号只切出 1 条语句',
      splitStatements('SELECT `a;b` FROM t').length === 1,
      splitStatements('SELECT `a;b` FROM t'));
    ok('反引号内容保持完整',
      splitStatements('SELECT `a;b` FROM t')[0] === 'SELECT `a;b` FROM t');
    ok('转义反引号 `` 不提前结束标识符',
      splitStatements('SELECT `a``b;c` FROM t')[0] === 'SELECT `a``b;c` FROM t',
      splitStatements('SELECT `a``b;c` FROM t'));
    ok('普通字符串内的分号仍不被切分（既有行为）',
      splitStatements("SELECT 'a;b'; SELECT 2").length === 2);
    ok('多条语句依旧正常切分',
      splitStatements('SELECT 1; SELECT 2').length === 2);
    ok('反引号列名可正常解析',
      parseSQL('SELECT `a;b` FROM t').columns.length === 1);
  }

  /* ================= BUG 2: RLIKE 方言兼容 ================= */
  console.log('\n--- BUG 2: RLIKE 作为 REGEXP 同义词 ---');
  {
    const ast = parseSQL("SELECT * FROM t WHERE a RLIKE '^x$'");
    ok('RLIKE 解析为 regexp 节点', ast.where.type === 'regexp', ast.where.type);
    const ast2 = parseSQL("SELECT * FROM t WHERE a NOT RLIKE '^x$'");
    ok('NOT RLIKE 带 not 标记', ast2.where.type === 'regexp' && ast2.where.not === true);
    ok('REGEXP 行为未变', parseSQL("SELECT * FROM t WHERE a REGEXP 'x'").where.type === 'regexp');
  }

  /* ================= BUG 3: TRUE / FALSE 字面量 ================= */
  console.log('\n--- BUG 3: TRUE/FALSE 可作为值字面量 ---');
  {
    ok('WHERE a = TRUE 可解析',
      parseSQL('SELECT * FROM t WHERE a = TRUE').where.right.value === true);
    ok('WHERE a = FALSE 可解析',
      parseSQL('SELECT * FROM t WHERE a = FALSE').where.right.value === false);
    ok('IS TRUE 行为未变', parseSQL('SELECT * FROM t WHERE a IS TRUE').where.type === 'isTruth');
    const r = await executeSQL(engine, 'SELECT name FROM emp WHERE 1 = TRUE', OPTS);
    ok('1 = TRUE 求值为真（MySQL 语义）', rowsOf(r).length === ROWS.length, rowsOf(r));
    const r2 = await executeSQL(engine, 'SELECT name FROM emp WHERE 0 = FALSE', OPTS);
    ok('0 = FALSE 求值为真', rowsOf(r2).length === ROWS.length, rowsOf(r2));
  }

  /* ================= BUG 4: 限定列回退到裸列名 ================= */
  console.log('\n--- BUG 4: 未知限定符不再静默回退到裸列名 ---');
  {
    // 相关子查询曾因 e.dept 回退到内层行的 dept 而变成自匹配，EXISTS 恒为真
    const r = await executeSQL(engine,
      'SELECT name FROM emp e WHERE EXISTS (SELECT 1 FROM emp x WHERE x.dept = e.dept AND x.sal > 250)', OPTS);
    ok('相关 EXISTS 只返回匹配外层的行',
      JSON.stringify(rowsOf(r)) === '[["c"],["d"]]', rowsOf(r));
    const r2 = await executeSQL(engine,
      'SELECT name FROM emp e WHERE NOT EXISTS (SELECT 1 FROM emp x WHERE x.dept = e.dept AND x.sal > 250)', OPTS);
    ok('NOT EXISTS 返回补集', JSON.stringify(rowsOf(r2)) === '[["a"],["b"]]', rowsOf(r2));
    // 未加前缀的行（来自子查询投影）仍允许回退，保证既有行为不破
    const r3 = await executeSQL(engine, 'SELECT x.name FROM emp x WHERE x.sal > 250', OPTS);
    ok('限定列正常解析不受影响', JSON.stringify(rowsOf(r3)) === '[["c"],["d"]]', rowsOf(r3));
  }

  /* ================= 新增：CTE ================= */
  console.log('\n--- 新增: WITH CTE ---');
  {
    ok('简单 CTE 可解析', parseSQL('WITH c AS (SELECT * FROM t) SELECT * FROM c').type === 'with');
    ok('RECURSIVE 关键字可解析',
      parseSQL('WITH RECURSIVE c AS (SELECT 1 AS n) SELECT * FROM c').recursive === true);
    ok('多 CTE 可解析', parseSQL('WITH a AS (SELECT * FROM t), b AS (SELECT * FROM a) SELECT * FROM b').ctes.length === 2);
    ok('CTE 列清单可解析',
      parseSQL('WITH c (x, y) AS (SELECT a, b FROM t) SELECT x FROM c').ctes[0].columns.length === 2);
    const r = await executeSQL(engine, "WITH e AS (SELECT * FROM emp WHERE dept = 'ops') SELECT name FROM e", OPTS);
    ok('CTE 执行结果正确', JSON.stringify(rowsOf(r)) === '[["c"],["d"]]', rowsOf(r));
    const r2 = await executeSQL(engine, 'WITH a AS (SELECT * FROM emp), b AS (SELECT * FROM a WHERE sal > 150) SELECT name FROM b', OPTS);
    ok('嵌套 CTE（引用前一个 CTE）', JSON.stringify(rowsOf(r2)) === '[["b"],["c"],["d"]]', rowsOf(r2));
    const r3 = await executeSQL(engine, 'WITH e AS (SELECT * FROM emp) SELECT COUNT(*) AS n FROM e', OPTS);
    ok('CTE + 聚合', JSON.stringify(rowsOf(r3)) === '[[4]]', rowsOf(r3));
    const r4 = await executeSQL(engine, 'WITH t (who, howmuch) AS (SELECT name, sal FROM emp) SELECT who FROM t', OPTS);
    ok('CTE 显式列名清单生效', JSON.stringify(rowsOf(r4)) === '[["a"],["b"],["c"],["d"]]', rowsOf(r4));
  }

  /* ================= 新增：窗口函数 ================= */
  console.log('\n--- 新增: 窗口函数 OVER() ---');
  {
    ok('ROW_NUMBER() OVER 可解析',
      parseSQL('SELECT ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) AS rn FROM t').columns[0].scalar.over != null);
    ok('SUM() OVER 可解析',
      parseSQL('SELECT SUM(a) OVER (PARTITION BY b) AS s FROM t').columns[0].window === true);
    ok('COUNT(*) OVER () 可解析',
      parseSQL('SELECT COUNT(*) OVER () AS c FROM t').columns[0].over != null);
    // AVG 是关键字，走聚合分支 → 窗口定义挂在 columns[0].over 上
    ok('窗口帧 ROWS BETWEEN 可解析',
      parseSQL('SELECT AVG(a) OVER (ORDER BY b ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS m FROM t')
        .columns[0].over.frame.unit === 'ROWS');

    // 排序：sal DESC → c(300) d(300) b(200) a(100)
    const rn = await executeSQL(engine, 'SELECT name, ROW_NUMBER() OVER (ORDER BY sal DESC) AS rn FROM emp', OPTS);
    ok('ROW_NUMBER 连续编号', JSON.stringify(rowsOf(rn)) === '[["a",4],["b",3],["c",1],["d",2]]', rowsOf(rn));

    const rk = await executeSQL(engine, 'SELECT name, RANK() OVER (ORDER BY sal DESC) AS rk FROM emp', OPTS);
    ok('RANK 并列跳号', JSON.stringify(rowsOf(rk)) === '[["a",4],["b",3],["c",1],["d",1]]', rowsOf(rk));

    const dr = await executeSQL(engine, 'SELECT name, DENSE_RANK() OVER (ORDER BY sal DESC) AS dr FROM emp', OPTS);
    ok('DENSE_RANK 并列不跳号', JSON.stringify(rowsOf(dr)) === '[["a",3],["b",2],["c",1],["d",1]]', rowsOf(dr));

    const sm = await executeSQL(engine, 'SELECT dept, name, SUM(sal) OVER (PARTITION BY dept) AS tot FROM emp', OPTS);
    ok('SUM() OVER (PARTITION BY)', JSON.stringify(rowsOf(sm)) === '[["eng","a",300],["eng","b",300],["ops","c",600],["ops","d",600]]', rowsOf(sm));

    const ct = await executeSQL(engine, 'SELECT name, COUNT(*) OVER () AS total FROM emp', OPTS);
    ok('COUNT(*) OVER ()', JSON.stringify(rowsOf(ct)) === '[["a",4],["b",4],["c",4],["d",4]]', rowsOf(ct));

    const lg = await executeSQL(engine, 'SELECT name, LAG(sal, 1) OVER (ORDER BY sal) AS prev FROM emp', OPTS);
    ok('LAG 取上一行', JSON.stringify(rowsOf(lg)) === '[["a",null],["b",100],["c",200],["d",300]]', rowsOf(lg));

    const nt = await executeSQL(engine, 'SELECT name, NTILE(2) OVER (ORDER BY sal) AS nt FROM emp', OPTS);
    ok('NTILE 分桶', JSON.stringify(rowsOf(nt)) === '[["a",1],["b",1],["c",2],["d",2]]', rowsOf(nt));

    const fv = await executeSQL(engine, 'SELECT name, FIRST_VALUE(sal) OVER (PARTITION BY dept ORDER BY sal) AS f FROM emp', OPTS);
    ok('FIRST_VALUE 取分区首行', JSON.stringify(rowsOf(fv)) === '[["a",100],["b",100],["c",300],["d",300]]', rowsOf(fv));
  }

  /* ================= 新增：集合运算 ================= */
  console.log('\n--- 新增: INTERSECT / EXCEPT ---');
  {
    ok('INTERSECT 可解析', parseSQL('SELECT * FROM t1 INTERSECT SELECT * FROM t2').intersect != null);
    ok('EXCEPT 可解析', parseSQL('SELECT * FROM t1 EXCEPT SELECT * FROM t2').except != null);
    ok('UNION DISTINCT 可解析', parseSQL('SELECT * FROM t1 UNION DISTINCT SELECT * FROM t2').union != null);

    const is = await executeSQL(engine, 'SELECT dept FROM emp WHERE sal > 100 INTERSECT SELECT dept FROM emp WHERE sal < 300', OPTS);
    ok('INTERSECT 默认去重', JSON.stringify(rowsOf(is)) === '[["eng"]]', rowsOf(is));

    const ex = await executeSQL(engine, 'SELECT dept FROM emp EXCEPT SELECT dept FROM emp WHERE sal < 200', OPTS);
    ok('EXCEPT 默认去重', JSON.stringify(rowsOf(ex)) === '[["ops"]]', rowsOf(ex));

    const un = await executeSQL(engine, "SELECT name FROM emp WHERE dept = 'eng' UNION SELECT name FROM emp WHERE dept = 'ops'", OPTS);
    ok('UNION 去重（既有行为）', rowsOf(un).length === 4, rowsOf(un));
    const ua = await executeSQL(engine, "SELECT name FROM emp WHERE dept = 'eng' UNION ALL SELECT name FROM emp WHERE name = 'a'", OPTS);
    ok('UNION ALL 保留重复', rowsOf(ua).length === 3, rowsOf(ua));
  }

  /* ================= 新增：? 占位符 / INSERT...SELECT ================= */
  console.log('\n--- 新增: ? 占位符 / INSERT ... SELECT ---');
  {
    const paramTok = tokenize('SELECT * FROM t WHERE a = ?').find(t => t.value === null && t.type === 'param');
    ok('? 被词法层识别为 param', !!paramTok, tokenize('SELECT * FROM t WHERE a = ?').map(t => t.type));
    ok('?1 编号占位符', tokenize('SELECT * FROM t WHERE a = ?1').some(t => t.type === 'param' && t.value === 1));
    ok('?? 标识符占位符', tokenize('SELECT * FROM t WHERE a = ??').some(t => t.type === 'param' && t.value === '??'));
    const ast = parseSQL('SELECT * FROM t WHERE a = ?');
    ok('? 生成 param 节点', ast.where.right.type === 'param');
    const r = await executeSQL(engine, 'SELECT name FROM emp WHERE sal > ?', { ...OPTS, params: [150] });
    ok('原生 ? 参数绑定生效', JSON.stringify(rowsOf(r)) === '[["b"],["c"],["d"]]', rowsOf(r));
    const r2 = await executeSQL(engine, 'SELECT name FROM emp WHERE dept = ? OR sal > ?', { ...OPTS, params: ['ops', 250] });
    ok('多个 ? 按序绑定', JSON.stringify(rowsOf(r2)) === '[["c"],["d"]]', rowsOf(r2));
    // applyParams 路径（数组入参）依然有效
    const r3 = await executeSQL(engine, 'SELECT name FROM emp WHERE sal > ?', [150]);
    ok('数组入参走 applyParams 仍有效', JSON.stringify(rowsOf(r3)) === '[["b"],["c"],["d"]]', rowsOf(r3));

    ok('INSERT ... SELECT 可解析', parseSQL('INSERT INTO u SELECT * FROM t').select != null);
  }

  /* ================= 新增：AST 访问与改写 ================= */
  console.log('\n--- 新增: AST 访问与改写 ---');
  {
    const ast = parseSQL('SELECT name, sal FROM emp WHERE sal > 100 ORDER BY sal DESC');
    ok('tables() 列出引用表', JSON.stringify(AST.tables(ast)) === '["emp"]', AST.tables(ast));
    ok('columns() 列出引用列',
      AST.columns(ast).includes('sal') && AST.columns(ast).includes('name'), AST.columns(ast));

    let count = 0;
    AST.walk(ast, () => { count++; });
    ok('walk 遍历到多个节点', count > 3, count);

    const compares = AST.collect(ast, n => n.type === 'compare');
    ok('collect 找出 compare 节点', compares.length === 1, compares.length);

    const found = AST.find(ast, n => n.type === 'column' && n.name === 'sal');
    ok('find 定位指定列', found && found.name === 'sal');

    // 改写：把列名统一改成小写（此处已是小写，改为验证 transform 生效与不可变性）
    const renamed = AST.transform(ast, (n) => {
      if (n && n.type === 'column' && n.name === 'name') return { ...n, name: 'NAME' };
    });
    ok('transform 改写生效', AST.columns(renamed).includes('NAME'), AST.columns(renamed));
    ok('transform 不修改原 AST', AST.columns(ast).includes('name') && !AST.columns(ast).includes('NAME'));

    const ast2 = parseSQL('SELECT name FROM emp WHERE sal > 100');
    AST.rewrite(ast2, (n) => {
      if (n && n.type === 'value' && n.value === 100) return { ...n, value: 250 };
    });
    ok('rewrite 原地改写生效',
      AST.find(ast2, n => n.type === 'value').value === 250);

    class Upper extends AST.StatementVisitor {
      visitColumn(node) { node.name = String(node.name).toUpperCase(); }
    }
    const ast3 = parseSQL('SELECT name FROM emp');
    new Upper().run(ast3);
    ok('StatementVisitor 按类型分派', AST.columns(ast3).includes('NAME'), AST.columns(ast3));
  }

  /* ================= 既有行为回归：新增关键字不得误伤标识符 ================= */
  console.log('\n--- 回归: 新增关键字不得误伤普通标识符 ---');
  {
    for (const col of ['rank', 'row', 'current', 'over', 'window', 'partition', 'unbounded', 'preceding', 'following', 'dense_rank']) {
      let bad = null;
      try { parseSQL(`SELECT ${col} FROM t`); } catch (e) { bad = e.message; }
      ok(`列名为 ${col} 仍可解析`, bad === null, bad);
    }
    ok('表名 with 之外的既有语句不受影响', parseSQL('SELECT * FROM t WHERE a = 1').where.type === 'compare');
    ok('CREATE TABLE 不受影响', parseSQL('CREATE TABLE t (id INTEGER PRIMARY KEY)').type === 'createTable');
    ok('INSERT VALUES 不受影响', parseSQL("INSERT INTO t (a) VALUES (1)").type === 'insert');
    ok('UPDATE 不受影响', parseSQL('UPDATE t SET a = 1').type === 'update');
    ok('DELETE 不受影响', parseSQL('DELETE FROM t WHERE a = 1').type === 'delete');
  }

  /* ================= 边界与错误输入 ================= */
  console.log('\n--- 边界与错误输入应抛出明确错误而非崩溃 ---');
  {
    // #21: WHERE 裸布尔谓词（WHERE a / WHERE 1 / WHERE NULL）现在是合法 SQL，
    // 不能再当畸形输入。保留真正不完整的 AND（WHERE a AND 缺右操作数）。
    const bad = ['SELECT', 'SELECT * FROM', 'SELECT * FROM t WHERE', 'FOO BAR', 'SELECT a FROM t WHERE a AND'];
    for (const sql of bad) {
      let threw = null;
      try { parseSQL(sql); } catch (e) { threw = e; }
      ok(`畸形输入抛出 Error: ${sql}`, threw instanceof Error);
    }
    // #21: WHERE 允许裸布尔谓词（WHERE a / WHERE 1 / WHERE NULL），不再视为畸形输入
    let bareThrew = null;
    try { parseSQL('SELECT a FROM t WHERE a'); } catch (e) { bareThrew = e; }
    ok('WHERE 裸列名合法（#21）', bareThrew === null);
    ok('WHERE 裸列名解析为裸布尔谓词',
      parseSQL('SELECT a FROM t WHERE a').where && parseSQL('SELECT a FROM t WHERE a').where.type === 'column');
    ok('空语句 parseSQL 返回 null', parseSQL('') === null);
    let threw = null;
    try { parseSQL('SELECT * FROM t WHERE a = ?'); } catch (e) { threw = e; }
    ok('未绑定参数不应在解析期报错', threw === null);
  }

  /* ================= BUG 修复: ROUND 非数值/负数位数不再崩溃 ================= */
  console.log('\n--- BUG 修复: ROUND MySQL 语义 ---');
  {
    const roundOf = async (expr) => rowsOf(await executeSQL(engine, `SELECT ${expr} AS v`, OPTS))[0][0];
    ok("ROUND('abc', 0) 返回 null 而非 TypeError", await roundOf("ROUND('abc', 0)") === null);
    ok("ROUND('abc') 返回 null", await roundOf("ROUND('abc')") === null);
    ok('ROUND(3.14159, 2) = 3.14', await roundOf('ROUND(3.14159, 2)') === 3.14);
    ok('ROUND(3.5) = 4', await roundOf('ROUND(3.5)') === 4);
    ok('ROUND(-3.5) = -4（半远离零，与 MySQL 一致）', await roundOf('ROUND(-3.5)') === -4);
    ok('ROUND(-2.5) = -3', await roundOf('ROUND(-2.5)') === -3);
    ok('ROUND(123.456, -1) = 120（负数位数）', await roundOf('ROUND(123.456, -1)') === 120);
    ok('ROUND(1.5, 101) 不再抛 RangeError', await roundOf('ROUND(1.5, 101)') === 1.5);
  }

  /* ================= BUG 修复: BETWEEN 含 NULL 的三值逻辑 ================= */
  console.log('\n--- BUG 修复: BETWEEN NULL 三值逻辑 ---');
  {
    const nrows = async (sql) => rowsOf(await executeSQL(engine, sql, OPTS)).length;
    // engine 行：sal 100/200/300/300
    ok('sal BETWEEN NULL AND 400 不选行', await nrows('SELECT id FROM emp WHERE sal BETWEEN NULL AND 400') === 0);
    ok('NOT sal BETWEEN NULL AND 400 不误选行', await nrows('SELECT id FROM emp WHERE NOT sal BETWEEN NULL AND 400') === 0);
    ok('对照 NOT sal = NULL 也不选行', await nrows('SELECT id FROM emp WHERE NOT sal = NULL') === 0);
    ok('正常 BETWEEN 区间仍工作', await nrows('SELECT id FROM emp WHERE sal BETWEEN 100 AND 200') === 2);
  }

  /* ================= 5.6.0: 相关子查询（曾静默返回 null） ================= */
  console.log('\n--- 5.6.0: 相关子查询 ---');
  {
    const users = [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }, { id: 3, name: 'Cara' }];
    const orders = [{ id: 1, uid: 1 }, { id: 2, uid: 1 }, { id: 3, uid: 1 }, { id: 4, uid: 3 }];
    const rel = {
      hasTable: () => true, truncate: async () => {}, flush: async () => {},
      find: async (t) => (t === 'orders' ? orders : users).map(r => ({ ...r })),
      getTableSchema: async (t) => (t === 'orders'
        ? { id: { type: 'integer', primaryKey: true }, uid: { type: 'integer' } }
        : { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } }),
    };
    // README 首页示例：修复前每行都是 null
    const r = await executeSQL(rel, 'SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.uid = u.id) AS c FROM users u', OPTS);
    ok('SELECT 列表相关标量子查询返回正确计数',
      JSON.stringify(rowsOf(r)) === '[["Alice",3],["Bob",0],["Cara",1]]', rowsOf(r));
    const r2 = await executeSQL(rel, 'SELECT name FROM users u WHERE (SELECT COUNT(*) FROM orders o WHERE o.uid = u.id) > 2', OPTS);
    ok('WHERE 中相关标量子查询', JSON.stringify(rowsOf(r2)) === '[["Alice"]]', rowsOf(r2));
    const r3 = await executeSQL(rel, 'SELECT name FROM users u WHERE u.id IN (SELECT uid FROM orders o WHERE o.uid = u.id)', OPTS);
    ok('相关 IN 子查询', JSON.stringify(rowsOf(r3)) === '[["Alice"],["Cara"]]', rowsOf(r3));
    const r4 = await executeSQL(rel, 'SELECT name FROM users WHERE id IN (SELECT uid FROM orders)', OPTS);
    ok('非相关 IN 仍正确', JSON.stringify(rowsOf(r4)) === '[["Alice"],["Cara"]]', rowsOf(r4));
    const r5 = await executeSQL(rel, 'SELECT (SELECT COUNT(*) FROM orders) AS n FROM users LIMIT 1', OPTS);
    ok('非相关标量子查询仍正确', JSON.stringify(rowsOf(r5)) === '[[4]]', rowsOf(r5));
    const r6 = await executeSQL(rel, 'SELECT name FROM users WHERE (id = 1 OR id = 3)', OPTS);
    ok('括号分组未被误判为子查询', JSON.stringify(rowsOf(r6)) === '[["Alice"],["Cara"]]', rowsOf(r6));
  }

  /* ================= 5.6.0: 表达式与算子 ================= */
  console.log('\n--- 5.6.0: CAST / ILIKE / ANY / ORDER BY 表达式 / FETCH FIRST ---');
  {
    ok('CAST 可解析', parseSQL('SELECT CAST(a AS INTEGER) FROM t').columns[0].scalar.type === 'cast');
    const c = await executeSQL(engine, 'SELECT CAST(sal AS TEXT) AS s FROM emp LIMIT 1', OPTS);
    ok('CAST 执行（转字符串）', JSON.stringify(rowsOf(c)) === '[["100"]]', rowsOf(c));
    const c2 = await executeSQL(engine, 'SELECT CAST(sal AS FLOAT) AS f FROM emp LIMIT 1', OPTS);
    ok('CAST 执行（转数值）', JSON.stringify(rowsOf(c2)) === '[[100]]', rowsOf(c2));

    ok('ILIKE 解析为大小写不敏感 like',
      parseSQL("SELECT * FROM t WHERE a ILIKE 'x'").where.ci === true);
    const i1 = await executeSQL(engine, "SELECT name FROM emp WHERE name ILIKE 'A'", OPTS);
    ok('ILIKE 大小写不敏感', JSON.stringify(rowsOf(i1)) === '[["a"]]', rowsOf(i1));

    const a1 = await executeSQL(engine, "SELECT name FROM emp WHERE sal = ANY (SELECT sal FROM emp WHERE dept = 'ops')", OPTS);
    ok('= ANY (SELECT ...)', rowsOf(a1).length === 2, rowsOf(a1));

    ok('ORDER BY 表达式可解析', typeof parseSQL('SELECT * FROM t ORDER BY a + b').orderBy[0].column === 'object');
    const o1 = await executeSQL(engine, 'SELECT sal FROM emp ORDER BY sal + 0 DESC', OPTS);
    ok('ORDER BY 表达式排序', JSON.stringify(rowsOf(o1)) === '[[300],[300],[200],[100]]', rowsOf(o1));
    const o2 = await executeSQL(engine, 'SELECT name FROM emp ORDER BY UPPER(name) DESC', OPTS);
    ok('ORDER BY 函数排序', JSON.stringify(rowsOf(o2)) === '[["d"],["c"],["b"],["a"]]', rowsOf(o2));
    const o3 = await executeSQL(engine, 'SELECT name FROM emp ORDER BY sal LIMIT 1', OPTS);
    ok('ORDER BY 列名 + LIMIT 未被破坏', JSON.stringify(rowsOf(o3)) === '[["a"]]', rowsOf(o3));

    const f1 = await executeSQL(engine, 'SELECT name FROM emp FETCH FIRST 2 ROWS ONLY', OPTS);
    ok('FETCH FIRST n ROWS ONLY', rowsOf(f1).length === 2, rowsOf(f1));
    ok('FETCH FIRST 写入 limit', parseSQL('SELECT * FROM t FETCH FIRST 7 ROWS ONLY').limit === 7);
  }

  /* ================= 5.6.0: FULL OUTER JOIN / WITH ROLLUP / EXPLAIN ================= */
  console.log('\n--- 5.6.0: FULL OUTER JOIN / WITH ROLLUP / EXPLAIN ---');
  {
    ok('FULL OUTER JOIN 可解析',
      parseSQL('SELECT * FROM a FULL OUTER JOIN b ON a.id = b.id').from.joins[0].type === 'full');

    const roll = await executeSQL(engine, 'SELECT dept, SUM(sal) AS total FROM emp GROUP BY dept WITH ROLLUP', OPTS);
    ok('WITH ROLLUP 追加汇总行', rowsOf(roll).length === 3 && rowsOf(roll)[2][0] === null, rowsOf(roll));
    ok('WITH ROLLUP 汇总值正确',
      rowsOf(roll)[2][1] === (100 + 200 + 300 + 300), rowsOf(roll)[2]);
    ok('WITH ROLLUP 可解析', parseSQL('SELECT a, SUM(b) FROM t GROUP BY a WITH ROLLUP').rollup === true);

    const ex = await executeSQL(engine, 'EXPLAIN SELECT name FROM emp WHERE sal > 50', OPTS);
    ok('EXPLAIN 返回计划行', Array.isArray(rowsOf(ex)) && rowsOf(ex).length > 0, rowsOf(ex));
    ok('EXPLAIN 计划含 SCAN', rowsOf(ex).some(r => String(r[0]).includes('SCAN')), rowsOf(ex));
    ok('EXPLAIN 展示被扫描的表', rowsOf(ex).some(r => r[1] === 'emp'), rowsOf(ex));
  }

  /* ================= 5.6.0: 可写引擎上的 DML 能力 ================= */
  console.log('\n--- 5.6.0: RETURNING / INSERT IGNORE / REPLACE / ON CONFLICT / 视图 ---');
  {
    const SCHEMAS = {
      emp: { id: { type: 'integer', primaryKey: true }, dept: { type: 'string' }, name: { type: 'string' }, sal: { type: 'integer' } },
    };
    const mkEngine = () => {
      const data = { emp: [{ id: 1, dept: 'eng', name: 'a', sal: 100 }] };
      return {
        hasTable: (t) => t in data,
        truncate: async () => {}, flush: async () => {},
        getTableSchema: async (t) => SCHEMAS[t],
        find: async (t) => JSON.parse(JSON.stringify(data[t] || [])),
        insert: async (t, rows) => { data[t] = (data[t] || []).concat(rows); return rows.map(r => r.id); },
        updateById: async (t, id, patch) => { const r = (data[t] || []).find(x => x.id === id); if (r) Object.assign(r, patch); return 1; },
        update: async (t, f, patch) => { let n = 0; for (const r of (data[t] || [])) if (Object.entries(f).every(([k, v]) => String(r[k]) === String(v))) { Object.assign(r, patch); n++; } return n; },
        removeByIds: async (t, ids) => { data[t] = (data[t] || []).filter(r => !ids.includes(r.id)); return ids.length; },
        removeById: async (t, id) => { data[t] = (data[t] || []).filter(r => r.id !== id); return 1; },
        dump: () => JSON.parse(JSON.stringify(data.emp)),
      };
    };

    ok('RETURNING 可解析', Array.isArray(parseSQL('INSERT INTO t (a) VALUES (1) RETURNING a').returning));
    ok('REPLACE 可解析', parseSQL('REPLACE INTO t (a) VALUES (1)').replace === true);
    ok('INSERT IGNORE 可解析', parseSQL('INSERT IGNORE INTO t (a) VALUES (1)').ignore === true);
    ok('ON CONFLICT DO NOTHING 可解析',
      parseSQL('INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO NOTHING').onConflict.action === 'nothing');
    ok('ON CONFLICT DO UPDATE 可解析',
      parseSQL('INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2').onConflict.action === 'update');
    ok('SAVEPOINT 可解析', parseSQL('SAVEPOINT sp1').type === 'savepoint');
    ok('ROLLBACK TO 可解析', parseSQL('ROLLBACK TO SAVEPOINT sp1').type === 'rollbackTo');
    ok('RELEASE SAVEPOINT 可解析', parseSQL('RELEASE SAVEPOINT sp1').type === 'releaseSavepoint');
    ok('CREATE VIEW 可解析', parseSQL('CREATE VIEW v AS SELECT * FROM t').type === 'createView');
    ok('DROP VIEW IF EXISTS 可解析', parseSQL('DROP VIEW IF EXISTS v').ifExists === true);

    const e1 = mkEngine();
    const ins = await executeSQL(e1, "INSERT INTO emp (id, dept, name, sal) VALUES (9, 'x', 'z', 1) RETURNING id, name", OPTS);
    ok('INSERT ... RETURNING 返回指定列',
      JSON.stringify(ins.returning.rows) === '[[9,"z"]]', ins.returning);

    const e2 = mkEngine();
    const del = await executeSQL(e2, 'DELETE FROM emp WHERE id = 1 RETURNING *', OPTS);
    ok('DELETE ... RETURNING 返回被删行',
      del.returning.rows.length === 1 && del.returning.rows[0][0] === 1, del.returning);

    const e3 = mkEngine();
    const up = await executeSQL(e3, 'UPDATE emp SET sal = 555 WHERE id = 1 RETURNING id, sal', OPTS);
    ok('UPDATE ... RETURNING 返回更新后行',
      JSON.stringify(up.returning.rows) === '[[1,555]]', up.returning);

    const e4 = mkEngine();
    let dupErr = null;
    try { await executeSQL(e4, "INSERT INTO emp (id, dept) VALUES (1, 'dup')", OPTS); } catch (err) { dupErr = err; }
    ok('默认主键冲突仍报 ER_DUP_ENTRY(1062)', dupErr && dupErr.code === 1062 && /Duplicate entry/i.test(dupErr.message), dupErr && (dupErr.code || dupErr.message));

    const e5 = mkEngine();
    const ig = await executeSQL(e5, "INSERT IGNORE INTO emp (id, dept) VALUES (1, 'ignored')", OPTS);
    ok('INSERT IGNORE 跳过冲突且不改数据',
      ig.affectedRows === 0 && ig.duplicateSkipped === 1 && e5.dump().length === 1, { ig, rows: e5.dump() });

    const e6 = mkEngine();
    const oc = await executeSQL(e6, "INSERT INTO emp (id, dept) VALUES (1, 'x') ON CONFLICT (id) DO NOTHING", OPTS);
    ok('ON CONFLICT DO NOTHING 跳过', oc.affectedRows === 0 && e6.dump()[0].dept === 'eng', e6.dump());

    const e7 = mkEngine();
    await executeSQL(e7, "INSERT INTO emp (id, dept) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET dept = 'upd2'", OPTS);
    ok('ON CONFLICT DO UPDATE 生效', e7.dump()[0].dept === 'upd2', e7.dump());

    const e8 = mkEngine();
    await executeSQL(e8, "REPLACE INTO emp (id, dept, name, sal) VALUES (1, 'replaced', 'r', 7)", OPTS);
    ok('REPLACE INTO 替换整行', e8.dump()[0].name === 'r' && e8.dump()[0].sal === 7, e8.dump());

    // 视图
    const e9 = mkEngine();
    await executeSQL(e9, "INSERT INTO emp (id, dept, name, sal) VALUES (2, 'ops', 'b', 200)", OPTS);
    await executeSQL(e9, "CREATE VIEW v_eng AS SELECT * FROM emp WHERE dept = 'eng'", OPTS);
    const vq = await executeSQL(e9, 'SELECT name FROM v_eng', OPTS);
    ok('视图可查询', JSON.stringify(rowsOf(vq)) === '[["a"]]', rowsOf(vq));
    let viewErr = null;
    try { await executeSQL(e9, 'CREATE VIEW v_eng AS SELECT * FROM emp', OPTS); } catch (err) { viewErr = err; }
    ok('重复创建视图报错', viewErr && /already exists/.test(viewErr.message));
    await executeSQL(e9, 'CREATE OR REPLACE VIEW v_eng AS SELECT * FROM emp', OPTS);
    const vq2 = await executeSQL(e9, 'SELECT COUNT(*) AS n FROM v_eng', OPTS);
    ok('CREATE OR REPLACE VIEW 覆盖生效', JSON.stringify(rowsOf(vq2)) === '[[2]]', rowsOf(vq2));
    await executeSQL(e9, 'DROP VIEW v_eng', OPTS);
    let goneErr = null;
    try { await executeSQL(e9, 'SELECT name FROM v_eng', OPTS); } catch (err) { goneErr = err; }
    ok('DROP VIEW 后视图不可查', goneErr !== null);
    const skippedDrop = await executeSQL(e9, 'DROP VIEW IF EXISTS nope', OPTS);
    ok('DROP VIEW IF EXISTS 不报错', skippedDrop && skippedDrop.skipped === true);

    // 保存点：引擎不支持时必须明确报错，绝不静默假装成功。
    //
    // 此前 SAVEPOINT 只是往 engine._savepoints 里登记个名字就返回成功，
    // 调用方以为保存点建好了，真要回滚时才发现根本不能用 —— 比报错更糟。
    // 现在 SAVEPOINT / ROLLBACK TO / RELEASE 都会先确认引擎有实现。
    const e10 = mkEngine();
    let spErr = null;
    try { await executeSQL(e10, 'SAVEPOINT sp1', OPTS); } catch (err) { spErr = err; }
    ok('不支持的引擎上 SAVEPOINT 明确报错（不静默假成功）',
      spErr instanceof Error && /savepoint/i.test(spErr.message));

    let rbErr = null;
    try { await executeSQL(e10, 'ROLLBACK TO SAVEPOINT sp1', OPTS); } catch (err) { rbErr = err; }
    ok('不支持的引擎上 ROLLBACK TO 明确报错',
      rbErr instanceof Error && /savepoint/i.test(rbErr.message));

    let relErr = null;
    try { await executeSQL(e10, 'RELEASE SAVEPOINT sp1', OPTS); } catch (err) { relErr = err; }
    ok('不支持的引擎上 RELEASE 明确报错',
      relErr instanceof Error && /savepoint/i.test(relErr.message));

    // 而内置的 Database 引擎是真的能回滚
    const { Database } = require('../index.js');
    const dbe = new Database(':memory:');
    await executeSQL(dbe, 'CREATE TABLE sp_t (id INT PRIMARY KEY, v TEXT)', OPTS);
    await executeSQL(dbe, "INSERT INTO sp_t VALUES (1,'a')", OPTS);
    await executeSQL(dbe, 'BEGIN', OPTS);
    await executeSQL(dbe, 'SAVEPOINT s1', OPTS);
    await executeSQL(dbe, "UPDATE sp_t SET v = 'b' WHERE id = 1", OPTS);
    await executeSQL(dbe, 'ROLLBACK TO SAVEPOINT s1', OPTS);
    const spRows = rowsOf(await executeSQL(dbe, 'SELECT v FROM sp_t', OPTS));
    await executeSQL(dbe, 'COMMIT', OPTS);
    ok('Database 引擎的保存点真的能回滚', JSON.stringify(spRows) === '[["a"]]', spRows);
  }

  /* ================= BUG 修复: 静默算错的标量函数（对齐 MySQL 8.0） ================= */
  console.log('\n--- BUG 修复: INSTR / REPEAT / SUM 空集 / CAST / ROUND ---');
  {
    const scalar = async (sql) => rowsOf(await executeSQL(engine, sql, OPTS))[0][0];
    // INSTR(str, substr)：参数顺序与 LOCATE 相反，此前共用代码导致恒为 0
    ok("INSTR('abc','bc') → 2", await scalar("SELECT INSTR('abc', 'bc') AS x") === 2);
    ok("INSTR('abc','z') → 0", await scalar("SELECT INSTR('abc', 'z') AS x") === 0);
    ok("LOCATE 不受影响", await scalar("SELECT LOCATE('bc', 'abc') AS x") === 2);
    // REPEAT 此前完全缺失
    ok("REPEAT('ab',3) → 'ababab'", await scalar("SELECT REPEAT('ab', 3) AS x") === 'ababab');
    ok("REPEAT('ab',0) → ''", await scalar("SELECT REPEAT('ab', 0) AS x") === '');
    // SUM 空集为 NULL（此前返回 0）
    ok('SUM 空结果集 → null',
      await scalar('SELECT SUM(sal) AS x FROM emp WHERE sal > 100000') === null);
    ok('SUM 非空仍正确', await scalar('SELECT SUM(sal) AS x FROM emp') === 900);
    // CAST(x AS INT)：数字前缀解析、非法为 0（此前返回 null）
    ok("CAST('abc' AS INT) → 0", await scalar("SELECT CAST('abc' AS INT) AS x") === 0);
    ok("CAST('12abc' AS INT) → 12", await scalar("SELECT CAST('12abc' AS INT) AS x") === 12);
    // MySQL 8.0：小数转整数是四舍五入（半远离零），不是截断 → 3.9 应为 4
    ok("CAST('3.9' AS INT) → 4", await scalar("SELECT CAST('3.9' AS INT) AS x") === 4);
    // ROUND 中点浮点偏差
    ok('ROUND(1.005, 2) → 1.01', await scalar('SELECT ROUND(1.005, 2) AS x') === 1.01);
    ok('ROUND(2.5, 0) → 3（半远离零）', await scalar('SELECT ROUND(2.5, 0) AS x') === 3);
    ok('ROUND(-3.5, 0) → -4', await scalar('SELECT ROUND(-3.5, 0) AS x') === -4);
    ok('ROUND(123.456, -1) → 120（负位数不崩溃）', await scalar('SELECT ROUND(123.456, -1) AS x') === 120);
  }

  /* ================= BUG 修复: SELECT 列表的括号/标量布尔 ================= */
  console.log('\n--- BUG 修复: SELECT 列表支持括号与标量布尔 ---');
  {
    const scalar = async (sql) => rowsOf(await executeSQL(engine, sql, OPTS))[0][0];
    ok('SELECT (1+2) → 3', await scalar('SELECT (1+2) AS x') === 3);
    ok('SELECT (2*(3+4)) → 14', await scalar('SELECT (2*(3+4)) AS x') === 14);
    ok('SELECT NOT 0 → 1', await scalar('SELECT NOT 0 AS x') === 1);
    ok('SELECT NOT 1 → 0', await scalar('SELECT NOT 1 AS x') === 0);
    ok("SELECT 'a' LIKE 'b' → 0", await scalar("SELECT 'a' LIKE 'b' AS x") === 0);
    ok("SELECT 'a' LIKE 'a' → 1", await scalar("SELECT 'a' LIKE 'a' AS x") === 1);
    ok('SELECT 1 = 1 → 1', await scalar('SELECT 1 = 1 AS x') === 1);
  }

  /* ================= BUG 修复: 日期加减的月末钳制（MySQL 语义） ================= */
  console.log('\n--- BUG 修复: DATE_ADD/SUB 月末钳制 ---');
  {
    const expr = async (sql) => rowsOf(await executeSQL(engine, sql, OPTS))[0][0];
    // JS setMonth/setFullYear 会溢出（1-31 +1 月 → 3-03），MySQL 夹到月末（→ 2-28）
    ok('1-31 +1 MONTH → 2-28',
      await expr("SELECT DATE_ADD('2023-01-31', INTERVAL 1 MONTH) AS x") === '2023-02-28');
    ok('闰年 2-29 +1 YEAR → 2-28',
      await expr("SELECT DATE_ADD('2024-02-29', INTERVAL 1 YEAR) AS x") === '2025-02-28');
    ok('3-31 +1 QUARTER → 6-30',
      await expr("SELECT DATE_ADD('2023-03-31', INTERVAL 1 QUARTER) AS x") === '2023-06-30');
    ok('2-29 +1 YEAR → 2-28',
      await expr("SELECT DATE_ADD('2020-02-29', INTERVAL 1 YEAR) AS x") === '2021-02-28');
    ok('非月末 +1 MONTH 不变',
      await expr("SELECT DATE_ADD('2023-01-15', INTERVAL 1 MONTH) AS x") === '2023-02-15');
    ok('DATE_SUB 月末同样钳制',
      await expr("SELECT DATE_SUB('2023-03-31', INTERVAL 1 MONTH) AS x") === '2023-02-28');
    ok('12-31 +2 MONTH → 闰年 2-29',
      await expr("SELECT DATE_ADD('2023-12-31', INTERVAL 2 MONTH) AS x") === '2024-02-29');
    ok('DAY 单位不受影响',
      await expr("SELECT DATE_ADD('2023-01-31', INTERVAL 1 DAY) AS x") === '2023-02-01');
  }

  /* ---- ORDER BY 引用与聚合函数同名的输出别名（曾报 got 'AVG'）---- */
  console.log('\n--- BUG 修复: 分组查询的 ORDER BY ---');
  {
    const run = async (sql) => executeSQL(engine, sql, OPTS);
    // mock 的 emp 表：eng(sal 100,200) / ops(sal 300,300)
    // → SUM: eng=300 ops=600 | AVG: eng=150 ops=300 | MAX: eng=200 ops=300 | MIN: eng=100 ops=300

    // (1) 别名恰好是聚合函数名：AVG/SUM/COUNT/MAX/MIN 都在关键字表里，
    //     词法器标成 keyword 后既进不了 parseColumnRef，也不满足「后面跟 (」的聚合调用条件。
    for (const [fn, agg, expectFirst] of [
      ['AVG', 'ROUND(AVG(sal),1)', 300],
      ['SUM', 'SUM(sal)', 600],
      ['MAX', 'MAX(sal)', 300],
      ['MIN', 'MIN(sal)', 300],
    ]) {
      const sql = `SELECT dept, ${agg} AS ${fn} FROM emp GROUP BY dept ORDER BY ${fn} DESC`;
      let rows = null, err = null;
      try { rows = (await run(sql)).rows; } catch (e) { err = e; }
      ok(`ORDER BY ${fn}（别名与聚合函数同名）`, err === null && Array.isArray(rows) && rows.length === 2,
        err ? String(err.message || err) : rows);
      ok(`  └ ${fn} DESC 排序结果正确（首行 ${expectFirst}）`,
        !!rows && rows[0] && rows[0][1] === expectFirst, rows);
    }

    // (2) COUNT 两组都是 2，只能验证可解析 + 稳定
    const c = await run(`SELECT dept, COUNT(*) AS COUNT FROM emp GROUP BY dept ORDER BY COUNT DESC`);
    ok('ORDER BY COUNT（别名与聚合函数同名）', c.rows.length === 2, c.rows);

    // (3) 分组查询此前 ORDER BY 完全不生效（直接 return，跳过了排序）
    const desc = await run(`SELECT dept, SUM(sal) AS total FROM emp GROUP BY dept ORDER BY total DESC`);
    ok('分组 + ORDER BY 别名 DESC 生效（此前被忽略）',
      desc.rows.length === 2 && desc.rows[0][0] === 'ops' && desc.rows[0][1] === 600, desc.rows);
    const asc = await run(`SELECT dept, SUM(sal) AS total FROM emp GROUP BY dept ORDER BY total ASC`);
    ok('分组 + ORDER BY 别名 ASC 生效',
      asc.rows[0][0] === 'eng' && asc.rows[0][1] === 300, asc.rows);
    const byPos = await run(`SELECT dept, SUM(sal) AS total FROM emp GROUP BY dept ORDER BY 2 DESC`);
    ok('分组 + ORDER BY 位置序号生效',
      byPos.rows[0][0] === 'ops' && byPos.rows[0][1] === 600, byPos.rows);
    const byCol = await run(`SELECT dept, sal FROM emp GROUP BY dept ORDER BY dept DESC`);
    ok('分组 + ORDER BY 普通列生效',
      byCol.rows[0][0] === 'ops', byCol.rows);

    // (4) 嵌套聚合：ROUND(AVG(x),1) 曾恒为 null
    const avg = await run(`SELECT dept, ROUND(AVG(sal),1) AS AVG FROM emp GROUP BY dept ORDER BY AVG DESC`);
    ok('嵌套聚合 ROUND(AVG(sal),1) 返回数值而非 null',
      avg.rows[0][1] === 300 && avg.rows[1][1] === 150, avg.rows);

    // (5) LIMIT 在分组路径上也要生效
    const lim = await run(`SELECT dept, SUM(sal) AS total FROM emp GROUP BY dept ORDER BY total DESC LIMIT 1`);
    ok('分组 + ORDER BY + LIMIT 只返回 1 行', lim.rows.length === 1 && lim.rows[0][0] === 'ops', lim.rows);
  }

  /* ---- 括号分组后接运算符：曾报 Unexpected token '*' ---- */
  console.log('\n--- BUG 修复: 括号分组参与后续运算 ---');
  {
    const run = async (sql) => executeSQL(engine, sql, OPTS);
    // parseNot 的括号分组分支：解析到 ')' 就闭合返回，运算符留在流里
    const cases = [
      ['SELECT (1+2)*3 AS v', 9],
      ['SELECT (3)*4 AS v', 12],
      ['SELECT (1+2)*(3+4) AS v', 21],
      ['SELECT (1+2)/2 AS v', 1.5],
      ['SELECT 10-(2+3) AS v', 5],
      ['SELECT (2+3)%2 AS v', 1],
      ['SELECT (1+2)+3 AS v', 6],
      ['SELECT ((1+2))*3 AS v', 9],      // 嵌套括号
      ['SELECT (1+2) AS v', 3],         // 无运算符（回归对照）
      ['SELECT 2*(3+4) AS v', 14],       // ( 在右操作数位置（回归对照）
    ];
    for (const [sql, expect] of cases) {
      let got = null, err = null;
      try { got = (await run(sql)).rows[0][0]; } catch (e) { err = e; }
      ok(`${sql} = ${expect}`, err === null && got === expect,
        err ? String(err.message || err) : got);
    }

    // WHERE 里的括号同样要能参与比较
    const w = await run(`SELECT name FROM emp WHERE (sal + 100) > 350 ORDER BY sal DESC`);
    ok('WHERE (sal+100) > 350 括号参与比较',
      w.rows.length === 2 && w.rows[0][0] === 'c' && w.rows[1][0] === 'd', w.rows);
  }

  /* ---- 聚合参与算术：SUM(x)/COUNT(*) 这类写法曾直接报错 ---- */
  console.log('\n--- BUG 修复: 聚合函数参与算术运算 ---');
  {
    const run = async (sql) => executeSQL(engine, sql, OPTS);
    // mock emp: eng(sal 100,200) / ops(sal 300,300)
    // 全表 SUM=900 COUNT=4 AVG=225 MIN=100 MAX=300
    const cases = [
      ['SELECT SUM(sal)/COUNT(*) AS avg FROM emp', 225],   // 算平均值的标准写法
      ['SELECT SUM(sal)-MIN(sal) AS range FROM emp', 800], // 极差
      ['SELECT MAX(sal)*2 AS m FROM emp', 600],
      ['SELECT SUM(sal)+1 AS s FROM emp', 901],
      ['SELECT COUNT(*)*100 AS c FROM emp', 400],
      ['SELECT SUM(sal)/COUNT(*) FROM emp', 225],         // 无别名
    ];
    for (const [sql, expect] of cases) {
      let got = null, err = null;
      try { got = (await run(sql)).rows[0][0]; } catch (e) { err = e; }
      ok(`${sql} = ${expect}`, err === null && got === expect,
        err ? String(err.message || err) : got);
    }

    // 分组场景：分组路径也要能算 SUM/COUNT
    const g = await run(`SELECT dept, SUM(sal)/COUNT(*) AS avg FROM emp GROUP BY dept ORDER BY avg DESC`);
    ok('分组 + SUM/COUNT 每组各自的平均',
      g.rows.length === 2 && g.rows[0][0] === 'ops' && g.rows[0][1] === 300
      && g.rows[1][1] === 150, g.rows);

    // 与其它聚合混用不能互相破坏
    const m = await run(`SELECT SUM(sal)/COUNT(*) AS avg, MAX(sal) AS mx, MIN(sal) AS mn FROM emp`);
    ok('SUM/COUNT 与 MAX/MIN 并存', m.rows[0][0] === 225 && m.rows[0][1] === 300 && m.rows[0][2] === 100, m.rows);

    // 原有路径回归对照（不带运算符）
    const s = await run(`SELECT SUM(sal) AS s, COUNT(*) AS c, AVG(sal) AS a FROM emp`);
    ok('SUM/COUNT/AVG 单独使用不受影响', s.rows[0][0] === 900 && s.rows[0][1] === 4 && s.rows[0][2] === 225, s.rows);
  }

  /* ---- TIMESTAMPDIFF 整月差：曾按日历月差高估 ---- */
  console.log('\n--- BUG 修复: TIMESTAMPDIFF 整月差语义 ---');
  {
    const run = async (sql) => executeSQL(engine, sql, OPTS);
    // MySQL：先算日历月差，再按「结束日的日 < 起始日的日」退一档。
    // 只算日历月差会高估，且 YEAR 同样受影响。
    const cases = [
      // [SQL 片段, 期望, 描述]
      [`TIMESTAMPDIFF(MONTH,'2026-01-31','2026-03-01')`, 1, '月末出发不足整月'],
      [`TIMESTAMPDIFF(MONTH,'2026-01-15','2026-03-14')`, 1, '差一月零29天不满两月'],
      [`TIMESTAMPDIFF(MONTH,'2026-01-01','2026-03-01')`, 2, '月初对齐'],
      [`TIMESTAMPDIFF(MONTH,'2026-01-15','2026-03-15')`, 2, '同日对齐'],
      [`TIMESTAMPDIFF(YEAR,'2020-06-15','2026-06-14')`, 5, 'YEAR 差一天不满整年'],
      [`TIMESTAMPDIFF(YEAR,'2020-06-15','2026-06-15')`, 6, 'YEAR 整年'],
      [`TIMESTAMPDIFF(QUARTER,'2026-01-01','2026-07-01')`, 2, 'QUARTER 整季'],
      [`TIMESTAMPDIFF(DAY,'2026-01-01','2026-03-01')`, 59, 'DAY 不受影响'],
    ];
    for (const [expr, expect, desc] of cases) {
      let got = null, err = null;
      try { got = (await run(`SELECT ${expr} AS v`)).rows[0][0]; } catch (e) { err = e; }
      ok(`${desc}: ${expr} = ${expect}`, err === null && got === expect,
        err ? String(err.message || err) : got);
    }
  }

  /* ---- 隐式类型转换：+ 必须是算术而非字符串拼接 ---- */
  console.log('\n--- BUG 修复: 算术运算中的隐式类型转换 ---');
  {
    const run = async (sql) => executeSQL(engine, sql, OPTS);
    // 语义已用 Python sqlite3 实测核对：'5'+5=10、'abc'+1=1、'a'+'b'=0
    const cases = [
      [`SELECT '5' + 5 AS v`, 10, '数字字符串 + 数字'],
      [`SELECT 5 + '5' AS v`, 10, '数字 + 数字字符串'],
      [`SELECT '5' + '5' AS v`, 10, '两个数字字符串'],
      [`SELECT '2.5' * 2 AS v`, 5, '数字字符串乘法'],
      [`SELECT '10' - 4 AS v`, 6, '数字字符串减法'],
      [`SELECT 'abc' + 1 AS v`, 1, '非数字按 0（MySQL/SQLite 语义）'],
      [`SELECT 'a' + 'b' AS v`, 0, '两侧都非数字返 0'],
      [`SELECT 1 + 2 AS v`, 3, '纯数字回归对照'],
    ];
    for (const [sql, expect, desc] of cases) {
      let got = null, err = null;
      try { got = (await run(sql)).rows[0][0]; } catch (e) { err = e; }
      ok(`${desc}: ${sql} = ${expect}`, err === null && got === expect,
        err ? String(err.message || err) : got);
    }

    // CAST(... AS SIGNED) 是 MySQL 整型别名，此前未列入整型分支，
    // 导致 CAST('12abc' AS SIGNED) 原样返回字符串
    const cast = [
      [`SELECT CAST('12abc' AS SIGNED) AS v`, 12, 'SIGNED 取数字前缀'],
      [`SELECT CAST('abc' AS SIGNED) AS v`, 0, 'SIGNED 非数字返 0'],
      // 小数按 MySQL 语义四舍五入（此前实现与这两条断言都写成了截断，已修正）
      [`SELECT CAST(12.9 AS SIGNED) AS v`, 13, 'SIGNED 四舍五入小数'],
      [`SELECT CAST(12.9 AS INTEGER) AS v`, 13, 'INTEGER 与 SIGNED 一致'],
    ];
    for (const [sql, expect, desc] of cast) {
      let got = null, err = null;
      try { got = (await run(sql)).rows[0][0]; } catch (e) { err = e; }
      ok(`${desc}: ${sql} = ${expect}`, err === null && got === expect,
        err ? String(err.message || err) : got);
    }
  }

  /* ---- CASE WHEN 裸值条件 + 补齐缺失的 MySQL 函数 ---- */
  console.log('\n--- BUG 修复: CASE 裸值条件 / SIGN / TRUNCATE / SUBSTRING_INDEX ---');
  {
    const run = async (sql) => executeSQL(engine, sql, OPTS);
    const one = async (sql) => (await run(sql)).rows[0][0];

    // 搜索形式 CASE 的条件可能是裸值/裸列，此前 parseComparison 只收比较式
    const caseCases = [
      [`SELECT CASE WHEN 1 THEN 'a' ELSE 'b' END AS v`, 'a', 'CASE WHEN 裸数字'],
      [`SELECT CASE WHEN 0 THEN 'a' ELSE 'b' END AS v`, 'b', 'CASE WHEN 假'],
      [`SELECT CASE WHEN NULL THEN 'a' ELSE 'b' END AS v`, 'b', 'CASE WHEN NULL 走 ELSE'],
      [`SELECT CASE WHEN 1=1 THEN 'a' ELSE 'b' END AS v`, 'a', 'CASE WHEN 比较式'],
      [`SELECT CASE WHEN 1 IN (1,2) THEN 'y' ELSE 'n' END AS v`, 'y', 'CASE WHEN IN'],
      [`SELECT CASE 2 WHEN 2 THEN 'y' ELSE 'n' END AS v`, 'y', 'CASE 简单形式'],
    ];
    for (const [sql, expect, desc] of caseCases) {
      let got = null, err = null;
      try { got = await one(sql); } catch (e) { err = e; }
      ok(`${desc}`, err === null && got === expect, err ? String(err.message || err) : got);
    }

    // 缺失的 MySQL 函数
    const fnCases = [
      ['SIGN(-9)', -1, 'SIGN 负'], ['SIGN(9)', 1, 'SIGN 正'], ['SIGN(0)', 0, 'SIGN 零'],
      ['TRUNCATE(3.987,2)', 3.98, 'TRUNCATE 截断而非四舍五入'],
      ['TRUNCATE(-3.987,2)', -3.98, 'TRUNCATE 负数'],
      [`SUBSTRING_INDEX('a.b.c','.',2)`, 'a.b', 'SUBSTRING_INDEX 取左'],
      [`SUBSTRING_INDEX('a.b.c','.',-1)`, 'c', 'SUBSTRING_INDEX 取右'],
      [`SUBSTRING_INDEX('a.b.c','.',0)`, '', 'SUBSTRING_INDEX 取 0 段'],
    ];
    for (const [expr, expect, desc] of fnCases) {
      let got = null, err = null;
      try { got = await one(`SELECT ${expr} AS v`); } catch (e) { err = e; }
      ok(`${desc}: ${expr} = ${JSON.stringify(expect)}`, err === null && got === expect,
        err ? String(err.message || err) : got);
    }
  }

  /* ---- 列级 CHECK 约束：此前直接报 CREATE TABLE 语法错误 ---- */
  console.log('\n--- BUG 修复: 列级 CHECK 约束解析 ---');
  {
    // 表级 CHECK 早已能解析（同样只是跳过），列级却会报
    //   Expected ',' or ')' in CREATE TABLE, got 'CHECK'
    // 因为 parseColumnDef 的 default 分支直接 return def，把 CHECK 留在流里。
    // CHECK 刻意不在 KEYWORDS 里（避免影响同名标识符），要用 isWord 匹配。
    const ddls = [
      `CREATE TABLE ck1 (a INT CHECK(a > 0))`,
      `CREATE TABLE ck2 (a INT CHECK(a > 0), b TEXT)`,
      `CREATE TABLE ck3 (a INT NOT NULL CHECK(a > 0))`,
      `CREATE TABLE ck4 (a TEXT, b INT CHECK(b > 0))`,
      `CREATE TABLE ck5 (a INT, CHECK(a > 0))`,       // 表级（回归对照）
      `CREATE TABLE ck6 (a INT UNIQUE CHECK(a > 0))`,
    ];
    for (const ddl of ddls) {
      let err = null;
      try { parseSQL(ddl); } catch (e) { err = e; }
      ok(`可解析：${ddl}`, err === null, err ? String(err.message || err) : '');
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();
