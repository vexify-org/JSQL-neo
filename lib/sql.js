// N1-fix: createError 此前未导入，UPDATE 无主键表时抛 ReferenceError（而非预期的 SQL 错误）
const { createError } = require('./errors');
const crypto = require('crypto');
// audit12 D/05：Mongo 托管集合经 SQL 路径落库时兜底生成文档 `_id`
const { ObjectId } = require('./objectid');
// #75：WHERE 里 DATETIME 字面量要与 INSERT 走同一套规范化规则
const { validateDateType } = require('./date-types');
// #78：UNION/INTERSECT/EXCEPT 去重键对 BigInt 安全（JSON.stringify 遇到 BigInt 抛错）
const bigintJson = require('./bigint_json');
const vectorLib = require('./vector');

// #577/#578：CTE / 视图的列名清单数量必须和 SELECT 列数一致（MySQL ER_VIEW_WRONG_LIST 1353）
function wrongColumnListError() {
  const e = new Error('SELECT list and column names list have different column counts');
  e.code = 1353;
  return e;
}

// audit13 F/02：把 BEGIN/START TRANSACTION 声明的隔离级别词归一到内部级别名。
function normalizeIsolationLevel(s) {
  const map = {
    'READ UNCOMMITTED': 'READ_UNCOMMITTED',
    'READ COMMITTED': 'READ_COMMITTED',
    'REPEATABLE READ': 'REPEATABLE_READ',
    'SERIALIZABLE': 'SERIALIZABLE'
  };
  const k = String(s || '').trim().replace(/\s+/g, ' ').toUpperCase();
  return map[k] || null;
}

const DANGEROUS_SQL = [
  { re: /^INTO$/, next: /^(OUTFILE|DUMPFILE)$/, name: 'INTO OUTFILE/DUMPFILE' },
  { re: /^LOAD$/, next: /^(FILE|DATA)$/, name: 'LOAD_FILE/LOAD DATA' },
  { re: /^LOAD_FILE$/, name: 'LOAD_FILE' },
  { re: /^LOAD_DATA$/, next: /^(INFILE)$/, name: 'LOAD DATA INFILE' },
  { re: /^SLEEP$/, name: 'SLEEP' },
  { re: /^BENCHMARK$/, name: 'BENCHMARK' },
  { re: /^GET_LOCK$/, name: 'GET_LOCK' },
  { re: /^RELEASE_LOCK$/, name: 'RELEASE_LOCK' },
  { re: /^SONAME$/, name: 'UDF SONAME' },
  { re: /^SYSEXEC$|^SYS_EXEC$/, name: 'sys_exec' },
];

// SQL 文本体积上限（默认 64 MiB）：防止超大、无分号的输入造成无界内存消耗
// （CWE-770）。可在 executeSQL 通过 opts.maxSqlLength 放宽/关闭（传 Infinity）。
const DEFAULT_MAX_SQL_LENGTH = 64 * 1024 * 1024;

/**
 * 构造 SELECT 结果对象，`rows` 改为惰性 getter。
 *
 * `rows` 只是 `raw` 的逐行投影（每行一个值数组）。10 万行的全表扫描此前会
 * 立刻多遍历一遍、多分配 10 万个数组，而且 `rows` 与 `raw` 同时常驻：RSS 直接
 * 翻倍，扫描/聚合慢 30% 以上（#718 / #719，WASM 内存模式最明显）。
 * 惰性化后，只读 `raw`（对象形态）的调用方完全不付投影成本；读 `rows` 也只算一次。
 *
 * #718：结果信封（buildResultEnvelope）会重建 `raw`（raw 契约 = columns × rows
 * 的 zip）。若 raw 只能从 rows 派生，读 raw 就必然物化 10 万个投影数组 ——
 * 惰性设计等于白做。所以这里把「源行 + 投影函数」一并交给信封，让 raw 可以
 * 直接从源行投影出对象形态，不必经过中间的投影数组。
 */
function makeSelectResult(fields, raw, project) {
  const out = Object.assign({ ok: true, type: 'select' }, fields, { raw });
  let cache = null;
  // #718 之后结果信封不再触碰 rows getter，投影期错误（如未知函数 1305）会被
  // 推迟到调用方读 rows/raw 时才抛；不读结果的调用方于是拿到一个"成功"结果。
  // 返回前对首行做一次投影校验，把这类错误重新拉回查询时抛出；只多算一行，
  // 不影响大结果集的惰性收益。首行结果留给物化复用，避免重复求值。
  let firstRow = null;
  if (raw.length > 0) firstRow = project(raw[0]);
  const materialize = () => {
    if (cache === null) {
      if (firstRow !== null) {
        cache = new Array(raw.length);
        cache[0] = firstRow;
        for (let i = 1; i < raw.length; i++) cache[i] = project(raw[i]);
      } else {
        cache = raw.map(project);
      }
      // BigInt 归一化必须发生在物化的那一刻 —— 惰性化之后没有「统一的收尾时机」，
      // 放晚了读到的就是未被归一化的 BigInt（JSON.stringify 会直接抛）。
      finalizeRowsArray(cache);
    }
    return cache;
  };
  Object.defineProperty(out, 'rows', {
    enumerable: true,
    configurable: true,
    get() {
      return materialize();
    },
    set(v) { cache = v; },
  });
  // 非枚举：内部元数据，不进 Object.keys / JSON.stringify。
  Object.defineProperty(out, '__jsqlSource', {
    value: {
      raw,
      project,
      // 已物化则返回缓存，未物化返回 null —— 让信封判断能否直接复用投影数组。
      peek: () => cache,
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return out;
}

/**
 * 检测破坏性 SQL（DROP / TRUNCATE / DELETE / UPDATE 无 WHERE 等）。
 *
 * 依赖解析产物（AST）而非裸 token：只有语法层才知道 `DELETE FROM t` 里
 * 到底有没有 WHERE（子查询里的 WHERE 不该被误判）。返回描述字符串；
 * 安全语句返回 null。
 */
// audit17 U8-02：TIMESTAMP 内部以 epoch 秒存储，但 SELECT 输出必须与 DATETIME 一样是
// UTC 墙上时间串（'YYYY-MM-DD HH:MM:SS'；TIMESTAMP(n) 亚秒保留 '.mmm'），不再把内部 epoch 裸露给调用方。
function formatTimestampWall(value) {
  if (value === null || value === undefined || typeof value === 'string') return value;
  if (!(typeof value === 'number' && Number.isFinite(value))) return value;
  const neg = value < 0;
  const ms = Math.round(Math.abs(value) * 1000) * (neg ? -1 : 1);
  const d = new Date(ms);
  if (isNaN(d.getTime())) return value;
  const p = (n) => String(n).padStart(2, '0');
  let out = `${String(d.getUTCFullYear()).padStart(4, '0')}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  const frac = ((ms % 1000) + 1000) % 1000;
  if (frac !== 0) out += '.' + String(frac).padStart(3, '0');
  return out;
}

// audit17 U8-07：DECIMAL(p,s) 列读出按标度 s 固定小数位（11 → '11.00'、3.5 → '3.50'）；
// 已经写足 s 位小数的数值仍按 number 返回，保持既有数值消费方（1.01 / 123.46）不回归。
function formatDecimalColumnOutput(def, value) {
  if (value === null || value === undefined) return value;
  const scale = def && (def.decimalScale !== undefined ? def.decimalScale : def.scale);
  if (scale === null || scale === undefined || !(scale > 0)) return value;
  const str = typeof value === 'number' ? String(value) : String(value).trim();
  if (/[eE]/.test(str)) return value;
  const dot = str.indexOf('.');
  const fracLen = dot >= 0 ? str.length - dot - 1 : 0;
  if (fracLen >= scale) return value;
  const num = Number(str);
  if (!Number.isFinite(num)) return value;
  return num.toFixed(scale);
}

function formatSelectOutputValue(def, value) {
  if (!def || value === null || value === undefined) return value;
  const t = String(def.type || '').toLowerCase();
  const raw = String(def.rawType || '').toLowerCase();
  if (t === 'timestamp' || raw === 'timestamp') return formatTimestampWall(value);
  if (def.numericType === 'numeric' || raw === 'decimal' || raw === 'numeric' || t === 'decimal') {
    return formatDecimalColumnOutput(def, value);
  }
  return value;
}

function findDestructiveSQL(stmt) {
  if (!stmt || typeof stmt !== 'object') return null;
  switch (stmt.type) {
    case 'dropTable':
      return `DROP TABLE ${(stmt.tables && stmt.tables.length ? stmt.tables : [stmt.table]).join(', ')}`;
    case 'dropDatabase':
      return `DROP DATABASE ${stmt.database}`;
    case 'dropIndex':
      return `DROP INDEX ${stmt.name || ''}`;
    case 'truncate':
      return `TRUNCATE ${stmt.name || ''}`;
    case 'delete':
      if (stmt.where == null) return `DELETE without WHERE (table ${stmt.table})`;
      return null;
    case 'update':
      if (stmt.where == null) return `UPDATE without WHERE (table ${stmt.table})`;
      return null;
    case 'alterTable':
      // ALTER TABLE ... DROP COLUMN / DROP DEFAULT / DROP INDEX 等是标准迁移 DDL，
      // 不在守卫范围内（守卫只拦无 WHERE 的 DROP/TRUNCATE/DELETE/UPDATE，见 6.5.18 changelog）。
      return null;
    default:
      return null;
  }
}

function findDangerousSQL(tokens) {
  // 先把注释去掉，防止通过 /*comment*/DROP 绕过检测
  const commentStripped = [];
  let skip = false;
  for (const t of tokens) {
    if (t.type === 'comment') { skip = true; continue; }
    if (!skip) commentStripped.push(t);
    else skip = false;
  }
  for (let i = 0; i < commentStripped.length; i++) {
    const t = commentStripped[i];
    if (t.type !== 'keyword' && t.type !== 'ident') continue;
    const upper = String(t.value).toUpperCase();
    for (const d of DANGEROUS_SQL) {
      if (d.re.test(upper)) {
        if (d.next) {
          const nxt = commentStripped[i + 1];
          if (nxt && d.next.test(String(nxt.value).toUpperCase())) {
            return d.name;
          }
        } else {
          return d.name;
        }
      }
    }
  }
  return null;
}

class SQLToken {
  constructor(type, value, pos) {
    this.type = type;   // 'keyword' | 'ident' | 'number' | 'string' | 'op' | 'eof'
    this.value = value;
    this.pos = pos;
  }
}

const KEYWORDS = new Set([
  'CREATE', 'TABLE', 'DROP', 'INSERT', 'INTO', 'VALUES', 'SELECT', 'FROM',
  'WHERE', 'UPDATE', 'SET', 'DELETE', 'AND', 'OR', 'NOT', 'NULL', 'IS',
  'LIKE', 'IN', 'LIMIT', 'OFFSET', 'ORDER', 'BY', 'ASC', 'DESC', 'PRIMARY',
  'KEY', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'INTEGER', 'INT', 'BIGINT', 'STRING', 'TEXT',
  'VARCHAR', 'CHAR', 'FLOAT', 'DOUBLE', 'REAL', 'NUMERIC', 'DECIMAL', 'BOOLEAN', 'BOOL', 'DATE', 'DATETIME',
  'TIMESTAMP', 'ANY', 'OBJECT', 'ARRAY', 'JSON', 'SMALLINT', 'TINYINT', 'BEGIN', 'COMMIT', 'ROLLBACK',
  'START',
  'TRANSACTION', 'WORK', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'AS', 'UNIQUE',
  'NOTNULL', 'DEFAULT', 'IF', 'EXISTS', 'DISTINCT', 'SHOW', 'USE', 'TABLES',
  'DATABASES', 'DATABASE', 'DESCRIBE', 'DESC', 'ON', 'DUPLICATE',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS',
  'GROUP', 'HAVING', 'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'BETWEEN', 'USING', 'FULL', 'UNSIGNED', 'ZEROFILL', 'TRUNCATE', 'COLLATE', 'CHARACTER',
  'ALTER', 'ADD', 'COLUMN', 'MODIFY', 'CHANGE', 'INDEX', 'FOREIGN', 'REFERENCES',
  'CONSTRAINT', 'RENAME', 'TO', 'AFTER', 'FIRST', 'ENGINE', 'AUTO_INCREMENT', 'SPATIAL',
  'REGEXP', 'TRUE', 'FALSE', 'RLIKE', 'PRAGMA', 'REPLACE', 'BLOB', 'RAISE', 'IGNORE',
  // 5.5.0 新增：CTE 与集合运算符
  'WITH', 'RECURSIVE', 'INTERSECT', 'EXCEPT'
  // 注意：OVER / PARTITION / UNBOUNDED / PRECEDING / FOLLOWING 等刻意不加入此表。
  // 它们同时是常见标识符（列名 rank、current、row…），若被词法层标记为 keyword
  // 会让 `SELECT rank FROM t` 之类的既有语句解析失败。这些词改由 Parser.isWord()
  // 在语法层按上下文大小写不敏感地匹配，从而不破坏既有解析行为。
]);

/**
 * MySQL 里属于「非保留」的关键字 —— 可以不加反引号直接当表名/列名。
 *
 * 词法层为了识别语法把它们标成了 keyword（parseColumnDef 还依赖这一点来认类型），
 * 但**在「期望一个名字」的位置必须放行**。否则下面这些最普通的写法都会被拒：
 *     CREATE TABLE t (date DATE, text TEXT, count INT)
 *     SELECT date, count FROM t
 * 实测 64 个常见列名里有 31 个被拒，其中 `date` / `text` / `count` / `engine` /
 * `first` / `after` 在 MySQL 里都不是保留字，用户没有理由必须加反引号。
 *
 * 这里的做法与文件末尾 OVER / PARTITION 那条注释同一个思路：
 * 不让词法层去区分，改由语法层按上下文决定。真正的保留字
 * （TABLE / SELECT / KEY / ORDER / INDEX / GROUP ...）仍然要求反引号。
 */
const NON_RESERVED_KEYWORDS = new Set([
  // 数据类型
  'DATE', 'DATETIME', 'TIME', 'TIMESTAMP', 'TEXT', 'BLOB', 'VARCHAR', 'CHAR',
  'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'FLOAT', 'DOUBLE', 'REAL',
  'NUMERIC', 'DECIMAL', 'BOOLEAN', 'BOOL', 'JSON', 'STRING', 'OBJECT', 'ARRAY', 'ANY',
  // 列属性 / ALTER 的位置标记
  'AFTER', 'FIRST', 'UNSIGNED', 'ZEROFILL', 'ENGINE', 'IGNORE', 'SPATIAL',
  'AUTOINCREMENT', 'AUTO_INCREMENT', 'NOTNULL',
  // 其余非保留字（含库名/describe 这类信息模式用语）
  'START', 'WORK', 'TRANSACTION', 'DUPLICATE', 'MODIFY', 'CHANGE', 'CONSTRAINT',
  'COLLATE', 'CHARACTER', 'DATABASE', 'DATABASES', 'TABLES', 'SHOW', 'DESCRIBE',
  'RAISE', 'PRAGMA', 'REGEXP', 'RLIKE',
  // 聚合函数名：MySQL 里它们根本不是关键字
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
]);

/**
 * 这个 token 能不能当作一个名字（表名 / 列名）。
 * ident 自然可以；上面那张表里的 keyword 也可以；其余 keyword 不行。
 */
function isUsableNameToken(t) {
  if (!t) return false;
  if (t.type === 'ident') return true;
  return t.type === 'keyword' && NON_RESERVED_KEYWORDS.has(String(t.value).toUpperCase());
}

/**
 * 取一个名字 token 的拼写。
 *
 * 关键字 token 的 value 在词法层被统一大写了（'date' → 'DATE'），
 * 拿它当列名会让 `CREATE TABLE t (date TEXT)` 建出名为 DATE 的列。
 * 所以优先用词法层留下的原样文本。
 */
function nameOfToken(t) {
  return t && t.text !== undefined ? t.text : (t ? t.value : undefined);
}

/**
 * 按 JSONPath 取值（$.a、$.a.b、$.a[0].b、$）。
 *
 * 原先是 JSON_EXTRACT 里的一段内联逻辑。`->` / `->>` 同样接受 JSONPath
 * （MySQL 5.7+ 的写法，也是 doc/sql-reference.md 里给出的示例），
 * 但此前把 '$' 开头的路径当成字面键名去取（v['$.name']），永远取不到 ——
 * 所以抽出来共用，避免两处实现漂移。
 */
/**
 * 校验 MySQL JSONPath 语法：合法形态为 `$`、`.memberName`、`[index]`、`["member name"]`。
 * 残缺括号、尾部空段、未加引号的特殊成员名等非法路径按 MySQL 3143 报错，
 * 不再被静默当成「路径不存在」返回 NULL。
 */
function validateJsonPath(p) {
  let i = 1;
  const n = p.length;
  while (i < n) {
    const c = p[i];
    if (c === '.') {
      i++;
      const start = i;
      while (i < n && p[i] !== '.' && p[i] !== '[') i++;
      if (i === start) throw createError('ER_INVALID_JSON_PATH', p); // 尾部点号 / 空成员
    } else if (c === '[') {
      i++;
      const start = i;
      while (i < n && p[i] !== ']') i++;
      if (i >= n) throw createError('ER_INVALID_JSON_PATH', p); // 括号未闭合
      const inner = p.slice(start, i).trim();
      if (inner === '' || (!/^"[^"]*"$/.test(inner) && !/^\d+$/.test(inner))) {
        throw createError('ER_INVALID_JSON_PATH', p); // 下标只接受数字或带引号成员名
      }
      i++; // 跳过 ']'
    } else {
      throw createError('ER_INVALID_JSON_PATH', p);
    }
  }
}

function jsonPathGet(data, path, notFound) {
  // notFound 哨兵：调用方需要区分「路径不存在」与「该路径的值恰好是 JSON null」时
  // 传入一个私有对象；默认仍返回 null，保持 JSON_EXTRACT 等既有行为不变。
  const miss = arguments.length >= 3 ? notFound : null;
  const p = path == null ? '' : String(path);
  if (p === '$' || p === '') return data;
  // 支持 $.a.b、$[1]、$.a[0]。此前 /^\$\.?([^.\[]+)/ 要求 $ 后必须紧跟
  // 非 '[' 的字符，导致纯数组索引 $[1] 被直接判为找不到。
  const m = p.match(/^\$(?:\.|\[|$)/);
  if (!m) return miss;
  validateJsonPath(p);
  let current = data;
  for (const seg of p.replace(/^\$\.?/, '').split('.')) {
    if (current === null || current === undefined) return miss;
    const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
    if (arrMatch) {
      const key = arrMatch[1];
      const idx = parseInt(arrMatch[2], 10);
      if (key) {
        if (typeof current !== 'object' || current === null) return miss;
        current = current[key];
      }
      if (!Array.isArray(current)) return miss;
      current = current[idx];
    } else {
      if (typeof current !== 'object' || current === null) return miss;
      current = current[seg];
    }
  }
  return current === undefined ? miss : current;
}

/**
 * 解析 JSONPath，返回 { parent, key } 供 JSON_ARRAY_APPEND / JSON_ARRAY_INSERT 就地修改。
 * 支持 $.a.b 与 $.a[1]（末尾带下标时 parent 就是数组、key 是数值下标）。
 */
function jsonPathParent(data, path) {
  const p = String(path == null ? '' : path).replace(/^\$\.?/, '');
  // 根路径 '$'：目标就是文档本身，parent 挂在 data 上、key 置空并打 root 标记，
  // 由调用方按根节点就地替换（此前这里直接 return null，根路径被整段跳过）。
  if (!p) return { parent: data, key: null, root: true };
  const arr = p.match(/^(.*)\[(\d+)\]$/);
  if (arr) {
    const base = arr[1].replace(/\.$/, '');
    const owner = base ? jsonPathGet(data, '$.' + base) : data;
    return (owner && typeof owner === 'object') ? { parent: owner, key: parseInt(arr[2], 10) } : null;
  }
  const segs = p.split('.');
  let key = segs.pop();
  let parent = data;
  for (const s of segs) {
    if (parent == null || typeof parent !== 'object') return null;
    // 中间段为数组下标时按整数下标导航
    parent = Array.isArray(parent) && /^\d+$/.test(s) ? parent[parseInt(s, 10)] : parent[s];
  }
  if (!parent || typeof parent !== 'object') return null;
  // 末段为数组下标时返回整数 key，供 JSON_ARRAY_INSERT 判定 splice 位置
  if (Array.isArray(parent) && /^\d+$/.test(key)) key = parseInt(key, 10);
  return { parent, key };
}

/**
 * 16 进制整数字面量（0x?? / X'??'）的精确解析（Issue #38）。
 *
 * 旧的 parseInt(hexStr, 16) 在 >2^53 时直接丢精度，且与十进制字面量
 * （已被解析成 BigInt）行为不一致；这里统一成同样的规则：
 * 安全范围内 → number；超出 → BigInt（精确值保留给 int64 列）。
 */
function parseHexIntegerLiteral(hexStr) {
  if (hexStr.length === 0) throw new Error('Invalid hexadecimal literal');
  const b = BigInt('0x' + hexStr);
  return b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b;
}

// #341：MySQL 口径下 `--` 只有后跟空白/控制字符（或位于行尾）才构成注释 opener；
// `1--5` 中的 `--5` 不是注释，应按两个减号运算符切分（1 - (-5) = 6）。
function dashDashStartsComment(sql, i) {
  const ch = sql[i + 2];
  if (ch === undefined) return true;
  const code = ch.charCodeAt(0);
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || code < 32;
}

function tokenize(sql, dialect) {
  const tokens = [];
  let i = 0;
  const n = sql.length;

  // 获取位置 i 处的完整 Unicode 字符（处理代理对，如 emoji）
  // 返回 { char, length }，char 是完整字符，length 是 UTF-16 码元数
  function charAt(pos) {
    const c = sql[pos];
    const code = sql.charCodeAt(pos);
    if (code >= 0xD800 && code <= 0xDBFF && pos + 1 < n) {
      const next = sql.charCodeAt(pos + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        return { char: sql.slice(pos, pos + 2), length: 2 };
      }
    }
    return { char: c, length: 1 };
  }

  while (i < n) {
    const { char: c, length: cLen } = charAt(i);

    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }

    if (c === '-' && sql[i + 1] === '-' && dashDashStartsComment(sql, i)) {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    // PG 的 JSON 路径操作符 #> / #>>（必须在 '#' 行注释之前识别）
    if (c === '#' && sql[i + 1] === '>') {
      const op = sql[i + 2] === '>' ? '#>>' : '#>';
      tokens.push(new SQLToken('op', op, i));
      i += op.length;
      continue;
    }
    if (c === '#' || (c === '/' && sql[i + 1] === '*')) {
      if (c === '#') { while (i < n && sql[i] !== '\n') i++; continue; }
      const start = i;
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (sql[i] === '*' && sql[i + 1] === '/') { closed = true; break; }
        i++;
      }
      if (!closed) throw new Error(`Unterminated block comment at position ${start}`);
      i += 2;
      continue;
    }

    // PG 美元引号：$$...$$ / $tag$...$tag$，内部可含任意单/双引号，不做转义折叠。
    if (c === '$') {
      const openM = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (openM) {
        const tag = openM[0];
        const bodyStart = i + tag.length;
        const closeIdx = sql.indexOf(tag, bodyStart);
        if (closeIdx === -1) throw new Error(`Unterminated dollar-quoted string at position ${i}`);
        tokens.push(new SQLToken('string', sql.slice(bodyStart, closeIdx), i));
        i = closeIdx + tag.length;
        continue;
      }
    }

    if (c === "'" || c === '"') {
      const quote = c;
      // audit11 E/02：PG 口径（dialect === 'pg'）下双引号是标识符引用，
      // 与 MySQL 反引号同一切片口径，打成 ident token 并保留大小写；
      // 单引号、以及 MySQL/通用路径下的双引号仍是字符串字面量。
      if (quote === '"' && dialect === 'pg') {
        let j = i + 1;
        let val = '';
        let closed = false;
        while (j < n) {
          if (sql[j] === '"') {
            if (sql[j + 1] === '"') { val += '"'; j += 2; continue; }
            closed = true;
            break;
          }
          val += sql[j];
          j++;
        }
        if (!closed) throw new Error(`Unterminated double-quoted identifier at position ${i}`);
        tokens.push(new SQLToken('ident', val, i));
        i = j + 1;
        continue;
      }
      let j = i + 1;
      // 快路径：先扫到字面量结束，无转义时一次性 slice 出来。
      // 逐字符 str += sql[j] 会为每个字符建一个 ConsString 节点 ——
      // 1MB 字面量就是上百万个节点、几十 MB 垃圾（stress 里就是这么 OOM 的）。
      const litStart = j;
      let hasEsc = false;
      while (j < n) {
        if (sql[j] === "\\" && j + 1 < n) { hasEsc = true; j += 2; continue; }
        if (sql[j] === quote) {
          // SQL 双写引号（'' → '）会被慢路径折叠掉，快路径原样 slice 会错，
          // 所以这种情况也退回慢路径。
          if (sql[j + 1] === quote) { hasEsc = true; j += 2; continue; }
          break;
        }
        j++;
      }
      if (!hasEsc && j < n) {
        tokens.push(new SQLToken('string', sql.slice(litStart, j), i));
        i = j + 1;
        continue;
      }
      let str = '';
      j = litStart;
      while (j < n) {
        if (sql[j] === '\\' && j + 1 < n) {
          const esc = sql[j + 1];
          const map = { n: '\n', t: '\t', r: '\r', '0': '\0', "'": "'", '"': '"', '\\': '\\', b: '\b', Z: '\x1a', a: '\a' };
          // MySQL 语义：\% 与 \_ 保留反斜杠（供 LIKE 匹配字面量通配符）；
          // \uXXXX / \xXX 是 JSON 文本转义前缀，反斜杠必须原样下传给 JSON 层解码，
          // 不能在这里当未知转义丢掉（否则 "\u4e2d" 退化成 "u4e2d"）。
          if (map[esc] !== undefined) str += map[esc];
          else if (esc === '%' || esc === '_' || esc === 'u' || esc === 'x') str += '\\' + esc;
          else str += esc;
          j += 2;
        } else if (sql[j] === quote) {
          // SQL 标准转义：字符串内两个连续引号表示一个字面量引号（'O''Brien' → O'Brien）
          if (sql[j + 1] === quote) { str += quote; j += 2; continue; }
          break;
        } else {
          str += sql[j];
          j++;
        }
      }
      if (j >= n) throw new Error(`Unterminated ${quote === '"' ? 'double' : 'single'}-quoted string at position ${i}`);
      tokens.push(new SQLToken('string', str, i));
      i = j + 1;
      continue;
    }

    // 字符集引入符：`_utf8 'abc'` / `_binary 0x...`。引入符本身不单独成 token，
    // 跳过前缀后把后续字符串/二进制字面量按普通字面量交回词法主循环。
    if (c === '_') {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9]/.test(sql[j])) j++;
      if (j > i + 1) {
        let k = j;
        while (k < n && (sql[k] === ' ' || sql[k] === '\t' || sql[k] === '\n' || sql[k] === '\r')) k++;
        if (sql[k] === "'" || sql[k] === '"') { i = k; continue; }
      }
      // 不是引入符写法：按普通标识符继续走下面的 ident 分支
    }

    // 16 进制字面量：0x1F / 0XFF / X'1F' / x'FF'。
    // MySQL 口径：0x 前缀与 X'' 包裹都是二进制字符串字面量（BinaryValue），
    // 不是十进制整数；需要整数语义时由 CAST / 数值上下文转换。
    if ((c === '0' && (sql[i + 1] === 'x' || sql[i + 1] === 'X')) ||
        ((c === 'X' || c === 'x') && sql[i + 1] === "'")) {
      if (c === '0') {
        // 0x 前缀形式：0x1F, 0XFF
        let j = i + 2;
        while (j < n && /[0-9A-Fa-f]/.test(sql[j])) j++;
        if (j === i + 2) throw new Error(`Invalid hexadecimal literal at position ${i}`);
        const hexStr = sql.slice(i + 2, j);
        tokens.push(new SQLToken('string', new BinaryValue(Buffer.from(hexStr, 'hex')), i));
        i = j;
        continue;
      } else {
        // X'...' 形式：X'1F', x'FF'（MySQL 二进制字符串字面量，不是整数）。
        let j = i + 2;
        let hexStr = '';
        while (j < n && sql[j] !== "'") {
          if (!/[0-9A-Fa-f]/.test(sql[j])) throw new Error(`Invalid hexadecimal literal at position ${j}`);
          hexStr += sql[j];
          j++;
        }
        if (j >= n) throw new Error(`Unterminated hexadecimal literal at position ${i}`);
        // X'' 是合法的空二进制串；字节层面无损，交给 BinaryValue（与 UNHEX 同路）。
        tokens.push(new SQLToken('string', new BinaryValue(Buffer.from(hexStr, 'hex')), i));
        i = j + 1;
        continue;
      }
    }

    // 位串字面量：b'1010' / B'1010'（MySQL 位值字面量，等价 0x0A 二进制串）。
    if ((c === 'b' || c === 'B') && sql[i + 1] === "'") {
      let j = i + 2;
      let bits = '';
      while (j < n && sql[j] !== "'") {
        if (sql[j] !== '0' && sql[j] !== '1') throw new Error(`Invalid bit literal at position ${j}`);
        bits += sql[j];
        j++;
      }
      if (j >= n) throw new Error(`Unterminated bit literal at position ${i}`);
      // 位数按高位补 0 凑满整字节
      const pad = bits.length % 8 === 0 ? bits : '0'.repeat(8 - (bits.length % 8)) + bits;
      const buf = Buffer.alloc(Math.floor(pad.length / 8));
      for (let k = 0; k < pad.length; k += 8) buf[Math.floor(k / 8)] = parseInt(pad.slice(k, k + 8), 2);
      tokens.push(new SQLToken('string', new BinaryValue(buf), i));
      i = j + 1;
      continue;
    }

    // 2 进制字面量：0b1010 / 0B1010（MySQL 8.0）
    if (c === '0' && (sql[i + 1] === 'b' || sql[i + 1] === 'B')) {
      let j = i + 2;
      while (j < n && (sql[j] === '0' || sql[j] === '1')) j++;
      if (j === i + 2) throw new Error(`Invalid binary literal at position ${i}`);
      const bits = sql.slice(i + 2, j);
      const b = BigInt('0b' + bits);
      tokens.push(new SQLToken('number', b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b, i));
      i = j;
      continue;
    }

    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] || ''))) {
      let j = i;
      let isFloat = false;
      let dotCount = 0;
      while (j < n && /[0-9.]/.test(sql[j])) {
        if (sql[j] === '.') { isFloat = true; dotCount++; }
        j++;
      }
      // P2-2: SELECT 1.2.3 静默返回 1.2——多个点的数字字面量应报错
      if (dotCount > 1) throw new Error(`Invalid number literal: ${sql.slice(i, j)}`);
      if (sql[j] === 'e' || sql[j] === 'E') {
        j++;
        if (sql[j] === '+' || sql[j] === '-') j++;
        while (j < n && /[0-9]/.test(sql[j])) j++;
        isFloat = true;
      }
      const raw = sql.slice(i, j);
      // parseInt 会错误处理某些前导零（'07' 在非严格模式被当八进制），
      // 大数 parseInt 也丢失精度。统一用 Number()（bigint 用 BigInt()）。
      let numVal;
      if (raw.includes('.') || raw.includes('e') || raw.includes('E')) {
        // #214：高精度十进制字面量保留原始文本，避免先过 double 丢精度
        const digits = raw.replace(/^[+-]/, '').replace('.', '').replace(/^0+/, '');
        numVal = (raw.includes('.') && digits.length > 15) ? new DecimalLiteral(raw) : parseFloat(raw);
      } else {
        const n = BigInt(raw);
        numVal = n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
      }
      tokens.push(new SQLToken('number', numVal, i));
      i = j;
      continue;
    }

    // Unicode 标识符：标准 SQL 允许非 ASCII 字母做列名/表名（中文、emoji 等）
    // \p{L} = Unicode 字母，\p{So} = Unicode 其他符号（含 emoji），\p{M} = 组合标记
    // 注意：不包含 \p{Sm}（数学符号如 + = < >）和 \p{P}（标点如 ( ) , ;）
    if (/[\p{L}\p{So}\p{Sc}\p{M}_$]/u.test(c)) {
      let j = i + cLen;
      while (j < n) {
        const { char: jc, length: jLen } = charAt(j);
        if (!/[\p{L}\p{N}\p{So}\p{Sc}\p{M}_$]/u.test(jc)) break;
        j += jLen;
      }
      const word = sql.slice(i, j);
      const upper = word.toUpperCase();
      const tok = new SQLToken(KEYWORDS.has(upper) ? 'keyword' : 'ident', word, i);
      // 原样拼写要留下来：关键字被当作列名/表名时（date、count、first…）
      // 得还原成用户写的大小写，否则列名会变成 DATE 而用户写的是 date。
      tok.text = word;
      if (KEYWORDS.has(upper)) {
        tok.value = upper;
        tok.isKeyword = true;
      }
      tokens.push(tok);
      i = j;
      continue;
    }

    if (c === '`') {
      // #346：反引号内的 `` 是转义的单反引号（MySQL 语义），不能当成标识符结束。
      let j = i + 1;
      let val = '';
      let closed = false;
      while (j < n) {
        if (sql[j] === '`') {
          if (sql[j + 1] === '`') { val += '`'; j += 2; continue; }
          closed = true;
          break;
        }
        val += sql[j];
        j++;
      }
      if (!closed) throw new Error(`Unterminated backtick-quoted identifier at position ${i}`);
      tokens.push(new SQLToken('ident', val, i));
      i = j + 1;
      continue;
    }

    // PG 的 JSON 包含操作符 @>
    if (c === '@' && sql[i + 1] === '>') {
      tokens.push(new SQLToken('op', '@>', i));
      i += 2;
      continue;
    }

    if (c === '@') {
      let j = i;
      while (j < n && sql[j] === '@') j++;
      let k = j;
      while (k < n && /[A-Za-z0-9_$]/.test(sql[k])) k++;
      if (k > j) {
        let name = sql.slice(j, k);
        let scope = null;
        // MySQL: @@session.x / @@global.x / @@persist.x / @@persist_only.x
        if (sql[k] === '.') {
          const scopeWord = name.toLowerCase();
          if (['session', 'global', 'persist', 'persist_only'].includes(scopeWord)) {
            k++; // 跳过 '.'
            const start = k;
            while (k < n && /[A-Za-z0-9_$]/.test(sql[k])) k++;
            name = sql.slice(start, k);
            scope = scopeWord;
          }
        }
        const tok = new SQLToken('sysvar', name, i);
        tok.scope = scope;
        tokens.push(tok);
        i = k;
        continue;
      }
      i = j;
      continue;
    }

    // 参数占位符：? （顺序）、?N （编号）、?? （标识符占位）
    // 注意：?| / ?& 是 PG 的 JSON 键存在操作符，必须优先识别
    if (c === '?' && (sql[i + 1] === '|' || sql[i + 1] === '&')) {
      tokens.push(new SQLToken('op', '?' + sql[i + 1], i));
      i += 2;
      continue;
    }
    if (c === '?') {
      if (sql[i + 1] === '?') { tokens.push(new SQLToken('param', '??', i)); i += 2; continue; }
      let j = i + 1;
      let num = '';
      while (j < n && sql[j] >= '0' && sql[j] <= '9') { num += sql[j]; j++; }
      tokens.push(new SQLToken('param', num ? Number(num) : null, i));
      i = j;
      continue;
    }

    const three = sql.slice(i, i + 3);
    if (sql.slice(i, i + 2) === '<@') {
      tokens.push(new SQLToken('op', '<@', i));
      i += 2;
      continue;
    }
    if (three === '->>' || three === '<=>' || three === '!~*') {
      tokens.push(new SQLToken('op', three, i));
      i += 3;
      continue;
    }

    const two = sql.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '!=' || two === '<>' || two === '==' ||
        two === '<<' || two === '>>' || two === '->' || two === '::' ||
        two === '&&' || two === '||' || two === '~*' || two === '!~') {
      tokens.push(new SQLToken('op', two, i));
      i += 2;
      continue;
    }

    // 注意：% & | ^ ~ 这些运算符必须在词法层产出 token。
    // 之前 parseTerm() 里写了 '%' 分支但字符集里没有 '%'，
    // 导致 SELECT 10 % 3 直接报 "Unexpected character '%'"，那段是死代码。
    if ('=<>+-*/(),.;%&|^~![]'.includes(c)) {
      tokens.push(new SQLToken('op', c, i));
      i++;
      continue;
    }

    throw new Error(`Unexpected character '${c}' at position ${i}`);
  }

  tokens.push(new SQLToken('eof', null, n));
  return tokens;
}

// 聚合函数集合：这些必须走 aggregate 节点，否则会被当成逐行标量函数（返回 null 且不折叠行）
const AGG_FUNCS = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'COUNT',
  'GROUP_CONCAT', 'STDDEV', 'STD', 'STDDEV_POP', 'STDDEV_SAMP',
  'VARIANCE', 'VAR_POP', 'VAR_SAMP', 'FIRST', 'LAST',
  'BIT_AND', 'BIT_OR', 'BIT_XOR', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG',
  // audit20 S2-12/S2-07：中位数与层级标记聚合
  'MEDIAN', 'PERCENTILE_CONT', 'PERCENTILE_DISC', 'GROUPING']);

// 方差/标准差族（Issue #114）：MySQL 里无后缀的 VARIANCE / STDDEV / STD
// 都是**总体**口径（= VAR_POP / STDDEV_POP），不是样本。
const VARIANCE_FUNCS = new Set(['STDDEV', 'STD', 'STDDEV_POP', 'STDDEV_SAMP',
  'VARIANCE', 'VAR_POP', 'VAR_SAMP']);

// 这些词会跟在表名/子查询之后，不能被误当成表别名。
// 新增任何"跟在 FROM 之后"的子句时，都要往这里加词。
const NOT_ALIAS_WORDS = ['JOIN', 'LEFT', 'RIGHT', 'FULL', 'WHERE', 'GROUP', 'ORDER', 'LIMIT',
  'ON', 'HAVING', 'UNION', 'INNER', 'CROSS', 'OUTER', 'INTERSECT', 'EXCEPT',
  'FETCH', 'RETURNING', 'WINDOW', 'OFFSET', 'FOR', 'NATURAL',
  'LOCK', 'UPDATE', 'SHARE', 'MODE', 'STRAIGHT_JOIN',
  'FORCE', 'USE', 'IGNORE', 'INDEX', 'KEY'];

// audit12 D/04：EOF 令牌 value 为 null，错误消息不能把它渲染成字面 'null'；
// 行尾/输入结束时使用 end of statement 措辞。
function tokenErrorLabel(t) {
  if (!t || t.type === 'eof') return 'end of statement';
  return `'${t.value}'`;
}

class Parser {
  constructor(tokens, dialect) {
    this.tokens = tokens;
    this.dialect = dialect || 'mysql';
    this.pos = 0;
    this.paramCount = 0;   // 顺序占位符 ? 的序号（从 0 开始）
    this.subquerySeq = 0;  // FROM 子查询无别名时自动生成 __subN
    this.depth = 0;        // 子查询递归深度
    this.barePredicateDepth = 0; // >0 时允许裸布尔谓词（WHERE 1 / WHERE col / WHERE NULL）
  }

  peek(offset = 0) { return this.tokens[this.pos + offset]; }

  next() { return this.tokens[this.pos++]; }

  expect(type, value) {
    const t = this.next();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new Error(`Expected ${value || type} but got ${tokenErrorLabel(t)} at position ${t.pos}`);
    }
    return t;
  }

  expectKeyword(kw) {
    const t = this.next();
    if (t.type !== 'keyword' || t.value !== kw) {
      throw new Error(`Expected ${kw} but got ${tokenErrorLabel(t)} at position ${t.pos}`);
    }
    return t;
  }

  isKeyword(kw, offset = 0) {
    const t = this.peek(offset);
    return t.type === 'keyword' && t.value === kw;
  }

  // 匹配大小写不敏感的词（无论被 tokenize 成 ident 还是 keyword）
  isWord(kw, offset = 0) {
    const t = this.peek(offset);
    return t.value !== undefined && String(t.value).toUpperCase() === kw;
  }

  parseStatement() {
    const t = this.peek();
    if (t.type === 'eof') return null;
    // 括号化的查询表达式（#60）：(SELECT ...) UNION (SELECT ...)。
    // 解析完括号内的 SELECT 后，括号外仍可能有集合运算符/ORDER BY/LIMIT。
    if (t.type === 'op' && t.value === '(' && this.isKeyword('SELECT', 1)) {
      this.next();
      const stmt = this.parseSelect();
      this.expect('op', ')');
      // 括号内 SELECT 自身的 ORDER BY/LIMIT/OFFSET 属于该操作数，
      // 不能作为整个组合查询的尾部子句（否则会作用到 union 后的结果）。
      if (this.isKeyword('UNION') || this.isKeyword('INTERSECT') || this.isKeyword('EXCEPT')) {
        stmt._operandTail = { orderBy: stmt.orderBy, limit: stmt.limit, offset: stmt.offset };
        stmt.orderBy = null;
        stmt.limit = null;
        stmt.offset = 0;
      }
      this.parseSetOps(stmt);
      this.optionalTailSemicolon();
      return stmt;
    }
    if (t.type !== 'keyword') {
      // 少数语句起始词刻意不进关键字表（它们同时是常见标识符），按上下文识别
      const w = String(t.value).toUpperCase();
      if (w === 'EXPLAIN') {
        this.next();
        let analyze = false;
        if (this.isWord('ANALYZE')) { this.next(); analyze = true; }
        const stmt = this.parseStatement();
        if (!stmt) throw new Error('EXPLAIN requires a following statement');
        return { type: 'explain', statement: stmt, analyze };
      }
      if (w === 'KILL') {
        this.next();
        let mode = 'CONNECTION';
        if (this.isWord('QUERY')) { this.next(); mode = 'QUERY'; }
        else if (this.isWord('CONNECTION')) { this.next(); mode = 'CONNECTION'; }
        const idTok = this.next();
        if (idTok.type !== 'number') throw new Error('Expected thread id after KILL');
        this.optionalTailSemicolon();
        return { type: 'kill', threadId: idTok.value, mode };
      }
      if (w === 'SAVEPOINT') {
        this.next();
        const nm = this.next();
        if (nm.type !== 'ident') throw new Error(`Expected savepoint name, got '${nm.value}'`);
        this.optionalTailSemicolon();
        return { type: 'savepoint', name: nm.value };
      }
      if (w === 'RELEASE') {
        this.next();
        if (this.isWord('SAVEPOINT')) this.next();
        const nm = this.next();
        if (nm.type !== 'ident') throw new Error(`Expected savepoint name, got '${nm.value}'`);
        this.optionalTailSemicolon();
        return { type: 'releaseSavepoint', name: nm.value };
      }
      // A22-S15-15：FLUSH PRIVILEGES/TABLES/STATUS/LOGS 等维护命令进入分派，
      // 不再在词法兜底被拒为 "Expected SQL statement, got 'FLUSH'"。
      if (w === 'FLUSH') {
        this.next();
        const options = [];
        while (this.peek().type !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ';')) {
          options.push(String(this.next().value).toUpperCase());
        }
        this.optionalTailSemicolon();
        return { type: 'flush', options };
      }
      // A22-S15-16：ANALYZE/OPTIMIZE/REPAIR/CHECK/CHECKSUM TABLE 进入分派，
      // 解析出表名与附加选项，交执行层返回 Op/Msg 结果集。
      if (w === 'ANALYZE' || w === 'OPTIMIZE' || w === 'REPAIR' || w === 'CHECK' || w === 'CHECKSUM') {
        this.next();
        if (this.isKeyword('TABLE')) this.next();
        const table = this.parseTableName();
        const extra = [];
        while (this.peek().type !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ';')) {
          extra.push(String(this.next().value).toUpperCase());
        }
        this.optionalTailSemicolon();
        const typeMap = {
          ANALYZE: 'analyzeTable',
          OPTIMIZE: 'optimizeTable',
          REPAIR: 'repairTable',
          CHECK: 'checkTable',
          CHECKSUM: 'checksumTable',
        };
        return { type: typeMap[w], table, options: extra };
      }
      if (w === 'GRANT' || w === 'REVOKE') throw dclUnsupportedError(w);
      {
        // #377：把 token 位置带进错误对象，PG 服务端可据此回 ErrorResponse 的 P 字段
        const err = new Error(`Expected SQL statement, got ${tokenErrorLabel(t)}`);
        err.position = (typeof t.pos === 'number' ? t.pos : 0) + 1;
        throw err;
      }
    }

    switch (t.value) {
      case 'GRANT':
      case 'REVOKE':
        throw dclUnsupportedError(t.value);
      case 'CREATE':
        if (this.isWord('USER', 1)) throw dclUnsupportedError('CREATE USER');
        if (this.isKeyword('TABLE', 1)) return this.parseCreateTable();
        if (this.isKeyword('DATABASE', 1)) return this.parseCreateDatabase();
        if (this.isWord('VIEW', 1) || this.isWord('OR', 1)) return this.parseCreateView();
        if (this.isKeyword('INDEX', 1) || this.isKeyword('UNIQUE', 1)) return this.parseCreateIndex();
        throw new Error('Unsupported CREATE statement');
      case 'DROP':
        if (this.isKeyword('TABLE', 1)) return this.parseDropTable();
        if (this.isKeyword('DATABASE', 1)) return this.parseDropDatabase();
        if (this.isWord('VIEW', 1)) return this.parseDropView();
        if (this.isKeyword('INDEX', 1)) return this.parseDropIndex();
        throw new Error('Unsupported DROP statement');
      case 'INSERT': return this.parseInsert();
      case 'REPLACE': return this.parseReplace();
      case 'ALTER': return this.parseAlter();
      case 'RENAME': return this.parseRenameTable();
      case 'TRUNCATE': this.expectKeyword('TRUNCATE'); if (this.isKeyword('TABLE')) this.next(); return { type: 'truncate', name: this.parseTableName() };
      case 'SELECT': return this.parseSelect();
      case 'TABLE': return this.parseTableStatement();
      case 'VALUES': return this.parseValuesStatement();
      case 'WITH': return this.parseWith();
      case 'UPDATE': return this.parseUpdate();
      case 'DELETE': return this.parseDelete();
      case 'BEGIN': this.expectKeyword('BEGIN'); return { type: 'begin', ...this.optionalTransaction() };
      case 'START': this.expectKeyword('START'); if (this.isKeyword('TRANSACTION')) this.next(); return { type: 'begin', ...this.optionalTransaction() };
      case 'COMMIT': this.expectKeyword('COMMIT'); this.optionalTransaction(); return { type: 'commit' };
      case 'ROLLBACK': {
        this.expectKeyword('ROLLBACK');
        // ROLLBACK TO [SAVEPOINT] name —— 回滚到保存点而非回滚整个事务
        if (this.isKeyword('TO')) {
          this.next();
          if (this.isWord('SAVEPOINT')) this.next();
          const nm = this.next();
          if (nm.type !== 'ident') throw new Error(`Expected savepoint name, got '${nm.value}'`);
          this.optionalTailSemicolon();
          return { type: 'rollbackTo', name: nm.value };
        }
        this.optionalTransaction();
        return { type: 'rollback' };
      }
      case 'SHOW': return this.parseShow();
      case 'SET': return this.parseSet();
      case 'DESCRIBE': case 'DESC': return this.parseDescribe();
      case 'USE': return this.parseUse();
      case 'PRAGMA': return this.parsePragma();
      default: throw new Error(`Unsupported statement: ${t.value}`);
    }
  }

  optionalTransaction() {
    const out = { accessMode: null, isolationLevel: null };
    if (this.isKeyword('TRANSACTION')) this.next();
    if (this.isKeyword('WORK')) this.next();
    // audit11 A/08 / audit13 F/02：接受可选的 `ISOLATION LEVEL <级别>` 与
    // `READ ONLY | READ WRITE` 事务特性子句；解析出的级别/访问模式随 begin
    // 语句带到执行层，不再被吞掉静默回落。
    if (this.isWord('ISOLATION')) {
      this.next();
      if (this.isWord('LEVEL')) this.next();
      // 级别名可能是 1–2 个词（READ COMMITTED / REPEATABLE READ），持续吞到
      // READ ONLY / READ WRITE 之前，避免残留令牌抛 Unexpected token。
      const levelWords = [];
      while (this.peek().type !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ';')) {
        if (this.isWord('READ') && (this.isWord('ONLY', 1) || this.isWord('WRITE', 1))) break;
        levelWords.push(String(this.next().value).toUpperCase());
      }
      out.isolationLevel = normalizeIsolationLevel(levelWords.join(' '));
    }
    if (this.isWord('READ')) {
      this.next();
      if (this.isWord('ONLY')) { this.next(); out.accessMode = 'READ ONLY'; }
      else if (this.isWord('WRITE')) { this.next(); out.accessMode = 'READ WRITE'; }
    }
    return out;
  }

  /**
   * CREATE [OR REPLACE] VIEW name [(cols)] AS SELECT ...
   * 视图在语法层解析成 { type:'createView', name, columns, select }；
   * 执行层由引擎侧决定如何注册（不存在视图存储时退化为"可用即查询"）。
   */
  parseCreateView() {
    this.expectKeyword('CREATE');
    let orReplace = false;
    if (this.isWord('OR')) {
      this.next();
      if (!this.isWord('REPLACE')) throw new Error(`Expected REPLACE after OR, got '${this.peek().value}'`);
      this.next();
      orReplace = true;
    }
    if (!this.isWord('VIEW')) throw new Error(`Expected VIEW, got '${this.peek().value}'`);
    this.next();
    const name = this.parseTableName();
    let columns = null;
    if (this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      columns = [];
      for (;;) {
        columns.push(this.parseColumnRef());
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
      this.expect('op', ')');
    }
    if (!this.isKeyword('AS')) throw new Error(`Expected AS in CREATE VIEW, got '${this.peek().value}'`);
    this.next();
    const selStart = this.pos;
    const select = this.parseSelect();
    // audit21 S1-10：保留 SELECT 原始 SQL 文本，供 information_schema.views.VIEW_DEFINITION 回显。
    select.source = tokensToSql(this.tokens.slice(selStart, this.pos));
    // WITH [CASCADED|LOCAL] CHECK OPTION：MySQL/标准 SQL 可更新视图尾部子句。
    // 当前仅解析并接受，记录到 checkOption 字段，不做写入强制校验（引擎级约束留待后续）。
    let checkOption = null;
    if (this.isWord('WITH')) {
      this.next();
      if (this.isWord('CASCADED')) { this.next(); checkOption = 'CASCADED'; }
      else if (this.isWord('LOCAL')) { this.next(); checkOption = 'LOCAL'; }
      else checkOption = 'CASCADED';
      if (!this.isWord('CHECK')) throw new Error(`Expected CHECK OPTION after WITH, got '${this.peek().value}'`);
      this.next();
      if (!this.isWord('OPTION')) throw new Error(`Expected OPTION, got '${this.peek().value}'`);
      this.next();
    }
    this.optionalTailSemicolon();
    return { type: 'createView', name, columns, select, orReplace, checkOption };
  }

  /**
   * CREATE [UNIQUE] INDEX name ON table (col [, col]...)
   * 归一成 { type:'createIndex', name, table, columns, unique }
   */
  parseCreateIndex() {
    this.expectKeyword('CREATE');
    let unique = false;
    if (this.isKeyword('UNIQUE')) { this.next(); unique = true; }
    if (!this.isKeyword('INDEX')) throw new Error(`Expected INDEX, got '${this.peek().value}'`);
    this.next();
    // CREATE INDEX IF NOT EXISTS name ON ...：与 DROP INDEX IF EXISTS 同一守卫口径。
    let ifNotExists = false;
    if (this.isKeyword('IF')) {
      this.expectKeyword('IF'); this.expectKeyword('NOT'); this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const name = this.parseTableName();
    // USING BTREE|RTREE|HASH 索引方法子句：解析归位，当前结构不区分索引方法。
    if (this.isKeyword('USING')) { this.next(); this.next(); }
    if (!this.isKeyword('ON')) throw new Error(`Expected ON in CREATE INDEX, got '${this.peek().value}'`);
    this.next();
    const table = this.parseTableName();
    this.expect('op', '(');
    const columns = [];
    const prefixes = {};
    for (;;) {
      const ref = this._parseIndexColumnRef();
      columns.push(ref.name);
      if (ref.prefix != null) prefixes[ref.name] = ref.prefix;
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.expect('op', ')');
    this._assertNoRepeatedKeyColumns(columns);
    this.optionalTailSemicolon();
    return { type: 'createIndex', name, table, columns, prefixes, unique, ifNotExists };
  }

  /** 索引列引用：`col` 或 `col(n)` 前缀长度（前缀长度随索引元信息留存到 SUB_PART）。 */
  _parseIndexColumnRef() {
    const col = this.parseColumnRef();
    let prefix = null;
    if (this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      const nTok = this.next();
      if (nTok.type !== 'number') throw new Error(`Expected prefix length, got '${nTok.value}'`);
      prefix = nTok.value;
      this.expect('op', ')');
    }
    return { name: col, prefix };
  }

  /** DROP INDEX name ON table */
  parseDropIndex() {
    this.expectKeyword('DROP');
    this.expectKeyword('INDEX');
    let ifExists = false;
    if (this.isKeyword('IF')) { this.expectKeyword('IF'); this.expectKeyword('EXISTS'); ifExists = true; }
    const name = this.parseTableName();
    let table = null;
    if (this.isKeyword('ON')) { this.next(); table = this.parseTableName(); }
    this.optionalTailSemicolon();
    return { type: 'dropIndex', name, table, ifExists };
  }

  parseDropView() {
    this.expectKeyword('DROP');
    if (!this.isWord('VIEW')) throw new Error(`Expected VIEW, got '${this.peek().value}'`);
    this.next();
    let ifExists = false;
    if (this.isKeyword('IF')) {
      this.expectKeyword('IF'); this.expectKeyword('EXISTS'); ifExists = true;
    }
    const name = this.parseTableName();
    this.optionalTailSemicolon();
    return { type: 'dropView', name, ifExists };
  }

  parseTableName() {
    const t = this.next();
    if (!isUsableNameToken(t)) {
      // audit14 F04：语法错误归 ER_PARSE_ERROR 1064，并把 token 位置带进错误对象（对齐 MySQL 8 1064 / PG P 字段口径）
      const err = createError('ER_PARSE_ERROR', `Expected table name, got '${t.value}'`);
      err.position = (typeof t.pos === 'number' ? t.pos : 0) + 1;
      throw err;
    }
    if (this.peek().type === 'op' && this.peek().value === '.') {
      this.next();
      const t2 = this.next();
      if (!isUsableNameToken(t2) && !(t2.type === 'keyword' && this._isSchemaView(t2.value))) {
        const err = createError('ER_PARSE_ERROR', `Expected table name after '.', got '${t2.value}'`);
        err.position = (typeof t2.pos === 'number' ? t2.pos : 0) + 1;
        throw err;
      }
      return nameOfToken(t) + '.' + nameOfToken(t2);
    }
    return nameOfToken(t);
  }

  _isSchemaView(v) {
    return ['TABLES', 'COLUMNS', 'SCHEMATA', 'STATISTICS', 'KEY_COLUMN_USAGE', 'REFERENTIAL_CONSTRAINTS', 'TABLE_CONSTRAINTS', 'VIEWS'].includes(String(v).toUpperCase());
  }

  parseCreateTable() {
    this.expectKeyword('CREATE');
    this.expectKeyword('TABLE');
    let ifNotExists = false;
    if (this.isKeyword('IF')) {
      this.expectKeyword('IF'); this.expectKeyword('NOT'); this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const name = this.parseTableName();
    // CTAS：CREATE TABLE t AS SELECT ... / CREATE TABLE t AS (SELECT ...)
    // 与 MySQL/SQLite 兼容：按查询结果建表并复制行。
    if (this.isKeyword('AS')) {
      this.next();
      let wrapped = false;
      if (this.peek().type === 'op' && this.peek().value === '(') { this.next(); wrapped = true; }
      const select = this.parseSelect();
      if (wrapped) this.expect('op', ')');
      this.optionalTailSemicolon();
      return { type: 'createTable', name, schema: {}, select, ifNotExists };
    }
    this.expect('op', '(');

    const schema = {};
    // 表级 FOREIGN KEY 可能写在列定义之前，先收集、待所有列解析完再绑定
    const pendingFKs = [];
    // 表级 CHECK 条件（Issue #70）：先收集 AST，等所有列解析完再挂到引用列上
    const pendingChecks = [];
    // 表级命名 KEY/INDEX/UNIQUE KEY：建表后登记进 _indexRegistry（SHOW/DROP INDEX 需要）
    const namedIndexes = [];
    // 表级 PRIMARY KEY / UNIQUE 声明的列清单：待列全部解析完再校验列存在性（S1-11）
    const declaredPkCols = [];
    const declaredUniqueCols = [];
    let hasPk = false;
    // audit21 S1-06：统计 PRIMARY KEY 声明次数（复合主键的多列只算一次声明）。
    let pkDeclCount = 0;
    while (true) {
      const t = this.peek();
      if (t.type === 'keyword' && (t.value === 'PRIMARY' || t.value === 'UNIQUE')) {
        if (t.value === 'PRIMARY') {
          this.expectKeyword('PRIMARY'); this.expectKeyword('KEY');
          if (pkDeclCount > 0) throw createError('ER_MULTIPLE_PRI_KEY');
          this.expect('op', '(');
          const pkCols = [this.parseTableName()];
          while (this.peek().type === 'op' && this.peek().value === ',') {
            this.next();
            pkCols.push(this.parseTableName());
          }
          this.expect('op', ')');
          declaredPkCols.push(...pkCols);
          for (const pkCol of pkCols) {
            if (schema[pkCol]) schema[pkCol].primaryKey = true;
          }
          hasPk = true;
          pkDeclCount++;
        } else {
          this.expectKeyword('UNIQUE');
          // UNIQUE [KEY|INDEX] [name] (cols...)
          if (this.isKeyword('KEY') || this.isKeyword('INDEX')) this.next();
          let uIdxName = null;
          if (this.peek().type === 'ident') uIdxName = this.next().value;
          this.expect('op', '(');
          const uCols = [this.parseTableName()];
          while (this.peek().type === 'op' && this.peek().value === ',') {
            this.next();
            uCols.push(this.parseTableName());
          }
          this.expect('op', ')');
          this._assertNoRepeatedKeyColumns(uCols);
          declaredUniqueCols.push(...uCols);
          const prevUnique = uCols.length === 1 && schema[uCols[0]] ? !!schema[uCols[0]].unique : false;
          // #205：多列表级 UNIQUE 是复合唯一组，不能降级为单列 unique
          if (uCols.length === 1) {
            if (schema[uCols[0]]) schema[uCols[0]].unique = true;
          } else {
            (schema.__uniqueGroups__ = schema.__uniqueGroups__ || []).push(uCols);
          }
          if (uIdxName) {
            namedIndexes.push({
              name: uIdxName,
              columns: uCols.slice(),
              unique: true,
              addedColumnUnique: uCols.length === 1 && !prevUnique
            });
          }
        }
      } else if (t.type === 'keyword' && t.value === 'CONSTRAINT') {
        this.expectKeyword('CONSTRAINT');
        let constraintName = null;
        if (this.peek().type === 'ident') constraintName = this.next().value;   // 约束名
        this._parseTableConstraint(schema, pendingFKs, pendingChecks, constraintName, namedIndexes, declaredPkCols, declaredUniqueCols);
      } else if (this.isWord('FOREIGN') || this.isWord('CHECK') ||
                 t.type === 'keyword' && (t.value === 'KEY' || t.value === 'INDEX')) {
        // 表级约束：FOREIGN KEY ... REFERENCES ... / CHECK (...) / KEY name (cols)
        // KEY/INDEX 是保留字：裸写作列名（如 CREATE TABLE t (key TEXT)）必须报错，
        // 由 _parseTableConstraint 消费 KEY 后遇到类型 token 触发
        // "Expected ',' or ')'",见 identifier-keywords 测试。
        this._parseTableConstraint(schema, pendingFKs, pendingChecks, null, namedIndexes, declaredPkCols, declaredUniqueCols);
      } else if (t.type === 'eof' || (t.type === 'op' && t.value === ')')) {
        break;
      } else {
        const col = this.parseTableName();
        // 重复列名必须报错：对象键覆盖会静默丢列（schema[col] = def 直接覆盖），
        // 用户 CREATE TABLE d(a INT, a INT) 会悄悄变成单列 a。
        if (schema[col] !== undefined) {
          throw new Error(`Duplicate column name '${col}' in table '${name}'`);
        }
        const def = this.parseColumnDef();
        schema[col] = def;
        // audit21 S1-06：列级 PRIMARY KEY 与既有主键声明重复 → 1068。
        if (def.primaryKey) {
          if (pkDeclCount > 0) throw createError('ER_MULTIPLE_PRI_KEY');
          pkDeclCount++;
          hasPk = true;
        }
      }

      const sep = this.peek();
      if (sep.type === 'op' && sep.value === ',') { this.next(); continue; }
      if (sep.type === 'op' && sep.value === ')') break;
      throw new Error(`Expected ',' or ')' in CREATE TABLE, got '${sep.value}'`);
    }
    this.expect('op', ')');

    // 跳过表选项: ENGINE=InnoDB, DEFAULT CHARSET=..., AUTO_INCREMENT=1, COLLATE=...（直到 ; 或语句结束）
    while (!(this.peek().type === 'eof' || (this.peek().type === 'op' && this.peek().value === ';'))) {
      this.next();
    }
    this.optionalTailSemicolon();

    if (!hasPk && schema.id === undefined) {
      // __implicit: 内部行定位主键，对外不可见（U3-02）。
      schema.id = { type: 'integer', primaryKey: true, autoIncrement: true, __implicit: true };
    }
    // 表级 PRIMARY KEY / UNIQUE 引用的列必须真实存在：找不到即静默丢弃约束，
    // 重复行随后放行（S1-11）。DDL 阶段报 1054 Unknown column。
    for (const pkCol of declaredPkCols) {
      if (!schema[pkCol]) throw createError('ER_BAD_FIELD_ERROR', pkCol, `table '${name}'`);
    }
    for (const uCol of declaredUniqueCols) {
      if (!schema[uCol]) throw createError('ER_BAD_FIELD_ERROR', uCol, `table '${name}'`);
    }
    // 表级外键落到对应列的 def.foreignKeys 数组上，由 lib/table.js 统一注册/校验。
    // 同一子列允许挂多个外键（分别引用不同父表）；def.foreignKey 保留首条做向后兼容。
    for (const { column, fk } of pendingFKs) {
      if (!schema[column]) {
        throw new Error(`Unknown column '${column}' in foreign key definition of table '${name}'`);
      }
      const d = schema[column];
      if (!Array.isArray(d.foreignKeys)) d.foreignKeys = [];
      d.foreignKeys.push(fk);
      if (!d.foreignKey) d.foreignKey = fk;
    }
    // 表级 CHECK（Issue #70）：挂到条件引用的第一个列上（找不到就用第一列）。
    // 判定函数拿到的是整行数据，因此与挂在哪个列无关；放在 def.checks 数组里
    // 是为了不与列自身的 CHECK 互相覆盖，同时供 lib/table.js 全局校验。
    for (const cond of pendingChecks) {
      const refs = collectCheckColumns(cond.ast);
      let target = refs.find(c => schema[c] !== undefined);
      if (!target) target = Object.keys(schema).find(k => k !== '_softDelete');
      if (!target) continue;
      const d = schema[target];
      if (!Array.isArray(d.checks)) d.checks = [];
      d.checks.push({ sql: cond.sql, fn: makeCheckFn(cond.ast), ast: cond.ast, name: cond.name || null });
    }
    // CHECK 表达式引用的列必须存在于本表：引用未知列的约束在 DDL 阶段拒绝
    // （MySQL 1054 口径），否则缺失列取 NULL 后三值逻辑会让约束静默空转。
    this._validateCheckColumns(name, schema);
    // audit21 S1-09：NOT NULL 列显式 DEFAULT NULL 是矛盾定义，按 MySQL 1067 拒绝。
    for (const [col, def] of Object.entries(schema)) {
      if (def && def.required && def.default === null) {
        throw createError('ER_INVALID_DEFAULT', col);
      }
    }
    return { type: 'createTable', name, schema, ifNotExists, indexes: namedIndexes };
  }

  parseColumnDef() {
    const def = {};
    const typeTok = this.next();
    const typeRaw = String(typeTok.value);
    // 这些类型不在 KEYWORDS 里（避免影响同名标识符），按上下文识别
    const IDENT_TYPES = /^(BIG)?SERIAL$|^JSONB$|^TIMESTAMPTZ$|^BYTEA$|^UUID$|^VECTOR$/i;
    const isIdentType = IDENT_TYPES.test(typeRaw);
    const type = typeRaw.toLowerCase();
    // audit13 A-02：补收 MySQL 常见列类型。时间族→time，文本族→string，二进制族→blob，
    // MEDIUMINT/YEAR/BIT→integer，ENUM→string；数据层（lib/table.js）已具备对应归一/比较口径。
    const typeMap = {
      integer: 'integer', int: 'integer', bigint: 'integer', tinyint: 'integer', smallint: 'integer', mediumint: 'integer',
      // PG 整型别名
      int2: 'integer', int4: 'integer', int8: 'integer',
      string: 'string', text: 'string', varchar: 'string', char: 'string',
      tinytext: 'string', mediumtext: 'string', longtext: 'string',
      float: 'number', double: 'number', real: 'number', numeric: 'number', decimal: 'number',
      // PG 浮点别名
      float4: 'number', float8: 'number',
      boolean: 'boolean', bool: 'boolean',
      date: 'date', datetime: 'datetime', timestamp: 'timestamp', timestamptz: 'timestamp', time: 'time',
      any: 'any', object: 'object', json: 'object', jsonb: 'object', array: 'array',
      bytea: 'string', uuid: 'string',
      // PG 复合/专有类型：兜底落文本列，保留 rawType 供线协议通告 OID。
      inet: 'string', cidr: 'string', money: 'string', varbit: 'string', bit: 'string',
      xml: 'string', point: 'string', interval: 'string',
      blob: 'blob', tinyblob: 'blob', mediumblob: 'blob', longblob: 'blob',
      varbinary: 'blob', binary: 'blob',
      year: 'integer', bit: 'integer', enum: 'string',
      // PG 自增序列类型：等价于整型 + 自增 + NOT NULL
      serial: 'integer', bigserial: 'integer',
      // v6.12.0 built-in vector search: VECTOR(n)
      vector: 'vector'
    };
    // DOUBLE PRECISION：复合类型名，消费尾随 PRECISION 关键字。
    if (type === 'double' && this.isWord('PRECISION')) this.next();
    if (typeTok.type !== 'keyword' && !isIdentType && !Object.prototype.hasOwnProperty.call(typeMap, type)) {
      throw new Error(`Expected column type, got '${typeTok.value}'`);
    }
    const mapped = typeMap[type];
    if (!mapped) throw new Error(`Unsupported column type: ${typeTok.value}`);
    def.type = mapped;
    // #209/#214：保留 BIGINT / NUMERIC 的原始类型标记，供 MySQL/PG 线协议通告正确类型
    if (type === 'bigint' || type === 'bigserial' || type === 'int8') def.intType = 'bigint';
    if (type === 'numeric' || type === 'decimal') def.numericType = 'numeric';
    // #371：保留列声明的原始类型名（smallint/timestamptz/bytea/uuid/real/json/array 等），
    // 供 PG 线协议通告正确的类型 OID 与 typlen；其它层忽略该字段。
    def.rawType = type;
    // A21-S5-03：PG 数组后缀 INT[] / TEXT[]（可带维度 INT[3]）：消费 `[]` 层，
    // 列类型记为 array，元素类型保留在 elementType，rawType 记为 `int[]` 供线协议通告 OID。
    if (this.peek().type === 'op' && this.peek().value === '[') {
      while (this.peek().type === 'op' && this.peek().value === '[') {
        this.next();
        if (this.peek().type === 'number') this.next();
        if (this.peek().type === 'op' && this.peek().value === ']') this.next();
      }
      def.type = 'array';
      def.elementType = type;
      def.rawType = type + '[]';
    }
    // JSON / JSONB 列保留原始标记，供数据层校验非法 JSON（{bad json 这类字符串会被 JSON.parse 拒绝）
    if (type === 'json' || type === 'jsonb') def.jsonType = true;
    if (/^(BIG)?SERIAL$/i.test(typeRaw)) { def.autoIncrement = true; def.required = true; }

    // audit13 A-02：ENUM('a','b') 括号内是字符串枚举列表，不是数值长度；单独消费到右括号。
    if (type === 'enum' && this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      const variants = [];
      while (this.peek().type !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ')')) {
        const vtok = this.next();
        if (vtok.type === 'string' || vtok.type === 'ident') variants.push(String(vtok.value));
      }
      if (this.peek().type === 'op' && this.peek().value === ')') this.next();
      def.enumValues = variants;
    }

    if (mapped === 'vector' && !(this.peek().type === 'op' && this.peek().value === '(')) {
      throw new Error(`VECTOR column requires a dimension, e.g. VECTOR(3)`);
    }
    // 长度限制: TEXT(255) / VARCHAR(100) / INTEGER(11) / DECIMAL(10,2) ...
    if (this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      const lenTok = this.next();
      if (lenTok.type !== 'number') throw new Error(`Expected length after type '(', got '${lenTok.value}'`);
      const len = lenTok.value;
      // #266：DECIMAL(p,s) 的两个参数语义不同 ——
      //   p = 总位数（precision），s = 小数位（scale）。
      // 此前把 s 存进了 def.precision，而全库没有任何消费者，
      // 于是列级 DECIMAL(10,2) 完全没有按标度舍入（1.005 原样存成 1.005）。
      let scale = null;
      if (this.peek().type === 'op' && this.peek().value === ',') {
        this.next();
        const decTok = this.next();
        if (decTok.type !== 'number') throw new Error(`Expected precision after ',', got '${decTok.value}'`);
        scale = decTok.value;
      }
      this.expect('op', ')');
      // DATETIME(n) / TIMESTAMP(n) / TIME(n)：括号内是小数秒精度 fsp（0..6），
      // 不是字符长度；不能复用 def.length，否则日期字符串会被长度校验误判超长（audit14 D-01）。
      const temporalFsp = mapped === 'datetime' || mapped === 'timestamp' || mapped === 'time';
      if (temporalFsp) {
        if (len < 0 || len > 6) throw new Error(`Invalid fractional seconds precision ${len} for ${typeTok.value}`);
        def.fsp = len;
      } else if (mapped === 'vector') {
        if (scale !== null) throw new Error(`Invalid VECTOR dimension: expected a single integer, got '${len},${scale}'`);
        if (!Number.isInteger(len) || len < 1) throw new Error(`Invalid VECTOR dimension: ${lenTok.value}`);
        def.vectorDim = len;
        // VECTOR 括号内是维度，不是字符长度：不设置 def.length，避免 DATA_TOO_LONG 误判
      } else {
        if (len > 0) {
          def.length = len;
          if (mapped === 'string') def.maxLength = len;
        }
        if (scale !== null) {
          def.scale = scale;
          // 总位数 = p；p - s 才是整数部分允许的位数
          def.precision = Math.max(0, len - scale);
          def.decimalPrecision = len;
          def.decimalScale = scale;
        }
      }
    }

    while (true) {
      const t = this.peek();
      // PG 标识列：GENERATED ALWAYS|BY DEFAULT AS IDENTITY —— 等价自增列，挂自增/非空标记。
      if (this.isWord('GENERATED')) {
        this.next();
        if (this.isWord('ALWAYS')) this.next();
        else if (this.isWord('BY')) { this.next(); if (this.isWord('DEFAULT')) this.next(); }
        this.expectKeyword('AS');
        if (!this.isWord('IDENTITY')) throw new Error(`Expected IDENTITY after AS, got '${this.peek().value}'`);
        this.next();
        def.identity = true;
        def.autoIncrement = true;
        def.required = true;
        continue;
      }
      // 列级 CHECK (age INT CHECK(age >= 0))。
      // CHECK 刻意不在 KEYWORDS 里（避免影响同名标识符），所以用 isWord 匹配，
      // 放在 keyword switch 之外。条件解析成 AST 并编译成判定函数（Issue #70）：
      // def.check 供 lib/table.js 直接调用，def.checkSql 用于持久化后重编译。
      if (this.isWord('CHECK')) {
        this.next();
        const cond = this._parseCheckCondition();
        def.check = makeCheckFn(cond.ast);
        def.checkSql = cond.sql;
        def._checkAst = cond.ast;
        continue;
      }
      // 列级外键： pid INTEGER REFERENCES p(id) [ON DELETE ...] [ON UPDATE ...]
      // 此前 REFERENCES 没被消费，直接留在流里 → "Expected ',' or ')'"。
      if (this.isWord('REFERENCES')) {
        this.next();
        const refTable = this.parseTableName();
        const refCols = this._parseParenNameList();
        let onDelete = 'restrict';
        let onUpdate = 'restrict';
        while (this.isKeyword('ON')) {
          this.next();
          const which = String(this.next().value).toUpperCase();
          const action = this._parseFKAction();
          if (which === 'DELETE') onDelete = action;
          else if (which === 'UPDATE') onUpdate = action;
          else throw new Error(`Expected DELETE or UPDATE after ON, got '${which}'`);
        }
        const fk = { table: refTable, field: refCols[0] || 'id', onDelete, onUpdate };
        def.foreignKey = fk;
        def.foreignKeys = [fk];
        continue;
      }
      if (t.type === 'keyword') {
        switch (t.value) {
          case 'PRIMARY':
            this.next(); this.expectKeyword('KEY'); def.primaryKey = true; def.unique = true;
            // SQLite 语义: INTEGER PRIMARY KEY 是 rowid 别名, 自动生成
            if (mapped === 'integer') def.autoIncrement = true;
            break;
          case 'KEY':
            this.next(); def.primaryKey = true; def.unique = true;
            if (mapped === 'integer') def.autoIncrement = true;
            break;
          case 'AUTO_INCREMENT':
          case 'AUTOINCREMENT':
            this.next(); def.autoIncrement = true; break;
          case 'UNSIGNED':
          case 'ZEROFILL':
            this.next(); def.unsigned = true; break;
          case 'UNIQUE':
            this.next(); def.unique = true; break;
          case 'NOT':
            this.next(); this.expectKeyword('NULL'); def.required = true; break;
          case 'NULL':
            this.next(); break;
          case 'DEFAULT':
            this.next();
            // 默认值可以是字面量，也可以是函数/关键字形式（CURRENT_TIMESTAMP / NOW() 等）。
            // 函数形式存成字符串 + defaultExpr 标记，与 JS 侧 `default: 'CURRENT_TIMESTAMP'` 约定一致。
            if (this.peek().type === 'ident' ||
                (this.peek().type === 'keyword' && !['NULL', 'TRUE', 'FALSE'].includes(this.peek().value))) {
              const fnTok = this.next();
              let name = String(fnTok.value);
              if (this.peek().type === 'op' && this.peek().value === '(') {
                // 函数默认值可能带参数（NOW(6)、CURRENT_TIMESTAMP(3)）：
                // 原样保留括号内文本，交给 Table 侧按表达式求值/报错。
                this.next();
                const start = this.pos;
                let depth = 1;
                while (this.peek().type !== 'eof' && depth > 0) {
                  const tk = this.next();
                  if (tk.type === 'op' && tk.value === '(') depth++;
                  else if (tk.type === 'op' && tk.value === ')') depth--;
                }
                if (depth > 0) throw createError('ER_PARSE_ERROR', "unclosed '(' in DEFAULT expression");
                const argSrc = this.tokens.slice(start, this.pos - 1)
                  .map(tk => String(tk.value)).join('');
                name += '(' + argSrc + ')';
              }
              def.default = name;
              def.defaultExpr = true;
            } else {
              def.default = this.parseValue();
              // A22-S13-02：DDL 阶段即按列声明 vectorDim 校验默认向量：
              // 维度不符 / 非法 JSON 的默认值在建表时拒绝，不推迟到首次 INSERT。
              if (mapped === 'vector' && def.default !== undefined && def.default !== null && !def.defaultExpr) {
                vectorLib.normalizeVectorString(def.default, { dim: def.vectorDim });
              }
              // 允许字面量后带 :: 类型转换：DEFAULT '{}'::jsonb
              if (this.peek().type === 'op' && this.peek().value === '::') {
                this.next();
                if (this.peek().type === 'keyword' || this.peek().type === 'ident') this.next();
              }
            }
            break;
          case 'COLLATE': {
            // audit12 C/09：把列声明的排序规则名挂到 def.collation 并写入 schema；
            // 此前只跳过 COLLATE 关键字与规则名，schema 不留任何标记，比较口径退化为默认 CI。
            this.next();
            const collTok = this.peek();
            if (collTok.type === 'ident' || collTok.type === 'keyword') {
              def.collation = String(collTok.value);
              this.next();
            }
            break;
          }
          case 'CHARACTER':
            this.next();
            if (this.isKeyword('SET')) this.next();
            if (this.peek().type !== 'op' && this.peek().type !== 'eof') this.next();
            break;
          default:
            return def;
        }
      } else {
        return def;
      }
    }
  }

  // REPLACE INTO t ... —— 等价于"存在则替换"，解析结构与 INSERT 一致
  parseReplace() {
    this.expectKeyword('REPLACE');
    if (this.isKeyword('INTO')) this.next();
    const stmt = this.parseInsertBody();
    stmt.replace = true;
    return stmt;
  }

  parseInsert() {
    this.expectKeyword('INSERT');
    let ignore = false;
    if (this.isKeyword('IGNORE')) { this.next(); ignore = true; }
    this.expectKeyword('INTO');
    const stmt = this.parseInsertBody();
    stmt.ignore = ignore;
    return stmt;
  }

  /** 收集 CHECK 表达式 AST 引用到的全部列名（含列级与表级约束）。 */
  _collectCheckRefs(schema) {
    const refs = [];
    for (const def of Object.values(schema || {})) {
      if (!def || typeof def !== 'object') continue;
      if (def._checkAst) collectCheckColumns(def._checkAst, refs);
      for (const chk of (def.checks || [])) {
        if (chk && chk.ast) collectCheckColumns(chk.ast, refs);
      }
    }
    return [...new Set(refs)];
  }

  /** 校验 CHECK 引用列均存在于本表；未知列在 DDL 阶段拒绝（1054 口径）。 */
  _validateCheckColumns(tableName, schema) {
    for (const ref of this._collectCheckRefs(schema)) {
      if (!(ref in schema)) {
        throw createError('ER_BAD_FIELD_ERROR', ref, `table '${tableName}'`);
      }
    }
    for (const def of Object.values(schema || {})) {
      if (def && typeof def === 'object') delete def._checkAst;
    }
  }

  /**
   * 解析 CHECK 后的括号条件：CHECK (expr)。
   * 返回 { ast, sql }：AST 用于编译判定函数，sql 文本用于持久化。
   */
  _parseCheckCondition() {
    this.expect('op', '(');
    const start = this.pos;
    this.barePredicateDepth = (this.barePredicateDepth || 0) + 1;
    let ast;
    try {
      ast = this.parseExpr();
    } finally {
      this.barePredicateDepth--;
    }
    const sql = tokensToSql(this.tokens.slice(start, this.pos));
    this.expect('op', ')');
    return { ast, sql };
  }

  /** 跳过一对括号（含嵌套），用于表级约束里的列清单 */
  _skipParens() {
    this.expect('op', '(');
    let depth = 1;
    while (depth > 0 && this.peek().type !== 'eof') {
      const tk = this.next();
      if (tk.type === 'op' && tk.value === '(') depth++;
      else if (tk.type === 'op' && tk.value === ')') depth--;
    }
  }

  /** 解析括号内的名字列表： (a, b)；无括号时返回空数组。 */
  _parseParenNameList() {
    const names = [];
    if (!(this.peek().type === 'op' && this.peek().value === '(')) return names;
    this.next();
    while (true) {
      names.push(this.parseTableName());
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.expect('op', ')');
    return names;
  }

  /** 解析外键动作： CASCADE / RESTRICT / SET NULL / NO ACTION */
  _parseFKAction() {
    const first = String(this.next().value).toUpperCase();
    if (first === 'CASCADE') return 'cascade';
    if (first === 'RESTRICT') return 'restrict';
    if (first === 'SET') {
      const second = String(this.next().value).toUpperCase();
      if (second === 'NULL') return 'set null';
      throw new Error(`Unsupported foreign key action: 'SET ${second}' (only SET NULL is supported)`);
    }
    if (first === 'NO') {
      if (this.isWord('ACTION')) this.next();
      return 'no action';
    }
    throw new Error(`Unsupported foreign key action: '${first}'`);
  }

  /**
   * 解析表级约束（FOREIGN KEY / CHECK / KEY / INDEX / PRIMARY KEY / UNIQUE）。
   * FOREIGN KEY 会真正解析出 field/refTable/refField/onDelete/onUpdate 并登记，
   * 与列级 REFERENCES 行为一致（校验在 lib/table.js）。
   */
  _parseTableConstraint(schema, pendingFKs, pendingChecks, constraintName, namedIndexes, declaredPkCols, declaredUniqueCols) {
    if (this.isWord('FOREIGN')) {
      this.next();
      if (!this.isKeyword('KEY')) throw new Error(`Expected KEY after FOREIGN, got '${this.peek().value}'`);
      this.next();
      const cols = this._parseParenNameList();
      if (!cols.length) throw new Error('Expected column list in FOREIGN KEY constraint');
      if (!this.isWord('REFERENCES')) throw new Error(`Expected REFERENCES in FOREIGN KEY constraint, got '${this.peek().value}'`);
      this.next();
      const refTable = this.parseTableName();
      const refCols = this._parseParenNameList();
      let onDelete = 'restrict';
      let onUpdate = 'restrict';
      while (this.isKeyword('ON')) {
        this.next();
        const which = String(this.next().value).toUpperCase();
        const action = this._parseFKAction();
        if (which === 'DELETE') onDelete = action;
        else if (which === 'UPDATE') onUpdate = action;
        else throw new Error(`Expected DELETE or UPDATE after ON, got '${which}'`);
      }
      // 复合外键无法用现有的单列校验表示；显式报错好过静默丢弃
      if (cols.length > 1) {
        throw new Error('Composite foreign key constraints are not supported (FOREIGN KEY with multiple columns)');
      }
      const fk = { table: refTable, field: refCols[0] || 'id', onDelete, onUpdate, name: constraintName || null };
      if (pendingFKs) {
        // 列可能还没解析到，推迟到 parseCreateTable 末尾绑定
        pendingFKs.push({ column: cols[0], fk });
      } else if (schema[cols[0]]) {
        const d = schema[cols[0]];
        if (!Array.isArray(d.foreignKeys)) d.foreignKeys = [];
        d.foreignKeys.push(fk);
        if (!d.foreignKey) d.foreignKey = fk;
      } else {
        throw new Error(`Unknown column '${cols[0]}' in foreign key definition`);
      }
      return;
    }
    if (this.isWord('CHECK')) {
      this.next();
      // 表级 CHECK 的条件在列清单解析完之前可能引用尚未定义的列，
      // 与 FOREIGN KEY 一样先收集，等 parseCreateTable 末尾再绑定。
      // audit16 A-11：保留 CONSTRAINT 名，供 SHOW CREATE TABLE 原样回显。
      if (pendingChecks) pendingChecks.push({ ...this._parseCheckCondition(), name: constraintName || null });
      else this._skipParens();
      return;
    }
    if (this.isKeyword('PRIMARY')) {
      this.expectKeyword('PRIMARY');
      if (this.isKeyword('KEY')) this.next();
      if (this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        const cols = [this.parseTableName()];
        while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); cols.push(this.parseTableName()); }
        this.expect('op', ')');
        if (declaredPkCols) declaredPkCols.push(...cols);
        for (const c of cols) if (schema[c]) schema[c].primaryKey = true;
      }
      return;
    }
    // audit16 A-06：`CONSTRAINT uq UNIQUE KEY (y)` 此前整段被跳过，唯一校验从未注册，
    // 重复值静默落库。与表级裸 UNIQUE 分支同口径：解析列清单后登记唯一约束。
    const isUnique = this.isKeyword('UNIQUE');
    if (isUnique) this.next();
    if (this.isKeyword('KEY') || this.isKeyword('INDEX')) this.next();
    let idxName = null;
    if (this.peek().type === 'ident') idxName = this.parseTableName();     // 索引/约束名
    const cols = this._parseParenNameList();
    if (!cols.length) return;
    if (declaredUniqueCols) declaredUniqueCols.push(...cols);
    const prevUnique = cols.length === 1 && schema[cols[0]] ? !!schema[cols[0]].unique : false;
    if (isUnique) {
      if (cols.length === 1) {
        if (schema[cols[0]]) schema[cols[0]].unique = true;
      } else {
        (schema.__uniqueGroups__ = schema.__uniqueGroups__ || []).push(cols);
      }
    } else {
      // 裸 KEY/INDEX 表级普通索引：登记列清单，表层构造时据此建二级索引。
      const idxArr = (schema.__indexes__ = schema.__indexes__ || []);
      for (const c of cols) if (!idxArr.includes(c)) idxArr.push(c);
    }
    // 命名索引/约束：登记到建表结果，执行层写入 engine._indexRegistry。
    const effectiveName = idxName || constraintName;
    if (effectiveName && Array.isArray(namedIndexes)) {
      namedIndexes.push({
        name: effectiveName,
        columns: cols.slice(),
        unique: isUnique,
        addedColumnUnique: isUnique && cols.length === 1 && !prevUnique
      });
    }
  }

  parseInsertBody() {
    const name = this.parseTableName();
    let columns = null;
    if (this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      columns = [];
      // 空列清单 `INSERT INTO t () ...`：等价全部列，与无列清单同口径。
      if (!(this.peek().type === 'op' && this.peek().value === ')')) {
        while (true) {
          columns.push(this.parseTableName());
          if (this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      this.expect('op', ')');
      if (columns.length === 0) columns = null;
    }
    // INSERT INTO t [(cols)] SELECT ... —— 与 VALUES 互斥的另一条插入来源
    // audit20 S2-02：SELECT 来源同样支持尾随 ON DUPLICATE KEY UPDATE / ON CONFLICT，
    // 故不在这里提前 return，落到下面共享的冲突处理子句解析。
    let select = null;
    let rows = null;
    let dataRows = null;
    if (this.isKeyword('SELECT')) {
      select = this.parseSelect();
    } else {
    // C/07：MySQL 扩展 INSERT INTO t SET col = val [, col = val] ... ——
    // 解析成单行赋值，列清单来自 SET 左侧；与 VALUES 路径落到同一 dataRows 结构。
    if (this.isKeyword('SET')) {
      this.next();
      columns = [];
      const row = {};
      for (;;) {
        const col = this.parseColumnRef();
        this.expect('op', '=');
        const val = this.parseInsertValue();
        columns.push(col);
        row[col] = val !== undefined ? val : null;
        if (this.peek().value === ',') { this.next(); continue; }
        break;
      }
      dataRows = [row];
    } else {
      this.expectKeyword('VALUES');
      rows = [];
      while (true) {
        // 标准可选行构造器关键字：ROW(...) 等价于 (...)。
        if (this.isWord('ROW')) this.next();
        this.expect('op', '(');
        const values = [];
        // 空值元组 `VALUES ()`：各列取默认值/NULL，不要求至少一个值。
        if (!(this.peek().type === 'op' && this.peek().value === ')')) {
          while (true) {
            values.push(this.parseInsertValue());
            if (this.peek().value === ',') { this.next(); continue; }
            break;
          }
        }
        this.expect('op', ')');
        rows.push(values);
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
      this.optionalTailSemicolon();

      dataRows = rows.map(vals => {
        const row = {};
        if (columns) {
          // #203：值数必须与列清单长度一致
          if (vals.length !== columns.length) {
            throw createError('ER_WRONG_VALUE_COUNT_ON_ROW', 1);
          }
          columns.forEach((c, idx) => { row[c] = vals[idx] !== undefined ? vals[idx] : null; });
        } else {
          vals.forEach((v, idx) => { row['col' + (idx + 1)] = v; });
        }
        return row;
      });
    }
    }

    let onDuplicate = null;
    let onConflict = null;
    if (this.isKeyword('ON')) {
      this.expectKeyword('ON');
      // PostgreSQL: ON CONFLICT [(cols)] DO NOTHING | DO UPDATE SET ...
      if (this.isWord('CONFLICT')) {
        this.next();
        let target = null;
        if (this.peek().type === 'op' && this.peek().value === '(') {
          this.next();
          target = [];
          for (;;) {
            target.push(this.parseColumnRef());
            if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
            break;
          }
          this.expect('op', ')');
        }
        if (!this.isWord('DO')) throw new Error(`Expected DO after ON CONFLICT, got '${this.peek().value}'`);
        this.next();
        if (this.isWord('NOTHING')) { this.next(); onConflict = { target, action: 'nothing' }; }
        else if (this.isWord('UPDATE')) {
          this.next();
          if (!this.isKeyword('SET')) throw new Error(`Expected SET after DO UPDATE, got '${this.peek().value}'`);
          this.next();
          const sets = [];
          for (;;) {
            const col = this.parseColumnRef();
            this.expect('op', '=');
            const val = this.parseConflictValue();
            sets.push([col, val]);
            if (this.peek().value === ',') { this.next(); continue; }
            break;
          }
          onConflict = { target, action: 'update', sets };
        } else {
          throw new Error(`Expected NOTHING or UPDATE after DO, got '${this.peek().value}'`);
        }
      } else {
        this.expectKeyword('DUPLICATE');
        this.expectKeyword('KEY');
        this.expectKeyword('UPDATE');
        onDuplicate = [];
        while (true) {
          const col = this.parseTableName();
          this.expect('op', '=');
          // #99：ON DUPLICATE KEY UPDATE 赋值右侧的裸标识符（如 other=other）是**列引用**，
          // 不是字符串字面量（MySQL 语义：自赋值是合法 no-op）。
          // 传 identAsColumn=true 让 parseValue 把裸 ident 解析成 {type:'column'}。
          const val = this.parseValue(true);
          onDuplicate.push([col, val]);
          if (this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
    }
    this.optionalTailSemicolon();

    // RETURNING * | RETURNING col [, col]...
    const returning = this.parseOptionalReturning();
    return { type: 'insert', name, columns, select, dataRows: columns ? dataRows : null, values: columns ? null : rows, onDuplicate, onConflict, returning };
  }

  /**
   * 冲突处理策略 —— 把四种写法归一成一个动作：
   *   REPLACE INTO                      → 'replace'
   *   INSERT IGNORE / ON CONFLICT DO NOTHING → 'ignore'
   *   ON DUPLICATE KEY UPDATE / ON CONFLICT DO UPDATE → 'update'
   *   默认                               → 'throw'（ER_DUP_ENTRY）
   */
  /** 解析可选的 RETURNING 子句（INSERT / UPDATE / DELETE 通用） */
  parseOptionalReturning() {
    if (!this.isWord('RETURNING')) return null;
    this.next();
    if (this.peek().type === 'op' && this.peek().value === '*') { this.next(); return ['*']; }
    const cols = [];
    for (;;) {
      cols.push(this.parseColumnRef());
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    return cols;
  }

  // IN 列表元素：括号内是行构造器 (1,2) 时交给 parseOperand 解析为元组，否则按值字面量/列解析。
  _parseInElement() {
    if (this.peek().type === 'op' && this.peek().value === '(') return this.parseOperand();
    return this.parseValue();
  }

  parseValue(identAsColumn = false) {
    const atom = this.parseValueAtom(identAsColumn);
    return this.parseBinaryFromAtom(atom);
  }

  // audit15 pr02 B-01：INSERT ... VALUES / INSERT ... SET 的值位置与 UPDATE 赋值
  // 一致走完整表达式解析（parseScalar），函数调用、算术表达式都可用；DEFAULT
  // 关键字仍产出 { _default: true } 标记（parseScalar 不识别该关键字）。
  parseInsertValue() {
    if (this.isKeyword('DEFAULT')) { this.next(); return { _default: true }; }
    return this.parseScalar();
  }

  /** P2-3 helper: parse binary expression starting from an already-parsed left atom. */
  parseBinaryFromAtom(left) {
    const ops = ['+', '-', '*', '/', '%', '<<', '>>', '&', '|', '^'];
    for (;;) {
      const opTok = this.peek();
      // MySQL 允许中缀 MOD（SELECT 5 MOD 2），与 % 同一优先级/语义
      const isModWord = this.isWord('MOD');
      if (!isModWord && (opTok.type !== 'op' || !ops.includes(opTok.value))) break;
      this.next();
      const right = this.parseValueAtom();
      left = { type: 'binary', op: isModWord ? '%' : opTok.value, left, right };
    }
    return left;
  }

  parseValueAtom(identAsColumn = false) {
    // MySQL 前缀运算符：BINARY expr —— 强制大小写敏感比较。
    // 仅当后面确实是值起始 token 才当作运算符，避免误吞裸列名 `binary`
    // （`SELECT binary FROM t` / `WHERE binary = 1` 仍按列名解析）。
    if (this.isWord('BINARY')) {
      const nt = this.peek(1);
      const startVal = nt && (nt.type === 'number' || nt.type === 'string' || nt.type === 'ident' || nt.type === 'param' ||
        (nt.type === 'op' && (nt.value === '(' || nt.value === '-' || nt.value === '+')) ||
        (nt.type === 'keyword' && (nt.value === 'NULL' || nt.value === 'TRUE' || nt.value === 'FALSE' || nt.value === 'DEFAULT')));
      if (startVal) {
        this.next(); // 消费 BINARY
        const lt = this.peek();
        if (lt.type === 'string' || lt.type === 'number') { const lit = this.next(); return { type: 'binary', operand: { type: 'literal', value: lit.value } }; }
        const operand = this.parseValue();
        return { type: 'binary', operand };
      }
    }
    const t = this.next();
    if (t.type === 'number' || t.type === 'string') return t.value;
    // 标准 SQL 类型字面量：DATE '2024-01-15' / DATETIME '...' / TIMESTAMP '...'
    if (t.type === 'keyword' && ['DATE', 'DATETIME', 'TIMESTAMP'].includes(t.value)
        && this.peek().type === 'string') {
      const lit = this.next();
      return lit.value;
    }
    // MySQL: ON DUPLICATE KEY UPDATE col = VALUES(col) —— 引用"本次本应插入的值"
    if (t.type === 'keyword' && t.value === 'VALUES' && this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      const col = this.parseColumnRef();
      this.expect('op', ')');
      return { _valuesOf: col };
    }
    if (t.type === 'keyword' && t.value === 'NULL') return null;
    if (t.type === 'keyword' && t.value === 'TRUE') return true;
    if (t.type === 'keyword' && t.value === 'FALSE') return false;
    if (t.type === 'keyword' && t.value === 'DEFAULT') return { _default: true };
    if (t.type === 'param') return { type: 'param', index: t.value, position: this.paramCount++ };
    if (t.type === 'op' && t.value === '-') {
      const num = this.next();
      if (num.type !== 'number') throw new Error('Expected number after -');
      return -num.value;
    }
    if (t.type === 'op' && t.value === '+') {
      const num = this.next();
      if (num.type !== 'number') throw new Error('Expected number after +');
      return num.value;
    }
    if (t.type === 'ident') {
      // Handle dotted column refs (a.b) without double-consuming the token
      if (this.peek().type === 'op' && this.peek().value === '.') {
        this.next();
        const col = this.next();
        if (!isUsableNameToken(col)) throw new Error(`Expected column name after '.', got '${col.value}'`);
        const full = nameOfToken(t) + '.' + nameOfToken(col);
        return identAsColumn ? { type: 'column', name: full } : full;
      }
      // #99：ON DUPLICATE 赋值右侧裸标识符 → 列引用节点
      return identAsColumn ? { type: 'column', name: nameOfToken(t) } : nameOfToken(t);
    }
    throw new Error(`Expected value, got '${t.value}'`);
  }

  /**
   * ON CONFLICT DO UPDATE 赋值右侧：
   *   EXCLUDED.col —— PG：引用"本次本应插入的值"
   *   VALUES(col)  —— MySQL 同义（在 parseValue 中处理）
   *   其他字面量
   */
  parseConflictValue() {
    if (this.isWord('EXCLUDED') && this.peek(1).type === 'op' && this.peek(1).value === '.') {
      this.next(); this.next();
      const col = this.parseColumnRef();
      return { _excludedOf: col };
    }
    return this.parseValue();
  }

  /**
   * WITH [RECURSIVE] name [(col, ...)] AS (SELECT ...), ... <statement>
   * CTE 在语法层解析为 { type:'with', ctes:[{name, columns, select}], statement }。
   * 执行层会把 CTE 内联为 FROM 子查询，因此不需要引擎侧临时表。
   */
  parseWith() {
    this.expectKeyword('WITH');
    let recursive = false;
    if (this.isKeyword('RECURSIVE')) { this.next(); recursive = true; }
    const ctes = [];
    for (;;) {
      // 部分方言把 RECURSIVE 放在第一个 CTE 之后（WITH a AS (...), RECURSIVE c AS (...)），
      // 标准 SQL 里它是 WITH 后的可选关键字 —— 两种写法都接受。
      if (!recursive && ctes.length && this.isKeyword('RECURSIVE')) { this.next(); recursive = true; ctes[0].recursive = true; }
      const nameTok = this.next();
      if (nameTok.type !== 'ident') throw new Error(`Expected CTE name, got '${nameTok.value}'`);
      let columns = null;
      if (this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        columns = [];
        for (;;) {
          columns.push(this.parseColumnRef());
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
        this.expect('op', ')');
      }
      this.expectKeyword('AS');
      this.expect('op', '(');
      const select = this.parseSelect();
      this.expect('op', ')');
      // #360：MySQL 对同名 CTE 报 "Duplicate CTE name"，此前后定义静默遮蔽前一个。
      const cteName = String(nameTok.value);
      if (ctes.some((c0) => String(c0.name).toLowerCase() === cteName.toLowerCase())) {
        throw new Error(`Duplicate CTE name '${cteName}'`);
      }
      ctes.push({ name: nameTok.value, columns, select, recursive });
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    const statement = this.parseStatement();
    if (!statement) throw new Error('WITH requires a following SELECT/INSERT/UPDATE/DELETE statement');
    return { type: 'with', recursive, ctes, statement };
  }

  /**
   * 可选的窗口定义：OVER ( [PARTITION BY ...] [ORDER BY ...] [frame] ) 或 OVER win_name
   * 只在真的出现 OVER 时才改写节点，因此不影响既有 func / aggregate 节点形状。
   */
  parseOptionalOver(node) {
    if (!this.isWord('OVER')) return node;
    this.next();
    // 命名窗口：OVER w（后面必须不是 '(' ）
    if (!(this.peek().type === 'op' && this.peek().value === '(')) {
      const nameTok = this.next();
      if (nameTok.type === 'eof') throw new Error('Expected window name or "(" after OVER');
      node.over = { windowName: nameTok.value };
      return node;
    }
    this.expect('op', '(');
    const spec = {};
    if (this.isWord('PARTITION')) {
      this.next();
      if (!this.isWord('BY')) throw new Error(`Expected BY after PARTITION, got '${this.peek().value}'`);
      this.next();
      spec.partitionBy = [];
      for (;;) {
        // #323：PARTITION BY 允许二元表达式
        spec.partitionBy.push(this.parseArgExpr());
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
    }
    if (this.isWord('ORDER')) {
      this.next();
      if (!this.isWord('BY')) throw new Error(`Expected BY after ORDER, got '${this.peek().value}'`);
      this.next();
      spec.orderBy = [];
      for (;;) {
        // #323：ORDER BY 允许二元表达式
        const col = this.parseArgExpr();
        let dir = 'asc';
        if (this.isWord('ASC')) { this.next(); }
        else if (this.isWord('DESC')) { this.next(); dir = 'desc'; }
        spec.orderBy.push({ column: col, dir });
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
    }
    if (this.isWord('ROWS') || this.isWord('RANGE')) spec.frame = this.parseFrameSpec();
    this.expect('op', ')');
    node.over = spec;
    return node;
  }

  // ROWS/RANGE BETWEEN <bound> AND <bound> | ROWS <bound>
  parseFrameSpec() {
    const unit = String(this.next().value).toUpperCase() === 'RANGE' ? 'RANGE' : 'ROWS';
    const bound = () => {
      if (this.isWord('UNBOUNDED')) {
        this.next();
        const d = String(this.next().value).toUpperCase();
        if (d !== 'PRECEDING' && d !== 'FOLLOWING') throw new Error(`Expected PRECEDING or FOLLOWING after UNBOUNDED, got '${d}'`);
        return { type: 'unbounded', direction: d === 'FOLLOWING' ? 'following' : 'preceding' };
      }
      if (this.isWord('CURRENT')) {
        this.next();
        this.next();   // ROW
        return { type: 'currentRow' };
      }
      const nTok = this.next();
      const num = nTok.type === 'number' ? nTok.value : parseInt(String(nTok.value), 10);
      if (!Number.isFinite(num)) throw new Error(`Expected number in window frame bound, got '${nTok.value}'`);
      const d = String(this.next().value).toUpperCase();
      if (d !== 'PRECEDING' && d !== 'FOLLOWING') throw new Error(`Expected PRECEDING or FOLLOWING, got '${d}'`);
      return { type: 'offset', value: num, direction: d === 'FOLLOWING' ? 'following' : 'preceding' };
    };
    let start = null, end = null;
    if (this.isWord('BETWEEN')) {
      this.next();
      start = bound();
      if (!this.isWord('AND')) throw new Error(`Expected AND in window frame, got '${this.peek().value}'`);
      this.next();
      end = bound();
    } else {
      // #344：简写帧（只给起始 bound）按 SQL 标准缺省结束 bound 为 CURRENT ROW，
      // 与 ROWS BETWEEN <start> AND CURRENT ROW 等价；此前 end=null 被执行层
      // 当成分区末行，累计求和恒为全分区总和。
      start = bound();
      end = { type: 'currentRow' };
    }
    // audit20 S2-08：帧修饰子句 EXCLUDE CURRENT ROW | GROUP | TIES | NO OTHERS
    let exclude = null;
    if (this.isWord('EXCLUDE')) {
      this.next();
      if (this.isWord('CURRENT')) { this.next(); if (!this.isWord('ROW')) throw createError('ER_PARSE_ERROR', `Expected ROW after CURRENT, got '${this.peek().value}'`); this.next(); exclude = 'currentRow'; }
      else if (this.isWord('GROUP')) { this.next(); exclude = 'group'; }
      else if (this.isWord('TIES')) { this.next(); exclude = 'ties'; }
      else if (this.isWord('NO')) { this.next(); if (!this.isWord('OTHERS')) throw createError('ER_PARSE_ERROR', `Expected OTHERS after NO, got '${this.peek().value}'`); this.next(); exclude = 'noOthers'; }
      else throw createError('ER_PARSE_ERROR', `Expected CURRENT ROW/GROUP/TIES/NO OTHERS after EXCLUDE, got '${this.peek().value}'`);
    }
    return { unit, start, end, exclude };
  }

  // SQL 标准 `TABLE t`：等价 `SELECT * FROM t`，返回该表全部行列。
  parseTableStatement() {
    this.expectKeyword('TABLE');
    const table = this.parseTableName();
    this.optionalTailSemicolon();
    return {
      type: 'select',
      columns: [{ expr: '*' }],
      aggregate: null, distinct: false, distinctOn: null,
      from: { tables: [{ table, alias: null }], joins: [] },
      where: null, groupBy: null, having: null, orderBy: null, limit: null, offset: 0,
      union: null, intersect: null, except: null, rollup: false, cube: false, groupingSets: null,
      intoTable: null, lock: null,
    };
  }

  parseSelect() {
    this.depth++;
    if (this.depth > 200) throw new Error('Subquery nesting too deep (max 200)');
    this.expectKeyword('SELECT');
    let distinct = false;
    let distinctOn = null;
    if (this.isKeyword('DISTINCT')) {
      this.next();
      distinct = true;
      // DISTINCT ON (expr, ...)：取每个去重键分组的首行；括号内为去重键清单。
      if (this.isKeyword('ON')) {
        this.next();
        this.expect('op', '(');
        distinctOn = [];
        if (!(this.peek().type === 'op' && this.peek().value === ')')) {
          for (;;) {
            distinctOn.push(this.parseArgExpr());
            if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
            break;
          }
        }
        this.expect('op', ')');
      }
    }

    const columns = [];
    let aggregate = null;
    while (true) {
      const t = this.peek();
      // audit16 F-05：缺投影列清单时首令牌就是 FROM 属语法错误（1064）；
      // 此前 FROM 被当成投影列名，再由列引用校验误报成 1054 未知列。
      if (t.type === 'keyword' && t.value === 'FROM') {
        throw createError('ER_PARSE_ERROR', `Expected select expression, got ${tokenErrorLabel(t)}`);
      }
      // audit17 U4-06：子句起始关键字（WHERE/GROUP/HAVING/ORDER/LIMIT/…）出现在
      // 投影表达式位置同样属语法错误（1064 → PG 42601）；此前被当成列引用，
      // 执行期列校验误报成 1054 未知列（42703）。
      const SELECT_CLAUSE_KW = ['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET',
        'UNION', 'INTERSECT', 'EXCEPT', 'INTO', 'RETURNING'];
      if (t.type === 'keyword' && SELECT_CLAUSE_KW.includes(t.value)) {
        throw createError('ER_PARSE_ERROR', `Expected select expression, got ${tokenErrorLabel(t)}`);
      }
      // 只有后面紧跟 '(' 才算 COUNT(...) 聚合调用。
      // MySQL 里 count 不是保留字，`SELECT count FROM t` 是合法的列引用；
      // 光看词本身会让它误判成函数、进而要求 '('。
      if (t.type === 'keyword' && t.value === 'COUNT' &&
          this.peek(1).type === 'op' && this.peek(1).value === '(') {
        this.next();
        this.expect('op', '(');
        let aggDistinct = false;
        if (this.isKeyword('DISTINCT')) { this.next(); aggDistinct = true; }
        let col = null;
        if (this.peek().type === 'op' && this.peek().value === '*') { this.next(); }
        else if (!(this.peek().type === 'op' && this.peek().value === ')')) col = this.parseArgExpr();
        // COUNT(DISTINCT a, b) —— 多列去重（仅对 COUNT 有意义，其它聚合按元组处理）
        if (aggDistinct && this.peek().type === 'op' && this.peek().value === ',') {
          const cols = [col];
          while (this.peek().type === 'op' && this.peek().value === ',') {
            this.next();
            cols.push(this.parseArgExpr());
          }
          col = { type: 'tuple', items: cols };
        }
        this.expect('op', ')');
        const aggFilter = this._parseAggFilter();
        aggregate = { type: 'COUNT', column: col, distinct: aggDistinct, filter: aggFilter };
        aggregate = this.parseOptionalOver(aggregate);
        // 聚合后紧跟运算符：SUM(v)/COUNT(*) / COUNT(*)-1 …
        // 顶层聚合默认被表示为独立的 aggregate 字段，不参与后续运算，
        // 运算符会留在流里 → "Unexpected token '/' after statement"。
        // 此时整体降级成 scalar 表达式（arith 里嵌 aggregate），
        // 由执行层的嵌套聚合替换逻辑求值。
        // 注意：先看尾随运算符，再取别名 —— 顺序反了会把 AS 当成运算符的一部分。
        const cntTail = this.parseArithTail(aggregate);
        if (cntTail) {
          columns.push({ expr: null, scalar: cntTail, alias: this.parseOptionalAlias() });
        } else {
          aggregate.alias = this.parseOptionalAlias();
          columns.push({ expr: col, aggregate: 'COUNT', column: col, alias: aggregate.alias, over: aggregate.over || null, window: !!aggregate.over, distinct: aggDistinct, filter: aggFilter });
        }
      } else if (t.type === 'keyword' && ['SUM', 'AVG', 'MIN', 'MAX'].includes(t.value)) {
        this.next();
        const fn = t.value;
        this.expect('op', '(');
        let aggDistinct2 = false;
        if (this.isKeyword('DISTINCT')) { this.next(); aggDistinct2 = true; }
        const col = this.parseArgExpr();
        this.expect('op', ')');
        const aggFilter = this._parseAggFilter();
        aggregate = { type: fn, column: col, distinct: aggDistinct2, filter: aggFilter };
        aggregate = this.parseOptionalOver(aggregate);
        // 同 COUNT 分支：聚合参与后续算术时降级成 scalar 表达式
        const fnTail = this.parseArithTail(aggregate);
        if (fnTail) {
          columns.push({ expr: null, scalar: fnTail, alias: this.parseOptionalAlias() });
        } else {
          aggregate.alias = this.parseOptionalAlias();
          columns.push({ expr: col, aggregate: fn, column: col, alias: aggregate.alias, over: aggregate.over || null, window: !!aggregate.over, distinct: aggDistinct2, filter: aggFilter });
        }
      } else if (t.type === 'op' && t.value === '*') {
        this.next();
        columns.push({ expr: '*' });
      } else if (t.type === 'keyword' && t.value === 'CASE') {
        const caseExpr = this.parseOperand();
        let alias = null;
        alias = this.parseOptionalAlias();
        columns.push({ expr: null, caseExpr, alias });
      } else {
        // 列 / 常量 / 函数 / 算术表达式 / 括号分组 / 标量布尔（NOT、比较、LIKE…）。
        // 此前用 parseScalar()，导致 SELECT (1+2) / SELECT NOT 0 / SELECT 'a' LIKE 'b'
        // 这类合法标量在投影列表里解析报错。parseArgExpr() 允许裸操作数，
        // 又能在存在运算符时走完整表达式解析，列/常量/函数行为不变。
        const expr = this.parseArgExpr();
        let alias = null;
        alias = this.parseOptionalAlias();
        if (expr.type === 'star') {
          // #419：保留表别名限定符（o.*），执行层只展开该表的列；
          // 裸 * 不带 starTable，仍展开全部已连接表。
          columns.push(expr.alias ? { expr: '*', starTable: expr.alias } : { expr: '*' });
        } else if (expr.type === 'aggregate') {
          columns.push({ expr: expr.column, aggregate: expr.fn, column: expr.column, alias, scalar: expr, distinct: expr.distinct, separator: expr.separator, orderBy: expr.orderBy, over: expr.over || null, window: !!expr.over, filter: expr.filter });
        } else if (expr.type === 'column') {
          columns.push({ expr: expr.name, scalar: expr, alias });
        } else {
          columns.push({ expr: null, scalar: expr, alias });
        }
      }
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }

    // audit20 S2-14：ANSI/PG/SQL Server `SELECT ... INTO <table>` 把结果落进新表；
    // INTO OUTFILE/DUMPFILE 导出路径不在此分支。
    let intoTable = null;
    if (this.isKeyword('INTO') && !this.isWord('OUTFILE', 1) && !this.isWord('DUMPFILE', 1)) {
      this.next();
      intoTable = this.parseTableName();
    }

    let from = null;
    if (this.isKeyword('FROM')) {
      this.next();
      from = this.parseFrom();
    }
    let where = null;
    if (this.isKeyword('WHERE')) { this.next(); where = this.parseBooleanExpr(); this._assertNoAggregateInWhere(where); }
    let groupBy = null;
    let rollup = false;
    let cube = false;
    let groupingSets = null;
    if (this.isKeyword('GROUP')) {
      this.expectKeyword('GROUP'); this.expectKeyword('BY');
      groupBy = [];
      const parseGroupItem = () => {
        // 支持表达式分组：GROUP BY a%2、GROUP BY UPPER(name)（#51）。
        // 裸列名仍保留字符串形态，避免破坏既有别名解析与下游处理。
        let g;
        const save = this.pos;
        const GROUP_END = ['HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT',
          'EXCEPT', 'RETURNING', 'WITH', 'ROLLUP', 'CUBE', 'SETS'];
        const endsGroupItem = (tk) => {
          if (tk.type === 'eof') return true;
          if (tk.type === 'op' && (tk.value === ',' || tk.value === ';' || tk.value === ')')) return true;
          if (this.isWord('ASC') || this.isWord('DESC')) return true;
          return GROUP_END.some(w => this.isWord(w));
        };
        try {
          g = this.parseColumnRef();
          if (!endsGroupItem(this.peek())) { this.pos = save; g = this.parseScalar(); }
        } catch (e) {
          this.pos = save;
          g = this.parseScalar();
        }
        // MySQL 合法：GROUP BY <col> [ASC|DESC]，分组项尾部方向词被消费（与 ORDER BY 项同构）。
        let dir = null;
        if (this.isWord('ASC')) { this.next(); dir = 'asc'; }
        else if (this.isWord('DESC')) { this.next(); dir = 'desc'; }
        if (dir && g && typeof g === 'object') g.dir = dir;
        return g;
      };
      const parenItems = () => {
        const items = [];
        this.expect('op', '(');
        if (!(this.peek().type === 'op' && this.peek().value === ')')) {
          items.push(parseGroupItem());
          while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); items.push(parseGroupItem()); }
        }
        this.expect('op', ')');
        return items;
      };
      const nextIsParen = (off) => this.peek(off).type === 'op' && this.peek(off).value === '(';
      // audit20 S2-04：ANSI 函数式 GROUP BY ROLLUP(a,b) / CUBE(a,b)
      if ((this.isWord('ROLLUP') || this.isWord('CUBE')) && nextIsParen(1)) {
        const fn = this.peek().value.toUpperCase();
        this.next();
        groupBy = parenItems();
        rollup = true;
        cube = fn === 'CUBE';
      } else if (this.isWord('GROUPING')) {
        // audit20 S2-05：GROUP BY GROUPING SETS ((a),(b),...)
        this.next();
        if (!this.isWord('SETS')) throw createError('ER_PARSE_ERROR', `Expected SETS after GROUPING, got '${this.peek().value}'`);
        this.next();
        this.expect('op', '(');
        groupingSets = [];
        if (!(this.peek().type === 'op' && this.peek().value === ')')) {
          groupingSets.push(parenItems());
          while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); groupingSets.push(parenItems()); }
        }
        this.expect('op', ')');
        // 退化口径：先按全部出现列做普通分组；多分组集展开由执行层在此基础上扩展。
        groupBy = groupingSets.reduce((acc, set) => acc.concat(set), []);
      } else {
        while (true) {
          groupBy.push(parseGroupItem());
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      // WITH ROLLUP / WITH CUBE 必须紧跟 GROUP BY 列表，之后才是 HAVING / ORDER BY / LIMIT
      // （标准顺序：GROUP BY <list> [WITH ROLLUP | WITH CUBE] [HAVING] [ORDER BY] [LIMIT]）
      if (this.isKeyword('WITH') && this.isWord('ROLLUP', 1)) {
        this.next(); this.next();
        rollup = true;
      } else if (this.isKeyword('WITH') && this.isWord('CUBE', 1)) {
        this.next(); this.next();
        rollup = true;
        cube = true;
      }
    }
    let having = null;
    if (this.isKeyword('HAVING')) { this.next(); having = this.parseBooleanExpr(); }
    const orderBy = this.parseOrderByClause();
    const lim = this.parseLimitOffset();
    const limit = lim.limit;
    const offset = lim.offset;
    const limitWithTies = !!lim.ties;
    const lock = this.parseLockClause();
    const node = { type: 'select', columns, aggregate, distinct, distinctOn, from, where, groupBy, having, orderBy, limit, offset, limitWithTies, union: null, intersect: null, except: null, rollup, cube, groupingSets, intoTable, lock };
    this.parseSetOps(node);
    this.optionalTailSemicolon();
    this.depth--;

    return node;
  }

  /**
   * WHERE 中不允许聚合函数（Issue #71）。
   *
   * 此前 `SELECT id FROM a WHERE COUNT(*) > 0` 会被执行器静默求值成
   * NULL（聚合在逐行上下文中没有分组值），WHERE 过滤掉所有行、返回空集，
   * 调用方完全看不出语句是非法的。MySQL 在这里直接报错
   * （ER_INVALID_GROUP_FUNC_USE / 1111：Invalid use of group function）。
   *
   * 只检查当前 SELECT 的 WHERE，且不进入子查询 —— 子查询里自己的 WHERE
   * 由子查询解析时单独检查；`WHERE id IN (SELECT MAX(id) FROM t)` 合法。
   * HAVING 不在检查范围内（聚合本来就可以用）。
   */
  _assertNoAggregateInWhere(where) {
    if (!where || typeof where !== 'object') return;
    const fail = (fnName) => {
      throw createError('ER_INVALID_GROUP_FUNC_USE', String(fnName || '').toUpperCase());
    };
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const it of node) visit(it); return; }
      // 子查询/EXISTS：结构内的聚合属于内层查询
      if (node.type === 'subquery' || node.type === 'exists') return;
      if (node.type === 'aggregate') fail(node.fn);
      if (node.type === 'func' && typeof node.name === 'string' && AGG_FUNCS.has(node.name.toUpperCase())) fail(node.name);
      // 投影分支构造的聚合节点：{ type: 'SUM', column, ... }
      if (typeof node.type === 'string' && AGG_FUNCS.has(node.type) && (node.column !== undefined || node.over === undefined)) fail(node.type);
      for (const [k, v] of Object.entries(node)) {
        if (k === 'type' || k === 'select' || k === 'subquery') continue;
        visit(v);
      }
    };
    visit(where);
  }

  /** ORDER BY 子句（可选）。返回 null 或 [{column, dir}]。 */
  parseOrderByClause() {
    if (!this.isKeyword('ORDER')) return null;
    this.expectKeyword('ORDER'); this.expectKeyword('BY');
    const orderBy = [];
    while (true) {
      // 支持表达式排序：ORDER BY a + b DESC、ORDER BY UPPER(name)
      // 纯列名仍走 parseColumnRef，保持既有字符串形态不破坏下游
      let col;
      const save = this.pos;
      // ORDER BY 项的合法结束符；不是这些就说明是表达式（如 a+b、UPPER(name)）
      const ORDER_END = ['ASC', 'DESC', 'LIMIT', 'OFFSET', 'FETCH', 'UNION', 'INTERSECT',
        'EXCEPT', 'RETURNING', 'FOR', 'WITH'];
      const endsClause = (tk) => {
        if (tk.type === 'eof') return true;
        if (tk.type === 'op' && (tk.value === ',' || tk.value === ';' || tk.value === ')')) return true;
        return ORDER_END.some(w => this.isWord(w));
      };
      try {
        // #473：CASE 是关键字，parseColumnRef/catch 里的裸关键字回退会把它
        // 当成列名吃掉，留下 WHEN 触发 "Unexpected token"。直接走标量表达式解析。
        if (this.isWord('CASE')) {
          col = this.parseScalar();
        } else {
          col = this.parseColumnRef();
          if (!endsClause(this.peek())) {
            this.pos = save;
            col = this.parseScalar();
          }
        }
      } catch (e) {
        this.pos = save;
        // ORDER BY 可以引用输出列别名，而别名可能与聚合函数同名：
        //   SELECT AVG(v) AS avg FROM t GROUP BY g ORDER BY avg DESC
        // 这种 token 已被词法器标成 keyword（AVG/SUM/COUNT/MAX/MIN 都在关键字表里），
        // parseColumnRef 只认 ident 会失败，parseScalar 又会把它当函数调用 → "got 'AVG'"。
        // 此处把裸 keyword 当作列名，与 SQLite / MySQL 的行为一致。
        const tk = this.peek();
        // ORDER BY NULL：MySQL/SQLite 合法写法，表示不做排序；按常量空排序键处理，
        // 比较时恒相等、保持引擎自然序，不能把 NULL 当成未知列名。
        if (this.isWord('NULL')) {
          this.next();
          col = { type: 'literal', value: null };
        } else if (tk.type === 'keyword' && !this.isWord('ASC') && !this.isWord('DESC')
            && !ORDER_END.some(w => this.isWord(w))) {
          this.next();
          col = tk.value;
        } else {
          col = this.parseScalar();
        }
      }
      let dir = 'asc';
      if (this.isKeyword('ASC')) { this.next(); }
      else if (this.isKeyword('DESC')) { this.next(); dir = 'desc'; }
      // #690：标准 SQL / PostgreSQL 的 NULLS FIRST | LAST 显式指定 NULL 落点。
      // 未修饰时沿用既有默认口径（ASC NULL 先、DESC NULL 后），不显式改写。
      let nulls = null;
      if (this.isWord('NULLS')) {
        this.next();
        if (this.isWord('FIRST')) { this.next(); nulls = 'first'; }
        else if (this.isWord('LAST')) { this.next(); nulls = 'last'; }
        else throw createError('ER_PARSE_ERROR', `Expected FIRST or LAST after NULLS, got '${this.peek().value}'`);
      }
      orderBy.push({ column: col, dir, nulls });
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    return orderBy;
  }

  /** LIMIT / OFFSET 子句（MySQL 语法，含 LIMIT a,b 与独立 OFFSET）。 */
  parseLimitOffset() {
    // audit20 S2-09：ANSI/PG 语法 `OFFSET n ROWS` 中 ROWS/ROW 为可选单位词，吞掉即可。
    const skipRowUnit = () => { if (this.isWord('ROWS') || this.isWord('ROW')) this.next(); };
    let limit = null, offset = 0, ties = false;
    if (this.isKeyword('LIMIT')) {
      this.next();
      limit = this._parseLimitCount('LIMIT');
      if (this.isKeyword('OFFSET')) { this.next(); offset = this._parseLimitCount('OFFSET'); skipRowUnit(); }
      else if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); offset = limit; limit = this._parseLimitCount('LIMIT'); }
    }
    // OFFSET without LIMIT (MySQL compatible)
    if (limit === null && this.isKeyword('OFFSET')) {
      this.next();
      offset = this._parseLimitCount('OFFSET');
      skipRowUnit();
      limit = Number.MAX_SAFE_INTEGER;
    }
    // LIMIT n WITH TIES：排序后把与第 n 行并列的行一并返回（MySQL 8.0.21 / SQL:2008）。
    if (this.isWord('WITH') && this.isWord('TIES', 1)) { this.next(); this.next(); ties = true; }
    return { limit, offset, ties };
  }

  /**
   * #689：SELECT 尾部的行锁子句（MySQL 语法）。
   *   FOR UPDATE            —— 悲观写锁读
   *   LOCK IN SHARE MODE    —— 共享锁读
   * 解析层识别并挂到节点上；本嵌入式引擎不实现行级锁，执行层据此抛明确错误
   * （见 _executeSelect），不把尾部 token 当成多余符号报语法错，也不静默丢弃。
   */
  parseLockClause() {
    if (this.isWord('FOR')) {
      this.next();
      if (this.isWord('UPDATE')) { this.next(); return 'FOR UPDATE'; }
      throw createError('ER_PARSE_ERROR', `Expected UPDATE after FOR, got '${this.peek().value}'`);
    }
    if (this.isWord('LOCK')) {
      this.next();
      if (!this.isWord('IN')) throw createError('ER_PARSE_ERROR', `Expected IN after LOCK, got '${this.peek().value}'`);
      this.next();
      if (!this.isWord('SHARE')) throw createError('ER_PARSE_ERROR', `Expected SHARE after LOCK IN, got '${this.peek().value}'`);
      this.next();
      if (!this.isWord('MODE')) throw createError('ER_PARSE_ERROR', `Expected MODE after LOCK IN SHARE, got '${this.peek().value}'`);
      this.next();
      return 'LOCK IN SHARE MODE';
    }
    return null;
  }

  /**
   * #186：LIMIT/OFFSET 只接受非负整数字面量。
   * 通用 parseValue 会把 `2+1` 解析成表达式、把 1.9 当合法数字，
   * 执行层对非 number 直接忽略 → 静默 0 行。这里在解析阶段就拒绝。
   */
  _parseLimitCount(kind) {
    const v = this.parseValue();
    // audit13 A-03：MySQL 风格裸 ? 占位符同样保留为 param 节点；绑定值在参数内联
    // （applyParams）之后随重解析取到非负整数，解析期不再把它当非法整数字面量拒绝。
    if (v && typeof v === 'object' && v.type === 'param') {
      return v;
    }
    // #670：LIMIT/OFFSET 位置允许 PG 风格 $n 绑定占位符（扩展协议 `LIMIT $1 OFFSET $2`），
    // 占位符在参数替换（applyParams 内联）之后才取值；解析期不再把它当非整数字面量拒绝。
    if (typeof v === 'string' && /^\$\d+$/.test(v)) {
      return { type: 'param', index: Number(v.slice(1)), position: this.paramCount++ };
    }
    // #670：扩展协议文本格式参数以字符串下发，内联后 LIMIT/OFFSET 位置得到
    // 纯整数字符串字面量（如 '2'）；按非负整数 coerce，不再当成非数字拒绝。
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
    if (typeof v === 'bigint') {
      // MySQL 手册：LIMIT/OFFSET 上限为 2^64-1（18446744073709551615），
      // 该值语义即「取到结果集末尾」；ORM / mysqldump 生成的 LIMIT 0,<u64max> 必须可用。
      const U64_MAX = (1n << 64n) - 1n;
      if (v < 0n || v > U64_MAX) {
        throw createError('ER_PARSE_ERROR', `${kind} must be a non-negative integer, got ${v}`);
      }
      return Number(v);
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || !Number.isSafeInteger(v)) {
      throw createError('ER_PARSE_ERROR', `${kind} must be a non-negative integer`);
    }
    return v;
  }

  /**
   * 集合运算后缀（#60）：UNION [ALL|DISTINCT] / INTERSECT / EXCEPT。
   * 右侧操作数允许括号化的 SELECT（(SELECT ...)）。
   * 标准 SQL 里组合查询尾部的 ORDER BY / LIMIT / OFFSET 作用于整个结果，
   * 语法上它们先被解析进最右侧 SELECT（#57），这里逐层提升到外层，
   * 否则执行层在 concat 后直接返回，尾部子句被静默丢弃。
   *
   * 单独成方法，供普通 SELECT 与括号化根节点 (SELECT ...) UNION ... 共用。
   */
  parseSetOps(statement) {
    let union = null, intersect = null, except = null;
    let rhsParenthesized = false;
    const rhsOperand = () => {
      const operand = this.parseSetOperand();
      rhsParenthesized = operand.parenthesized;
      return operand.select;
    };
    if (this.isKeyword('UNION')) {
      this.next();
      const all = this.isKeyword('ALL');
      if (all) this.next();
      else if (this.isKeyword('DISTINCT')) this.next();
      union = { all, select: rhsOperand() };
    } else if (this.isKeyword('INTERSECT')) {
      this.next();
      const all = this.isKeyword('ALL');
      if (all) this.next();
      else if (this.isKeyword('DISTINCT')) this.next();
      intersect = { all, select: rhsOperand() };
    } else if (this.isKeyword('EXCEPT')) {
      this.next();
      const all = this.isKeyword('ALL');
      if (all) this.next();
      else if (this.isKeyword('DISTINCT')) this.next();
      except = { all, select: rhsOperand() };
    }
    statement.union = union;
    statement.intersect = intersect;
    statement.except = except;
    // #544：混合运算符链（A UNION B EXCEPT C）在右操作数自己的 parseSelect 里
    // 被吃成 A UNION (B EXCEPT C)。旋转成左结合的运算链，按声明顺序逐个求值。
    const first = union || intersect || except;
    if (first) {
      // #544：先探测链上的运算符种类。只有出现不同运算符（如 UNION … EXCEPT …）
      // 才旋转成左结合链；纯 UNION 链必须保留嵌套 union 结构——递归 CTE 的
      // _evalRecursiveCte 依赖 sel.union 链拆分锚点/递归分支。
      const ops = new Set();
      ops.add(union ? 'UNION' : intersect ? 'INTERSECT' : 'EXCEPT');
      for (let p = first.select; p && (p.union || p.intersect || p.except);) {
        ops.add(p.union ? 'UNION' : p.intersect ? 'INTERSECT' : 'EXCEPT');
        p = (p.union || p.intersect || p.except).select;
      }
      if (ops.size > 1) {
        const chain = [{ op: union ? 'UNION' : intersect ? 'INTERSECT' : 'EXCEPT', all: first.all, select: first.select }];
        let rhs = first.select;
        while (rhs && (rhs.union || rhs.intersect || rhs.except)) {
          const op = rhs.union ? 'UNION' : rhs.intersect ? 'INTERSECT' : 'EXCEPT';
          const next = rhs.union || rhs.intersect || rhs.except;
          chain.push({ op, all: next.all, select: next.select });
          if (rhs.orderBy) { statement.orderBy = rhs.orderBy; rhs.orderBy = null; }
          if (rhs.limit !== null && rhs.limit !== undefined) { statement.limit = rhs.limit; rhs.limit = null; }
          rhs.union = rhs.intersect = rhs.except = null;
          rhs = next.select;
        }
        if (chain.length > 1) statement.setChain = chain;
      }
    }
    // 括号化操作数（#60）内部的 ORDER BY/LIMIT/OFFSET 属于它自己，不能提升；
    // 普通无括号的最右侧 SELECT 上挂的尾部子句才属于整个组合查询（#57）。
    if (!rhsParenthesized) {
      const rhsSel = (union || intersect || except || {}).select;
      if (rhsSel) {
        if (rhsSel.orderBy) { statement.orderBy = rhsSel.orderBy; rhsSel.orderBy = null; }
        if (rhsSel.limit !== null && rhsSel.limit !== undefined) { statement.limit = rhsSel.limit; rhsSel.limit = null; }
        if (rhsSel.offset) { statement.offset = rhsSel.offset; rhsSel.offset = 0; }
      }
    }
    // 括号化操作数会把尾部 ORDER BY/LIMIT/OFFSET 留在括号外（#60）：
    // 此时它们属于整个组合查询，在此直接解析。普通路径下这些子句已被
    // 最右侧 SELECT 消费并提升，不会重复解析。
    if (this.isKeyword('ORDER')) statement.orderBy = this.parseOrderByClause();
    if (this.isKeyword('LIMIT') || this.isKeyword('OFFSET')) {
      const tail = this.parseLimitOffset();
      statement.limit = tail.limit;
      statement.offset = tail.offset;
      statement.limitWithTies = !!tail.ties;
    }
    // FETCH FIRST n ROWS ONLY | WITH TIES（SQL:2008 的 LIMIT 写法）
    if (this.isWord('FETCH')) {
      this.next();
      if (this.isWord('FIRST') || this.isWord('NEXT')) this.next();
      else throw new Error(`Expected FIRST or NEXT after FETCH, got '${this.peek().value}'`);
      const nTok = this.next();
      let n = nTok.type === 'number' ? nTok.value : Number(nTok.value);
      if (typeof n === 'bigint') n = Number(n <= BigInt(Number.MAX_SAFE_INTEGER) ? n : BigInt(Number.MAX_SAFE_INTEGER));
      if (!Number.isFinite(n)) throw new Error(`Expected row count after FETCH FIRST, got '${nTok.value}'`);
      statement.limit = n;
      if (this.isWord('ROW') || this.isWord('ROWS')) this.next();
      if (this.isWord('ONLY')) this.next();
      if (this.isWord('WITH') && this.isWord('TIES', 1)) { this.next(); this.next(); statement.limitWithTies = true; }
    }
    return statement;
  }

  /** 集合运算的操作数：普通 SELECT，或括号化的 SELECT（#60）。 */
  parseSetOperand() {
    if (this.peek().type === 'op' && this.peek().value === '(' && this.isKeyword('SELECT', 1)) {
      this.next();
      const inner = this.parseSelect();
      this.expect('op', ')');
      // A UNION (B) UNION C —— 括号后若仍有集合运算符，继续挂到该操作数上。
      if (this.isKeyword('UNION') || this.isKeyword('INTERSECT') || this.isKeyword('EXCEPT')) {
        this.parseSetOps(inner);
      }
      return { select: inner, parenthesized: true };
    }
    return { select: this.parseSelect(), parenthesized: false };
  }

  parseFrom() {
    const tables = [this.parseFromItem()];
    const joins = [];
    while (true) {
      let type = null;
      let natural = false;
      // #468：NATURAL [INNER|LEFT|RIGHT|FULL] JOIN —— 记录标记，执行层按同名公共列等值连接
      if (this.isWord('NATURAL')) { this.next(); natural = true; }
      if (this.isKeyword('FULL')) {
        this.next();
        if (this.isKeyword('OUTER')) this.next();
        this.expectKeyword('JOIN');
        type = 'full';
      } else if (this.isKeyword('LEFT') || this.isKeyword('RIGHT')) {
        type = this.peek().value.toLowerCase();
        this.next();
        if (this.isKeyword('OUTER')) this.next();
        this.expectKeyword('JOIN');
      } else if (this.isKeyword('INNER') || this.isKeyword('CROSS')) {
        this.next();
        this.expectKeyword('JOIN');
        type = 'inner';
      } else if (this.isWord('STRAIGHT_JOIN')) {
        // audit20 S2-15：MySQL 专有 STRAIGHT_JOIN 语义等价 INNER JOIN（仅强制左→右连接顺序）
        this.next();
        type = 'inner';
      } else if (this.isKeyword('JOIN')) {
        this.next();
        type = 'inner';
      } else if (this.peek().type === 'op' && this.peek().value === ',') {
        this.next();
        type = 'cross';
      } else {
        break;
      }
      const item = this.parseFromItem();
      let on = null;
      let using = null;
      if (this.isKeyword('ON')) { this.next(); on = this.parseBooleanExpr(); }
      else if (this.isKeyword('USING')) { using = this.parseUsingList(); }
      joins.push({ type, item, on, using, natural });
    }
    return { tables, joins };
  }

  parseFromItem() {
    // 集合返回函数（SRF）作为 FROM 表：generate_series(a,b[,step]) / unnest(ARRAY[...])。
    if ((this.peek().type === 'ident' || this.peek().type === 'keyword') &&
        this.peek(1).type === 'op' && this.peek(1).value === '(') {
      const fnTok = this.next();
      const fnName = nameOfToken(fnTok).toLowerCase();
      this.next(); // (
      const args = [];
      if (!(this.peek().type === 'op' && this.peek().value === ')')) {
        for (;;) {
          args.push(this.parseArgExpr());
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      this.expect('op', ')');
      let alias = null;
      if (this.isKeyword('AS')) { this.next(); alias = this.parseAlias(); }
      else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) { alias = this.next().value; }
      return { tableFunction: { name: fnName, args }, alias };
    }
    // VALUES 行构造器派生表：FROM (VALUES ROW(..), ROW(..)) x(a,b) / (VALUES (..),(..)) x(a,b)，
    // 无表数据源；执行层物化成虚拟派生表（与递归 CTE _virtualSource 同路径）。
    const parseValuesRows = () => {
      const rows = [];
      for (;;) {
        if (this.isWord('ROW')) this.next();
        this.expect('op', '(');
        const items = [];
        if (!(this.peek().type === 'op' && this.peek().value === ')')) {
          items.push(this.parseArgExpr());
          while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); items.push(this.parseArgExpr()); }
        }
        this.expect('op', ')');
        rows.push(items);
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
      return rows;
    };
    const parseValuesAliasCols = (rows) => {
      let alias = null;
      if (this.isKeyword('AS')) { this.next(); alias = this.parseAlias(); }
      else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) { alias = this.next().value; }
      if (!alias) alias = '__sub' + (++this.subquerySeq);
      let columnNames = null;
      if (this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        columnNames = [];
        for (;;) {
          const ct = this.next();
          if (!isUsableNameToken(ct)) throw new Error(`Expected column name in derived table alias, got '${ct.value}'`);
          columnNames.push(nameOfToken(ct));
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
        this.expect('op', ')');
      }
      const width = Math.max(0, ...rows.map(r => r.length));
      return { values: { rows, width }, alias, columnNames };
    };
    if (this.peek().type === 'op' && this.peek().value === '(' && this.isKeyword('VALUES', 1)) {
      this.next();
      this.expectKeyword('VALUES');
      const rows = parseValuesRows();
      this.expect('op', ')');
      return parseValuesAliasCols(rows);
    }
    if (this.isKeyword('VALUES')) {
      this.expectKeyword('VALUES');
      const rows = parseValuesRows();
      return parseValuesAliasCols(rows);
    }
    // 子查询: (SELECT ...) [AS] alias [(col, col, ...)]；派生表内也允许以 WITH 起头：
    // FROM (WITH a AS (...) SELECT ...) z —— CTE 作用域限定在该派生表内。
    if (this.peek().type === 'op' && this.peek().value === '(' &&
        (this.isKeyword('SELECT', 1) || this.isKeyword('WITH', 1))) {
      this.next();
      let withNode = null;
      let sub;
      if (this.isKeyword('WITH')) {
        withNode = this.parseWith();
        sub = withNode.statement;
      } else {
        sub = this.parseSelect();
      }
      this.expect('op', ')');
      let alias = null;
      if (this.isKeyword('AS')) { this.next(); alias = this.parseAlias(); }
      else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) { alias = this.next().value; }
      // 标准 SQL 要求 FROM 子查询必须带别名，这里放宽为自动生成，
      // 避免 README 里 SELECT ... FROM (SELECT ...) 这类示例直接报错
      if (!alias) alias = '__sub' + (++this.subquerySeq);
      // 派生表别名后的列重命名清单：(SELECT id, v FROM t) AS z(a, b)，
      // 按位置覆盖内层 SELECT 的输出列名，外层可用 z.a / z.b 引用。
      let columnNames = null;
      if (this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        columnNames = [];
        for (;;) {
          const ct = this.next();
          if (!isUsableNameToken(ct)) throw new Error(`Expected column name in derived table alias, got '${ct.value}'`);
          columnNames.push(nameOfToken(ct));
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
        this.expect('op', ')');
      }
      if (columnNames && sub.columns) {
        sub.columns.forEach((c, i) => { if (columnNames[i]) c.alias = columnNames[i]; });
      }
      // 同时保留内嵌 CTE 的 with 节点：FROM (WITH ... ) z(a,b) 两种能力可共存。
      return { subquery: sub, alias, columnNames, with: withNode };
    }
    const table = this.parseTableName();
    let alias = null;
    // 这里排除的是"未进关键字表、但会跟在表名之后"的子句起始词，
    // 否则 `FROM t FETCH FIRST 10 ROWS ONLY` 会把 FETCH 当成表别名吃掉。
    if (this.isKeyword('AS')) { this.next(); alias = this.parseAlias(); }
    else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) {
      alias = this.next().value;
    }
    // 索引提示：FORCE/USE/IGNORE INDEX|KEY (idx, ...)；引擎无对应索引时按全表扫处理，
    // 提示仅暂存 AST，不影响解析成败。
    const hints = [];
    while (this.isWord('FORCE') || this.isWord('USE') || this.isWord('IGNORE')) {
      const hintType = String(this.next().value).toLowerCase();
      if (!this.isWord('INDEX') && !this.isWord('KEY')) {
        throw createError('ER_PARSE_ERROR', `Expected INDEX or KEY after ${hintType.toUpperCase()}, got '${this.peek().value}'`);
      }
      this.next();
      this.expect('op', '(');
      const idxList = [];
      if (!(this.peek().type === 'op' && this.peek().value === ')')) {
        idxList.push(this.parseTableName());
        while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); idxList.push(this.parseTableName()); }
      }
      this.expect('op', ')');
      hints.push({ type: hintType, indexes: idxList });
    }
    return { table, alias, hints };
  }

  // JOIN ... USING (col, col2)：解析并列等值列名清单，求值阶段按两侧同名列构造 ON 条件。
  parseUsingList() {
    this.expectKeyword('USING');
    this.expect('op', '(');
    const cols = [];
    for (;;) {
      const t = this.next();
      if (!isUsableNameToken(t)) throw new Error(`Expected column name in USING, got '${t.value}'`);
      cols.push(nameOfToken(t));
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.expect('op', ')');
    return cols;
  }

  // audit20 S2-16：独立成句的 VALUES 行构造器 `VALUES (1,'a'), (2,'b')`，
  // 返回行集（列名 column1..columnN），可直接作为查询结果或嵌入 UNION/派生表。
  parseValuesStatement() {
    this.expectKeyword('VALUES');
    const rows = [];
    let width = 0;
    while (true) {
      // 标准可选行构造器关键字：ROW(...) 等价于 (...)。
      if (this.isWord('ROW')) this.next();
      this.expect('op', '(');
      const items = [];
      if (!(this.peek().type === 'op' && this.peek().value === ')')) {
        items.push(this.parseScalar());
        while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); items.push(this.parseScalar()); }
      }
      this.expect('op', ')');
      rows.push(items);
      width = Math.max(width, items.length);
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.optionalTailSemicolon();
    return { type: 'values', rows, width };
  }

  // UPDATE/DELETE ... JOIN ... ON 链：与 SELECT FROM 的 JOIN 分支同构，供多表关联写复用。
  _parseJoinList() {
    const joins = [];
    for (;;) {
      let type = 'inner';
      if (this.isKeyword('LEFT') || this.isKeyword('RIGHT')) {
        type = this.peek().value.toLowerCase();
        this.next();
        if (this.isKeyword('OUTER')) this.next();
        this.expectKeyword('JOIN');
      } else if (this.isKeyword('INNER') || this.isKeyword('CROSS')) {
        this.next();
        this.expectKeyword('JOIN');
      } else if (this.isWord('STRAIGHT_JOIN')) {
        // audit20 S2-15：MySQL 专有 STRAIGHT_JOIN，等价 INNER JOIN
        this.next();
      } else if (this.isKeyword('JOIN')) {
        this.next();
      } else {
        break;
      }
      const item = this.parseFromItem();
      let on = null;
      let using = null;
      if (this.isKeyword('ON')) { this.next(); on = this.parseBooleanExpr(); }
      else if (this.isKeyword('USING')) { using = this.parseUsingList(); }
      joins.push({ type, item, on, using });
    }
    return joins;
  }

  parseAlias() {
    const t = this.next();
    if (t.type !== 'ident' && t.type !== 'keyword') throw new Error(`Expected alias, got '${t.value}'`);
    // 用原样拼写：别名的 value 会被词法层大写（AS avg → 'AVG'），
    // 而 ORDER BY avg / GROUP BY avg 引用时用的是原样拼写，两边必须一致，
    // 否则按别名排序会静默失效。
    return nameOfToken(t);
  }

  parseOptionalAlias() {
    if (this.isKeyword('AS')) { this.next(); return this.parseAlias(); }
    if (this.peek().type === 'ident') return this.parseAlias();
    return null;
  }

  parseColumnRef() {
    const t = this.next();
    if (!isUsableNameToken(t)) throw new Error(`Expected column name, got '${t.value}'`);
    if (this.peek().type === 'op' && this.peek().value === '.') {
      this.next();
      const col = this.next();
      if (!isUsableNameToken(col)) throw new Error(`Expected column name after '.', got '${col.value}'`);
      return nameOfToken(t) + '.' + nameOfToken(col);
    }
    return nameOfToken(t);
  }

  parseUpdate() {
    this.expectKeyword('UPDATE');
    const table = this.parseTableName();
    let alias = null;
    if (this.isKeyword('AS')) { this.next(); alias = this.parseAlias(); }
    else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) {
      alias = this.next().value;
    }
    // audit20 S2-03：MySQL 多表 UPDATE 逗号清单 `UPDATE t, s SET ...`
    // 等价于隐式内连接；后续 ON 条件由 WHERE 给出。
    const joins = [];
    while (this.peek().type === 'op' && this.peek().value === ',') {
      this.next();
      const jTable = this.parseTableName();
      let jAlias = null;
      if (this.isKeyword('AS')) { this.next(); jAlias = this.parseAlias(); }
      else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) {
        jAlias = this.next().value;
      }
      joins.push({ type: 'inner', item: { table: jTable, alias: jAlias }, on: null, using: null });
    }
    // UPDATE ... JOIN ... ON ... SET ...（MySQL 多表关联更新）
    const explicitJoins = this._parseJoinList();
    joins.push(...explicitJoins);
    this.expectKeyword('SET');
    const assignments = [];
    while (true) {
      // audit20 S2-13：ANSI/PG/SQL Server 行目标多列赋值 `SET (id,a)=(1,11)`，
      // 右侧行值按位置拆解为逐列赋值。
      if (this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        const cols = [this.parseColumnRef()];
        while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); cols.push(this.parseColumnRef()); }
        this.expect('op', ')');
        this.expect('op', '=');
        let rightRow;
        if (this.peek().type === 'op' && this.peek().value === '(') {
          this.next();
          // 右侧行值子查询：SET (a,b) = (SELECT x, y ...)，按位置拆解为逐列赋值。
          if (this.peek().type === 'keyword' && (this.peek().value === 'SELECT' || this.peek().value === 'WITH')) {
            let withNode = null;
            let sub;
            if (this.isKeyword('WITH')) { withNode = this.parseWith(); sub = withNode.statement; }
            else sub = this.parseSelect();
            this.expect('op', ')');
            const rowSub = { type: 'rowSubquery', select: sub, with: withNode };
            rightRow = cols.map((_, i) => Object.assign({ index: i }, rowSub));
          } else {
            rightRow = [this.parseScalar()];
            while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); rightRow.push(this.parseScalar()); }
            this.expect('op', ')');
          }
        } else {
          rightRow = [this.parseScalar()];
        }
        if (rightRow.length !== cols.length) {
          throw createError('ER_PARSE_ERROR', `Expected ${cols.length} values in row assignment, got ${rightRow.length}`);
        }
        for (let i = 0; i < cols.length; i++) assignments.push([cols[i], rightRow[i]]);
      } else {
        const col = this.parseColumnRef();
        this.expect('op', '=');
        // #249：SET col = DEFAULT —— 解析层此前把 DEFAULT 当成列名
        // （{ type:'column', name:'DEFAULT' }），执行时找不到该列 → 写 NULL。
        // 这里显式识别关键字，产出 { _default: true } 标记。
        if (this.peek().type === 'keyword' && this.peek().value === 'DEFAULT') {
          this.next();
          assignments.push([col, { _default: true }]);
        } else {
          assignments.push([col, this.parseScalar()]);
        }
      }
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    let where = null;
    if (this.isKeyword('WHERE')) { this.next(); where = this.parseBooleanExpr(); }
    // audit17 U1-12：无 WHERE 的告警不再在解析阶段直接打 stderr —— 此句可能随后被安全策略
    // 拦截，提前打印「将修改全表」与拒绝结果矛盾。放行路径由 executeSQL 写进 result.warnings /
    // session.warnings，供 MySQL 协议与 SHOW WARNINGS 回传客户端。
    // UPDATE ... ORDER BY ... LIMIT n（与 DELETE 对称；按排序后的前 n 行更新）
    let orderBy = null, limit = null;
    if (this.isKeyword('ORDER')) {
      this.next(); this.expectKeyword('BY');
      orderBy = [];
      for (;;) {
        const col = this.parseColumnRef();
        let dir = 'asc';
        if (this.isKeyword('ASC')) this.next();
        else if (this.isKeyword('DESC')) { this.next(); dir = 'desc'; }
        orderBy.push({ column: col, dir });
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
    }
    if (this.isKeyword('LIMIT')) {
      this.next();
      limit = this._parseLimitCount('LIMIT');
    }
    const returning = this.parseOptionalReturning();
    this.optionalTailSemicolon();
    return { type: 'update', table, alias, joins, assignments, where, orderBy, limit, returning };
  }

  parseDelete() {
    this.expectKeyword('DELETE');
    // MySQL 多表删除：DELETE [别名] FROM 表 [别名] [JOIN ... ON ...]
    let targetAlias = null;
    if (!(this.peek().type === 'keyword' && this.peek().value === 'FROM')) {
      const t = this.next();
      if (t.type === 'ident' || t.type === 'keyword') targetAlias = nameOfToken(t);
    }
    this.expectKeyword('FROM');
    const table = this.parseTableName();
    let alias = null;
    if (this.isKeyword('AS')) { this.next(); alias = this.parseAlias(); }
    else if (this.peek().type === 'ident' && !NOT_ALIAS_WORDS.some(w => this.isWord(w))) {
      alias = this.next().value;
    }
    const joins = this._parseJoinList();
    // ANSI/PG 多源删除：DELETE FROM t USING t [JOIN|, u ON ...] —— USING 引导连接源清单，
    // 目标表仍是 FROM 后那张；清单开头重复出现的目标表本身并入时剔除。
    if (this.isKeyword('USING')) {
      this.next();
      const usingSources = [this.parseFromItem()];
      while (this.peek().type === 'op' && this.peek().value === ',') {
        this.next();
        usingSources.push(this.parseFromItem());
      }
      const restJoins = this._parseJoinList();
      const extra = usingSources.filter(it => String(it.table || '').toLowerCase() !== String(table).toLowerCase());
      for (const it of extra) joins.push({ type: 'inner', item: it, on: null, using: null });
      joins.push(...restJoins);
    }
    let where = null;
    if (this.isKeyword('WHERE')) { this.next(); where = this.parseBooleanExpr(); }
    let orderBy = null, limit = null;
    if (this.isKeyword('ORDER')) {
      this.next(); this.expectKeyword('BY');
      orderBy = [];
      for (;;) {
        const col = this.parseColumnRef();
        let dir = 'asc';
        if (this.isKeyword('ASC')) this.next();
        else if (this.isKeyword('DESC')) { this.next(); dir = 'desc'; }
        orderBy.push({ column: col, dir });
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
    }
    if (this.isKeyword('LIMIT')) {
      this.next();
      limit = this._parseLimitCount('LIMIT');
    }
    const returning = this.parseOptionalReturning();
    this.optionalTailSemicolon();
    return { type: 'delete', table, alias, targetAlias, joins, where, orderBy, limit, returning };
  }

  /** RENAME TABLE old TO new [, old2 TO new2 ...] —— MySQL 独立改名语句（可多表原子改名）。 */
  parseRenameTable() {
    this.expectKeyword('RENAME');
    if (this.isKeyword('TABLE')) this.next();
    const renames = [];
    for (;;) {
      const from = this.parseTableName();
      if (this.isKeyword('TO') || this.isKeyword('AS')) this.next();
      const to = this.parseTableName();
      renames.push({ from, to });
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.optionalTailSemicolon();
    return { type: 'renameTable', renames };
  }

  parseDropTable() {
    this.expectKeyword('DROP');
    this.expectKeyword('TABLE');
    let ifExists = false;
    if (this.isKeyword('IF')) {
      this.expectKeyword('IF'); this.expectKeyword('EXISTS'); ifExists = true;
    }
    const tables = [this.parseTableName()];
    while (this.peek().type === 'op' && this.peek().value === ',') {
      this.next();
      tables.push(this.parseTableName());
    }
    this.optionalTailSemicolon();
    // table 保留首个表名，兼容既有读取方；tables 为完整清单。
    return { type: 'dropTable', table: tables[0], tables, ifExists };
  }

  parseCreateDatabase() {
    this.expectKeyword('CREATE');
    this.expectKeyword('DATABASE');
    let ifNotExists = false;
    if (this.isKeyword('IF')) {
      this.expectKeyword('IF'); this.expectKeyword('NOT'); this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const name = this.parseTableName();
    this.optionalTailSemicolon();
    return { type: 'createDatabase', database: name, ifNotExists };
  }

  parseDropDatabase() {
    this.expectKeyword('DROP');
    this.expectKeyword('DATABASE');
    let ifExists = false;
    if (this.isKeyword('IF')) {
      this.expectKeyword('IF'); this.expectKeyword('EXISTS'); ifExists = true;
    }
    const name = this.parseTableName();
    this.optionalTailSemicolon();
    return { type: 'dropDatabase', database: name, ifExists };
  }

  _skipAlterTail() {
    while (!(this.peek().type === 'eof' || this.peek().value === ';')) {
      if (this.peek().type === 'op' && this.peek().value === ',') return;
      if (this.peek().type === 'keyword' && ['ADD', 'DROP', 'MODIFY', 'CHANGE', 'RENAME', 'ENGINE', 'CONVERT', 'DEFAULT'].includes(this.peek().value)) return;
      this.next();
    }
  }

  // 跳过 ALTER TABLE 的表选项 / 并发提示子句（ALGORITHM=..、LOCK=.. 等），
  // 吞掉 '=' 与取值，停在逗号 / 分号 / eof，交由循环尾部分号/逗号判断。
  _skipAlterOption() {
    if (this.peek().type === 'op' && this.peek().value === '=') this.next();
    while (!(this.peek().type === 'eof' || this.peek().value === ';' ||
             (this.peek().type === 'op' && this.peek().value === ','))) {
      this.next();
    }
  }

  _skipFirstAfter() {
    if (this.isKeyword('FIRST')) { this.next(); return; }
    if (this.isKeyword('AFTER')) { this.next(); if (this.peek().type === 'ident') this.next(); }
  }

  _parseIndexColumns() {
    this.expect('op', '(');
    const columns = [];
    for (;;) {
      const col = this.parseTableName();
      if (this.isKeyword('ASC') || this.isKeyword('DESC')) this.next();
      columns.push(col);
      if (this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.expect('op', ')');
    this._assertNoRepeatedKeyColumns(columns);
    return columns;
  }

  /** 索引/键列清单内不得把同一列重复写两遍（如 uk(a,a)）；重复按 1072 口径拒绝。 */
  _assertNoRepeatedKeyColumns(columns) {
    const seen = new Set();
    for (const col of columns || []) {
      const k = String(col).toLowerCase();
      if (seen.has(k)) throw createError('ER_KEY_COLUMN_DOES_NOT_EXIST', col);
      seen.add(k);
    }
  }

  parseAlter() {
    this.expectKeyword('ALTER');
    this.expectKeyword('TABLE');
    const name = this.parseTableName();
    const ops = [];
    for (;;) {
      const t = this.next();
      const upperTok = String(t.value || '').toUpperCase();
      // 表选项 / 并发提示子句：AUTO_INCREMENT=N（重置自增序列）、ALGORITHM=..、LOCK=..
      // 不属于列/约束操作，识别登记或直接跳过，不能让整句落进 default 被 1064 拒绝。
      let optionHandled = false;
      if (upperTok === 'AUTO_INCREMENT') {
        if (this.peek().type === 'op' && this.peek().value === '=') this.next();
        const lit = this.peek();
        let n = 0;
        if (lit.type === 'number' || lit.type === 'string') n = Number(this.next().value);
        else n = Number(this.parseValue());
        ops.push({ op: 'setAutoIncrement', value: Number.isNaN(n) ? 0 : n });
        optionHandled = true;
      } else if (upperTok === 'ALGORITHM' || upperTok === 'LOCK') {
        this._skipAlterOption();
        optionHandled = true;
      }
      if (!optionHandled) {
      if (t.type !== 'keyword') throw new Error(`Expected ALTER operation, got '${t.value}'`);
      switch (t.value) {
        case 'ADD': {
          if (this.isKeyword('COLUMN')) this.next();
          if (this.isKeyword('INDEX') || this.isKeyword('KEY') || this.isKeyword('UNIQUE') || this.isKeyword('FULLTEXT') || this.isKeyword('SPATIAL')) {
            const unique = this.isKeyword('UNIQUE');
            if (unique || this.isKeyword('FULLTEXT') || this.isKeyword('SPATIAL')) this.next();
            if (this.isKeyword('INDEX') || this.isKeyword('KEY')) this.next();
            let indexName = null;
            if (this.peek().type === 'ident') indexName = this.parseTableName();
            if (this.isKeyword('USING')) { this.next(); this.next(); }
            const columns = this._parseIndexColumns();
            ops.push({ op: 'addIndex', columns, unique, name: indexName });
          } else if (this.isKeyword('PRIMARY')) {
            this.expectKeyword('PRIMARY'); this.expectKeyword('KEY');
            if (this.peek().type === 'op' && this.peek().value === '(') {
              const columns = this._parseIndexColumns();
              ops.push({ op: 'addPrimary', columns });
            }
          } else if (this.isKeyword('CONSTRAINT')) {
            this.next();
            let constraintName = null;
            if (this.peek().type === 'ident') constraintName = this.next().value;
            if (this.isKeyword('UNIQUE')) { this.next(); }
            if (this.isKeyword('INDEX') || this.isKeyword('KEY')) { this.next(); if (this.peek().type === 'ident') this.next(); }
            if (this.isKeyword('PRIMARY')) {
              this.expectKeyword('PRIMARY'); this.expectKeyword('KEY');
              const columns = this._parseIndexColumns();
              ops.push({ op: 'addPrimary', name: constraintName, columns });
            } else if (this.isWord('CHECK')) {
              this.next();
              const cond = this._parseCheckCondition();
              ops.push({ op: 'addCheck', name: constraintName, ast: cond.ast, sql: cond.sql });
            } else if (this.isKeyword('FOREIGN')) {
              this.expectKeyword('FOREIGN'); this.expectKeyword('KEY');
              const columns = this._parseIndexColumns();
              this.expectKeyword('REFERENCES');
              const refTable = this.parseTableName();
              const refCols = this._parseIndexColumns();
              let onDelete = 'restrict', onUpdate = 'restrict';
              while (this.isKeyword('ON')) {
                this.next();
                const which = String(this.next().value).toUpperCase();
                const action = this._parseFKAction();
                if (which === 'DELETE') onDelete = action;
                else if (which === 'UPDATE') onUpdate = action;
              }
              this._skipAlterTail();
              ops.push({ op: 'addForeign', name: constraintName, columns, refTable, refCols, onDelete, onUpdate });
            } else {
              const columns = this._parseIndexColumns();
              ops.push({ op: 'addIndex', columns, unique: true });
            }
          } else {
            const column = this.parseTableName();
            const def = this.parseColumnDef();
            // audit16 A-10：捕获 AFTER <col> / FIRST 位置子句（此前被词法跳过、位置丢弃）
            let position = null;
            if (this.isKeyword('FIRST')) {
              this.next();
              position = 'first';
            } else if (this.isKeyword('AFTER')) {
              this.next();
              const after = this.peek().type === 'ident' ? this.next().value : null;
              position = { after };
            }
            ops.push({ op: 'addColumn', column, def, position });
          }
          break;
        }
        case 'DROP': {
          if (this.isKeyword('COLUMN')) this.next();
          if (this.isWord('CHECK') || this.isWord('CONSTRAINT')) {
            // ALTER TABLE t DROP CHECK <name> / DROP CONSTRAINT <name>：按名摘除约束。
            this.next();
            const nameTok = this.peek();
            const name = (nameTok.type === 'ident' || nameTok.type === 'keyword') ? this.next().value : null;
            ops.push({ op: 'dropCheck', name });
            break;
          }
          if (this.isKeyword('PRIMARY')) { this.expectKeyword('PRIMARY'); this.expectKeyword('KEY'); ops.push({ op: 'dropPrimary' }); break; }
          if (this.isKeyword('FOREIGN')) {
            // 与 DROP INDEX 分开标记：两者都要名字，但执行器要给出不同的报错
            this.next(); this.expectKeyword('KEY');
            const fkName = this.peek().type === 'ident' ? this.next().value : null;
            ops.push({ op: 'dropForeign', name: fkName });
            break;
          }
          if (this.isKeyword('INDEX') || this.isKeyword('KEY')) {
            // 名字必须留下来 —— 此前只是 next() 跳过、丢弃，
            // 执行器拿到 name=undefined 就无从知道删哪个索引。
            this.next();
            const idxName = this.peek().type === 'ident' ? this.next().value : null;
            ops.push({ op: 'dropIndex', name: idxName });
            break;
          }
          const column = this.parseTableName();
          ops.push({ op: 'dropColumn', column });
          break;
        }
        case 'ALTER': {
          // ALTER TABLE t ALTER COLUMN col SET DEFAULT expr / DROP DEFAULT：改写列默认值。
          if (this.isKeyword('COLUMN')) this.next();
          const column = this.parseTableName();
          if (this.isKeyword('SET')) {
            this.next();
            this.expectKeyword('DEFAULT');
            const value = this.parseValue();
            ops.push({ op: 'setDefault', column, default: value });
          } else if (this.isKeyword('DROP')) {
            this.next();
            this.expectKeyword('DEFAULT');
            ops.push({ op: 'dropDefault', column });
          } else {
            throw new Error(`Expected SET DEFAULT or DROP DEFAULT after ALTER COLUMN '${column}'`);
          }
          break;
        }
        case 'MODIFY':
        case 'CHANGE': {
          if (this.isKeyword('COLUMN')) this.next();
          const column = this.parseTableName();
          let newColumn = column;
          if (t.value === 'CHANGE') newColumn = this.parseTableName();
          const def = this.parseColumnDef();
          this._skipFirstAfter();
          ops.push({ op: t.value === 'CHANGE' ? 'changeColumn' : 'modifyColumn', column, newColumn, def });
          break;
        }
        case 'RENAME': {
          // RENAME COLUMN old TO new —— SQL 标准写法。
          // 此前这里不区分，直接把 COLUMN 当新表名去解析，
          // 于是报 "Expected table name, got 'COLUMN'"。
          if (this.isKeyword('COLUMN')) {
            this.next();
            const oldColumn = this.parseTableName();
            if (this.isKeyword('TO') || this.isKeyword('AS')) this.next();
            else throw new Error(`Expected TO after '${oldColumn}', got '${this.peek().value}'`);
            const newColumn = this.parseTableName();
            ops.push({ op: 'renameColumn', column: oldColumn, newColumn });
            break;
          }
          // MySQL 的 RENAME INDEX/KEY 没实现 —— 明确报错，
          // 不要落进 default 变成「返回成功但什么都没做」。
          if (this.isKeyword('INDEX') || this.isKeyword('KEY')) {
            throw new Error(
              `ALTER TABLE ... RENAME INDEX is not supported. ` +
              `Use DROP INDEX followed by CREATE INDEX instead.`
            );
          }
          // RENAME TO new / RENAME AS new
          if (this.isKeyword('TO') || this.isKeyword('AS')) this.next();
          const newName = this.parseTableName();
          ops.push({ op: 'rename', newName });
          break;
        }
        default:
          this._skipAlterTail();
          break;
      }
      }
      if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
      break;
    }
    this.optionalTailSemicolon();
    return { type: 'alterTable', name, ops };
  }

  parseShow() {
    this.expectKeyword('SHOW');
    if (this.isKeyword('TABLES')) {
      this.next();
      let database = null;
      if (this.isKeyword('FROM')) { this.next(); database = this.parseTableName(); }
      let like = null;
      if (this.isKeyword('LIKE')) { this.next(); like = this.parseValue(); }
      this.optionalTailSemicolon();
      return { type: 'showTables', database, like };
    }
    if (this.isKeyword('DATABASES')) { this.next(); this.optionalTailSemicolon(); return { type: 'showDatabases' }; }
    if (this.isWord('PROCESSLIST')) {
      this.next();
      this.optionalTailSemicolon();
      return { type: 'showProcesslist' };
    }
    if (this.isWord('TABLE') && this.isWord('STATUS', 1)) {
      this.next(); this.next();
      let database = null;
      if (this.isKeyword('FROM') || this.isWord('IN')) { this.next(); database = this.parseTableName(); }
      this.optionalTailSemicolon();
      return { type: 'showTableStatus', database };
    }
    if (this.isWord('ENGINE') || this.isWord('ENGINES')) {
      this.next();
      let engineName = null;
      if (this.peek().type === 'ident' || this.peek().type === 'keyword') {
        if (!this.isWord('STATUS')) engineName = this.next().value;
      }
      if (this.isWord('INNODB')) this.next();
      if (this.isWord('STATUS')) this.next();
      this.optionalTailSemicolon();
      return { type: 'showEngineStatus', engineName };
    }
      if (this.isWord('PRIVILEGES')) {
        this.next();
        this.optionalTailSemicolon();
        return { type: 'privileges' };
      }
      let full = false;
      if (this.isWord('FULL')) { this.next(); full = true; }
    if (this.isWord('COLUMNS')) {
      this.next();
      if (!(this.isKeyword('FROM') || this.isWord('IN'))) throw new Error("Expected FROM after SHOW COLUMNS");
      this.next();
      let table = this.parseTableName();
      if (table.includes('.')) table = table.slice(table.lastIndexOf('.') + 1);
      let like = null;
      if (this.isKeyword('LIKE')) { this.next(); like = this.parseValue(); }
      this.optionalTailSemicolon();
      return { type: 'showColumns', table, like, full };
    }
    if (this.isWord('INDEX') || this.isWord('INDEXES') || this.isWord('KEYS')) {
      this.next();
      if (!(this.isKeyword('FROM') || this.isWord('IN'))) throw new Error("Expected FROM after SHOW INDEX");
      this.next();
      let table = this.parseTableName();
      if (table.includes('.')) table = table.slice(table.lastIndexOf('.') + 1);
      let like = null;
      if (this.isKeyword('LIKE')) { this.next(); like = this.parseValue(); }
      this.optionalTailSemicolon();
      return { type: 'showIndex', table, like, full };
    }
    if (this.isKeyword('CREATE')) {
      this.next();
      if (this.isKeyword('TABLE')) {
        this.next();
        let table = this.parseTableName();
        if (table.includes('.')) table = table.slice(table.lastIndexOf('.') + 1);
        this.optionalTailSemicolon();
        return { type: 'showCreateTable', table };
      }
      // A22-S15-13：SHOW CREATE DATABASE / SCHEMA / USER 必须按对象类型分派，
      // 不能一律 expectKeyword('TABLE') 抛 "Expected TABLE but got 'DATABASE'/'USER'"。
      if (this.isKeyword('DATABASE') || this.isWord('SCHEMA')) {
        this.next();
        const dbTok = this.next();
        const database = dbTok ? nameOfToken(dbTok) : '';
        this.optionalTailSemicolon();
        return { type: 'showCreateDatabase', database };
      }
      if (this.isWord('USER')) {
        this.next();
        const uTok = this.next();
        if (!uTok || (uTok.type !== 'ident' && uTok.type !== 'string' && uTok.type !== 'keyword')) {
          throw new Error(`Expected user name after SHOW CREATE USER, got '${uTok && uTok.value}'`);
        }
        let host = '%';
        // 词法器会吃掉 'u'@'h' 中间的 @，紧邻的第二个 token 视为主机名（与 SHOW GRANTS 同口径）。
        if (this.peek().type === 'string' || (this.peek().type === 'ident' && this.peek().value !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ';'))) {
          host = this.next().value;
        }
        this.optionalTailSemicolon();
        return { type: 'showCreateUser', user: `${uTok.value}@${host}` };
      }
      throw new Error(`Expected TABLE, DATABASE or USER after SHOW CREATE, got '${this.peek().value}'`);
    }
    if (this.isWord('SESSION') || this.isWord('GLOBAL')) {
      this.next();
    }
    if (this.isWord('VARIABLES')) {
      this.next();
      let like = null;
      let where = null;
      if (this.isKeyword('LIKE')) { this.next(); like = this.parseValue(); }
      if (this.isKeyword('WHERE')) { this.next(); where = this.parseExpr(); }
      this.optionalTailSemicolon();
      return { type: 'showVariables', like, where };
    }
    if (this.isWord('STATUS')) {
      this.next();
      let like = null;
      if (this.isKeyword('LIKE')) { this.next(); like = this.parseValue(); }
      this.optionalTailSemicolon();
      return { type: 'showStatus', like };
    }
    if (this.isWord('GRANTS')) {
      this.next();
      let user = null;
      // SHOW GRANTS [FOR user | FOR CURRENT_USER[()] | FOR 'user'@'host']
      if (this.isWord('FOR')) {
        this.next();
        if (this.isWord('CURRENT_USER')) {
          this.next();
          if (this.peek().type === 'op' && this.peek().value === '(') {
            this.next();
            if (this.peek().type === 'op' && this.peek().value === ')') this.next();
          }
          user = 'CURRENT_USER';
        } else {
          const uTok = this.next();
          if (!uTok || (uTok.type !== 'ident' && uTok.type !== 'string' && uTok.type !== 'keyword')) {
            throw new Error(`Expected user name after SHOW GRANTS FOR, got '${uTok && uTok.value}'`);
          }
          let host = '%';
          // 词法器会吃掉 'u'@'h' 中间的 @，所以紧邻的第二个 token 视为主机名
          if (this.peek().type === 'string' || (this.peek().type === 'ident' && this.peek().value !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ';'))) {
            const hTok = this.next();
            if (hTok && (hTok.type === 'string' || hTok.type === 'ident')) host = hTok.value;
          }
          user = `${uTok.value}@${host}`;
        }
      }
      this.optionalTailSemicolon();
      return { type: 'showGrants', user };
    }
    if (this.isWord('WARNINGS') || this.isWord('ERRORS')) {
      this.next();
      this.optionalTailSemicolon();
      return { type: 'showWarnings' };
    }
    throw new Error('Unsupported SHOW statement');
  }

  parseSet() {
    this.expectKeyword('SET');
    const parts = [];
    while (!(this.peek().type === 'eof' || (this.peek().type === 'op' && this.peek().value === ';'))) {
      parts.push(this.next().value);
    }
    this.optionalTailSemicolon();
    let raw = parts.join(' ');
    // 剥离 SESSION / GLOBAL / PERSIST / PERSIST_ONLY 作用域前缀，避免首个
    // 作用域关键字被当成变量名写进伪 sysvar（autocommit 因此不切换）。
    raw = raw.replace(/^\s*(SESSION|GLOBAL|PERSIST|PERSIST_ONLY)\s+/i, '');
    return { type: 'set', raw };
  }

  parseDescribe() {
    this.next();
    const table = this.parseTableName();
    this.optionalTailSemicolon();
    return { type: 'describe', table };
  }

  parseUse() {
    this.expectKeyword('USE');
    const db = this.parseTableName();
    this.optionalTailSemicolon();
    return { type: 'use', database: db };
  }

  parsePragma() {
    this.expectKeyword('PRAGMA');
    let name = '';
    const first = this.next();
    if (first.type !== 'ident' && first.type !== 'keyword') throw new Error(`Expected pragma name, got '${first.value}'`);
    name = first.value;
    // pragma 名可能带 db. 前缀: PRAGMA main.table_info(users)
    if (this.peek().type === 'op' && this.peek().value === '.') {
      this.next();
      const second = this.next();
      if (second.type !== 'ident' && second.type !== 'keyword') throw new Error(`Expected pragma name after '.', got '${second.value}'`);
      name = first.value + '.' + second.value;
    }
    let arg = null;
    if (this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      const a = this.next();
      if (a.type !== 'op' && a.type !== 'eof') arg = a.value;
      if (this.peek().type === 'op' && this.peek().value === ')') this.next();
    } else if (this.peek().type === 'op' && this.peek().value === '=') {
      this.next();
      const v = this.next();
      if (v.type === 'number' || v.type === 'ident' || v.type === 'keyword' || v.type === 'string') arg = v.value;
    } else if (this.peek().type !== 'eof' && !(this.peek().type === 'op' && this.peek().value === ';')) {
      const v = this.next();
      if (v.type === 'number' || v.type === 'ident' || v.type === 'keyword') arg = v.value;
    }
    this.optionalTailSemicolon();
    return { type: 'pragma', name, arg };
  }

  optionalTailSemicolon() {
    if (this.peek().type === 'op' && this.peek().value === ';') this.next();
  }

  parseExpr() {
    return this.parseOr();
  }

  /**
   * 布尔上下文表达式（WHERE / HAVING / ON 条件）。
   * 与 parseExpr 相同，但允许「裸布尔谓词」：
   *   WHERE 1 / WHERE col / WHERE NULL / WHERE NULL AND b = 1
   * 此时 parseComparison 在找不到比较运算符时把左侧表达式直接作为布尔值返回。
   */
  parseBooleanExpr() {
    this.barePredicateDepth = (this.barePredicateDepth || 0) + 1;
    try {
      return this.parseExpr();
    } finally {
      this.barePredicateDepth--;
    }
  }

  /**
   * 函数实参用的表达式：与 parseExpr 相同，但叶子允许是"裸操作数"。
   * 例如 IF(1 > 0, 'y', 'n') 的第一个参数是完整比较表达式，
   * 而 IF(age, 'y', 'n') 这种裸列名也必须能解析。
   */
  parseArgExpr() {
    this.bareExprDepth = (this.bareExprDepth || 0) + 1;
    try {
      return this.parseOr();
    } finally {
      this.bareExprDepth--;
    }
  }

  // 位运算优先级（低 → 高）：|  <  ^  <  &  <  << >>  <  加减  <  乘除模
  parseBitwise() {
    let node = this.parseBitXor();
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && t.value === '|') { this.next(); node = { type: 'arith', op: '|', left: node, right: this.parseBitXor() }; continue; }
      break;
    }
    return node;
  }

  parseBitXor() {
    let node = this.parseBitAnd();
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && t.value === '^') { this.next(); node = { type: 'arith', op: '^', left: node, right: this.parseBitAnd() }; continue; }
      break;
    }
    return node;
  }

  parseBitAnd() {
    let node = this.parseShift();
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && t.value === '&') { this.next(); node = { type: 'arith', op: '&', left: node, right: this.parseShift() }; continue; }
      break;
    }
    return node;
  }

  parseShift() {
    let node = this.parseAdditive();
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && (t.value === '<<' || t.value === '>>')) {
        this.next();
        node = { type: 'arith', op: t.value, left: node, right: this.parseAdditive() };
        continue;
      }
      break;
    }
    return node;
  }

  parseOr() {
    let left = this.parseXor();
    for (;;) {
      // PG 方言下 `||` 是字符串拼接运算符（在 parseAdditive 里按 concat 节点解析）；MySQL 方言下是 OR 别名。
      const isOr = this.isKeyword('OR') ||
        (this.dialect !== 'pg' && this.peek().type === 'op' && this.peek().value === '||');
      if (!isOr) break;
      this.next();
      const right = this.parseXor();
      left = { type: 'or', left, right };
    }
    return left;
  }

  // 逻辑异或 XOR（MySQL 优先级：OR < XOR < AND）
  parseXor() {
    let left = this.parseAnd();
    while (this.isWord('XOR')) {
      this.next();
      const right = this.parseAnd();
      left = { type: 'xor', left, right };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseNot();
    for (;;) {
      const isAnd = this.isKeyword('AND') || (this.peek().type === 'op' && this.peek().value === '&&');
      if (!isAnd) break;
      this.next();
      const right = this.parseNot();
      left = { type: 'and', left, right };
    }
    return left;
  }

  parseNot() {
    // '!' 逻辑非（MySQL 语义）：'!' 与 NOT 等价，而 '!=' / '!~' / '!~*' 已在
    // tokenize 的多字符分支处理，走到这里的裸 '!' 一定是逻辑非。
    if (this.peek().type === 'op' && this.peek().value === '!') {
      this.next();
      const inner = this.parseNot();
      if (inner && inner.type === 'exists') { inner.not = !inner.not; return inner; }
      return { type: 'not', expr: inner };
    }
    if (this.isKeyword('NOT')) {
      this.next();
      const inner = this.parseNot();
      // NOT EXISTS (...) 折叠成 exists.not，而不是包一层 not —— 语义等价且便于执行层物化
      if (inner && inner.type === 'exists') { inner.not = !inner.not; return inner; }
      return { type: 'not', expr: inner };
    }
    // 括号分组 —— 但 `(SELECT ...)` 是标量子查询，不能当分组吃掉
    const isSubqueryParen = this.peek().type === 'op' && this.peek().value === '(' &&
      this.peek(1) && this.peek(1).type === 'keyword' && this.peek(1).value === 'SELECT';
    if (!isSubqueryParen && this.peek().type === 'op' && this.peek().value === '(') {
      this.next();
      // 括号分组 —— 但 `(SELECT ...)` 是标量子查询，不能当分组吃掉
      // 此处不能用 parseExpr()：它一路走到 parseComparison，
      // 而内层看不到 ')' 会抛 "Expected comparison operator, got ')'"。
      // 用 bareExprDepth>0 的 parseArgExpr 走同一套优先级，但允许裸操作数收尾。
      this.bareExprDepth = (this.bareExprDepth || 0) + 1;
      let first;
      try {
        first = this.parseOr();
      } finally {
        this.bareExprDepth--;
      }
      // 行值构造器：(a, b) —— 首项后是顶层逗号即解析为元组，尾随比较运算符交 parseComparison。
      if (this.peek().type === 'op' && this.peek().value === ',') {
        const items = [first];
        while (this.peek().type === 'op' && this.peek().value === ',') {
          this.next();
          this.bareExprDepth = (this.bareExprDepth || 0) + 1;
          let it;
          try { it = this.parseOr(); } finally { this.bareExprDepth--; }
          items.push(it);
        }
        this.expect('op', ')');
        const tuple = { type: 'tuple', items };
        const nx = this.peek();
        const isCmp = nx.type === 'op' &&
          ['=', '!=', '<>', '<', '<=', '>', '>=', '<=>', '@>', '<@'].includes(nx.value);
        const isCondKw = nx.type === 'keyword' &&
          ['IN', 'LIKE', 'ILIKE', 'IS', 'BETWEEN', 'REGEXP', 'RLIKE', 'NOT'].includes(nx.value);
        return (isCmp || isCondKw) ? this.parseComparison(tuple) : tuple;
      }
      let left = first;
      this.expect('op', ')');
      // 括号表达式后的后缀运算符（PG `(1)::INT`、`('x')::TEXT`、`(j)->>'k'`）
      // 必须在乘除加减之前绑定（`::` 优先级高于算术），否则 `::` 会残留到语句层报 42601。
      left = this.parsePostfix(left);
      // 括号整体是一个完整的左操作数，后面若紧跟运算符必须继续参与运算：
      //   SELECT (1+2)*3  /  SELECT (a+b)/2  /  WHERE (x+1) > 5
      // 直接 return 会把运算符留在流里 → "Unexpected token '*' after statement"
      // （2*(3+4) 正常是因为 '(' 出现在右操作数位置，不走这个分支。）
      // 先乘除后加减，与 parseTerm/parseAdditive 的优先级一致。
      for (;;) {
        const t = this.peek();
        if (t.type !== 'op' || !['*', '/', '%'].includes(t.value)) break;
        this.next();
        const right = this.parseExpr();
        left = { type: 'arith', op: t.value, left, right };
      }
      for (;;) {
        const t = this.peek();
        if (t.type !== 'op' || !['+', '-'].includes(t.value)) break;
        this.next();
        const right = this.parseExpr();
        left = { type: 'arith', op: t.value, left, right };
      }
      // 尾随比较/条件运算符：WHERE (a) = 1 / (a) IN (...) / (a) LIKE 'x' /
      // (a) IS NULL / (a) BETWEEN 1 AND 5 / (a) NOT IN (...)。
      // 一律交给 parseComparison —— 它是完整实现，覆盖这些全部形式。
      const nx = this.peek();
      const isCmp = nx.type === 'op' &&
        ['=', '!=', '<>', '<', '<=', '>', '>=', '<=>', '@>', '<@'].includes(nx.value);
      const isCondKw = nx.type === 'keyword' &&
        ['IN', 'LIKE', 'ILIKE', 'IS', 'BETWEEN', 'REGEXP', 'RLIKE', 'NOT'].includes(nx.value);
      if (isCmp || isCondKw) {
        return this.parseComparison(left);
      }
      return left;
    }
    // EXISTS (SELECT ...)：子查询是否存在至少一行
    if (this.isKeyword('EXISTS')) {
      this.next();
      this.expect('op', '(');
      const select = this.parseSelect();
      this.expect('op', ')');
      return { type: 'exists', select, not: false };
    }
    return this.parseComparison();
  }

  /**
   * 聚合（或任意已解析好的左操作数）之后若紧跟算术运算符，继续解析并返回
   * 组合后的 arith 节点；没有运算符则返回 null（调用方走原有的 aggregate 列路径）。
   *   SELECT SUM(v)/COUNT(*)   → arith('/', SUM, arith('/', COUNT))
   * 优先级与 parseTerm / parseAdditive 一致：先乘除后加减。
   */
  parseArithTail(left) {
    // 投影分支里的 aggregate 对象是 { type: 'SUM', column, distinct } ——
    // type 直接是聚合函数名，不是 'aggregate'。而执行层的 _replaceAggregates
    // 只认 type === 'aggregate'，不规范化就会漏替换 → 整个表达式求值为 null。
    // 这里包一层 { type:'aggregate', fn, column, … } 供替换逻辑识别。
    const seed = left && left.type !== 'aggregate' && typeof left.type === 'string' &&
      /^[A-Z][A-Z0-9_]*$/.test(left.type)
      ? { type: 'aggregate', fn: left.type, column: left.column,
          distinct: left.distinct, separator: left.separator, orderBy: left.orderBy,
          // #515：窗口聚合参与算术时，OVER 规格必须随 aggregate 节点一起保留，
          // 否则 SUM(x) OVER (...) + 0 会丢掉窗口身份塌缩成整表聚合。
          over: left.over || null }
      : left;

    // 聚合结果后的 PG 后缀转换：COUNT(*)::text / SUM(v)::numeric / MAX(v)->>'k'。
    // 此前只接算术运算符，`::` 会残留到语句层报 42601。
    let node = this.parsePostfix(seed);
    let touched = node !== seed;
    for (;;) {
      const t = this.peek();
      if (t.type !== 'op' || !['*', '/', '%'].includes(t.value)) break;
      this.next();
      node = { type: 'arith', op: t.value, left: node, right: this.parseScalar() };
      touched = true;
    }
    for (;;) {
      const t = this.peek();
      if (t.type !== 'op' || !['+', '-'].includes(t.value)) break;
      this.next();
      node = { type: 'arith', op: t.value, left: node, right: this.parseScalar() };
      touched = true;
    }
    return touched ? node : null;
  }

  /**
   * 解析聚合调用：fn ( [DISTINCT] expr [, expr*] [ORDER BY ...] [SEPARATOR 'x'] )
   * 以及 COUNT(*) 这类无参形式。
   */
  parseAggregateCall(fn) {
    this.expect('op', '(');
    const distinct = this.isKeyword('DISTINCT');
    if (distinct) this.next();
    let column = null;
    let separator = null;
    let innerOrder = null;
    if (this.peek().type === 'op' && this.peek().value === '*') {
      this.next();
    } else if (!(this.peek().type === 'op' && this.peek().value === ')')) {
      column = this.parseScalar();
      // COUNT(DISTINCT a, b)：多列去重
      if (distinct && this.peek().type === 'op' && this.peek().value === ',') {
        const cols = [column];
        while (this.peek().type === 'op' && this.peek().value === ',') {
          this.next();
          cols.push(this.parseScalar());
        }
        column = { type: 'tuple', items: cols };
      } else if (this.peek().type === 'op' && this.peek().value === ',') {
        if (fn === 'JSON_OBJECTAGG') {
          // JSON_OBJECTAGG(key, value)：收集 [key, value] 两个表达式
          const items = [column];
          while (this.peek().type === 'op' && this.peek().value === ',') {
            this.next();
            items.push(this.parseScalar());
          }
          column = { type: 'arglist', items };
        } else if (VARIANCE_FUNCS.has(fn)) {
          // Issue #114：MySQL 的 VARIANCE/STDDEV/STD 只接受单个表达式，
          // 但本项目历史上接受 VARIANCE(1,2,3) 这种多参数写法，统一收集成 arglist，
          // 让每个参数值都参与统计（多参数时不再误当成 GROUP_CONCAT 的分隔符）。
          const items = [column];
          while (this.peek().type === 'op' && this.peek().value === ',') {
            this.next();
            items.push(this.parseScalar());
          }
          column = { type: 'arglist', items };
        } else {
          // GROUP_CONCAT(expr, 'sep')
          this.next();
          separator = this.parseValue();
        }
      }
      // GROUP_CONCAT(expr ORDER BY col [DESC])
      if (this.isKeyword('ORDER')) {
        this.next();
        if (!this.isKeyword('BY')) throw new Error('Expected BY after ORDER in aggregate, got ' + "'" + this.peek().value + "'");
        this.next();
        innerOrder = [];
        for (;;) {
          const orderSave = this.pos;
          let oCol;
          try {
            oCol = this.parseColumnRef();
            // 排序项为标量表达式（v*2、UPPER(name)…）时，列引用解析在表达式 token 处中断，
            // 回退 parseScalar，与投影/ORDER BY 的回退口径一致。
            const endTok = this.isWord('ASC') || this.isWord('DESC') ||
              (this.peek().type === 'op' && (this.peek().value === ')' || this.peek().value === ','));
            if (!endTok) { this.pos = orderSave; oCol = this.parseScalar(); }
          } catch (e) {
            this.pos = orderSave;
            oCol = this.parseScalar();
          }
          let oDir = 'asc';
          if (this.isKeyword('ASC')) this.next();
          else if (this.isKeyword('DESC')) { this.next(); oDir = 'desc'; }
          innerOrder.push({ column: oCol, dir: oDir });
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      // GROUP_CONCAT(expr SEPARATOR 'sep')
      if (this.isWord('SEPARATOR')) {
        this.next();
        separator = this.parseValue();
      }
    }
    this.expect('op', ')');
    // 有序集聚合：PERCENTILE_CONT/DISC(p) WITHIN GROUP (ORDER BY expr [ASC|DESC])
    let withinGroup = null;
    if (this.isWord('WITHIN')) {
      this.next();
      if (!this.isWord('GROUP')) throw createError('ER_PARSE_ERROR', `Expected GROUP after WITHIN, got '${this.peek().value}'`);
      this.next();
      this.expect('op', '(');
      this.expectKeyword('ORDER');
      this.expectKeyword('BY');
      const wOrder = [];
      for (;;) {
        const wExpr = this.parseScalar();
        let wDir = 'asc';
        if (this.isWord('ASC')) { this.next(); }
        else if (this.isWord('DESC')) { this.next(); wDir = 'desc'; }
        wOrder.push({ column: wExpr, dir: wDir });
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
      this.expect('op', ')');
      withinGroup = { orderBy: wOrder };
      // 参数归一成 arglist：items[0]=百分位 p，items[1]=被排序取值表达式（与 _aggValue 百分位分支同构）。
      if (wOrder.length > 0) {
        column = { type: 'arglist', items: [column, wOrder[0].column] };
      }
    }
    const nullHandling = this._parseNullsModifier();
    const filterCond = this._parseAggFilter();
    return this.parseOptionalOver({ type: 'aggregate', fn, column, distinct, separator, orderBy: innerOrder, filter: filterCond, nullHandling, withinGroup });
  }

  // SQL 标准窗口函数修饰：{IGNORE|RESPECT} NULLS（缺省 RESPECT NULLS），出现在 OVER 之前。
  _parseNullsModifier() {
    if (this.isWord('IGNORE')) {
      this.next();
      if (!this.isWord('NULLS')) throw createError('ER_PARSE_ERROR', `Expected NULLS after IGNORE, got '${this.peek().value}'`);
      this.next();
      return 'ignore';
    }
    if (this.isWord('RESPECT')) {
      this.next();
      if (!this.isWord('NULLS')) throw createError('ER_PARSE_ERROR', `Expected NULLS after RESPECT, got '${this.peek().value}'`);
      this.next();
      return 'respect';
    }
    return null;
  }

  // ANSI/PG 聚合 FILTER (WHERE cond)：只把满足 cond 的行计入聚合。无 FILTER 时返回 null。
  _parseAggFilter() {
    if (!this.isWord('FILTER')) return null;
    this.next();
    this.expect('op', '(');
    this.expectKeyword('WHERE');
    const cond = this.parseBooleanExpr();
    this.expect('op', ')');
    return cond;
  }

  parseOperand() {
    // 标准 SQL 类型字面量：DATE '2024-01-15' / DATETIME '...' / TIMESTAMP '...'
    const headTok = this.peek();
    if (headTok && ['DATE', 'DATETIME', 'TIMESTAMP'].includes(String(headTok.value).toUpperCase())
        && this.peek(1) && this.peek(1).type === 'string') {
      this.next();
      const lit = this.next();
      return { type: 'value', value: lit.value };
    }
    // ARRAY[1,2,3] 数组字面量（ANY(ARRAY[...]) / unnest(ARRAY[...]) 等）。
    if (this.isKeyword('ARRAY') && this.peek(1) && this.peek(1).type === 'op' && this.peek(1).value === '[') {
      this.next(); // ARRAY
      this.next(); // [
      const items = [];
      if (!(this.peek().type === 'op' && this.peek().value === ']')) {
        for (;;) {
          items.push(this.parseArgExpr());
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      this.expect('op', ']');
      return { type: 'array', items };
    }
    // MySQL 前缀运算符：BINARY expr —— 强制大小写敏感比较。
    if (this.isWord('BINARY')) {
      const nt = this.peek(1);
      const startVal = nt && (nt.type === 'number' || nt.type === 'string' || nt.type === 'ident' || nt.type === 'param' ||
        (nt.type === 'op' && (nt.value === '(' || nt.value === '-' || nt.value === '+')) ||
        (nt.type === 'keyword' && (nt.value === 'NULL' || nt.value === 'TRUE' || nt.value === 'FALSE' || nt.value === 'DEFAULT')));
      if (startVal) {
        this.next(); // 消费 BINARY
        // 字面量要包成 literal，否则 resolveOperand 把 'ABC' 当列名
        const lt = this.peek();
        if (lt.type === 'string' || lt.type === 'number') { const lit = this.next(); return { type: 'binary', operand: { type: 'literal', value: lit.value } }; }
        const operand = this.parseValue();
        return { type: 'binary', operand };
      }
    }
    // #435：INTERVAL(N,N1,N2,...) 是比较函数；只有 INTERVAL n UNIT 才是区间字面量。
    // 紧跟 '(' 时按普通函数解析，避免把 N 当区间值、把 N1 当时间单位。
    if (this.isWord('INTERVAL') && this.peek(1).type === 'op' && this.peek(1).value === '(') {
      this.next(); this.next();
      const args = [];
      if (!(this.peek().type === 'op' && this.peek().value === ')')) {
        for (;;) {
          args.push(this.parseArgExpr());
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      this.expect('op', ')');
      return { type: 'func', name: 'INTERVAL', args };
    }
    // MySQL 区间字面量：INTERVAL n UNIT（date + INTERVAL 3 DAY / date - INTERVAL 1 MONTH）
    if (this.isWord('INTERVAL')) {
      this.next();
      const nTok = this.peek();
        let nVal, nExpr, combinedUnit, nRaw;
      if (nTok.type === 'op' && (nTok.value === '-' || nTok.value === '+')) {
        this.next();
        const numTok = this.next();
        nVal = (nTok.value === '-' ? -1 : 1) * Number(numTok.value);
      } else if (nTok.type === 'number') {
        this.next();
        nVal = Number(nTok.value);
        } else if (nTok.type === 'string') {
          // A21-S5-10：PG 区间字面量可写成 `INTERVAL '30 minutes'`（数量与单位在同一字符串内），
          // 拆出数量/单位；拆不开时整体按数值处理。
          this.next();
          const sv = String(nTok.value);
          nRaw = nTok.value;
          const sm = /^([+-]?\d+(?:\.\d+)?)\s+(microsecond|second|minute|hour|day|month|year)s?/i.exec(sv);
          if (sm) { nVal = Number(sm[1]); combinedUnit = sm[2].toUpperCase(); }
          else nVal = Number(sv);
      } else {
        // 数量可以是列引用或括号表达式（INTERVAL v DAY / INTERVAL v + 1 DAY），
        // 解析成表达式节点，求值时按当前行取值；不再把标识符兜成 NaN/0。
        nExpr = this.parseArgExpr();
      }
        const unitTok = combinedUnit ? null : this.next();
        return {
          type: 'interval', value: nVal, raw: nRaw, expr: nExpr,
          unit: combinedUnit || String(unitTok.value).toUpperCase(),
          literal: combinedUnit ? String(nTok.value) : undefined
        };
    }
    // ROW(a, b)：标准 SQL 行值构造器，等价于 (a, b)。
    if (this.isWord('ROW') && this.peek(1).type === 'op' && this.peek(1).value === '(') {
      this.next();
      this.expect('op', '(');
      const items = [this.parseArgExpr()];
      while (this.peek().type === 'op' && this.peek().value === ',') {
        this.next();
        items.push(this.parseArgExpr());
      }
      this.expect('op', ')');
      return { type: 'tuple', items };
    }
    const t = this.next();
    // P1-20: SELECT -col 报错——parseOperand 不处理负号
    if (t.type === 'op' && t.value === '-') {
      const operand = this.parseOperand();
      return { type: 'negate', operand };
    }
    if (t.type === 'op' && t.value === '+') {
      const operand = this.parseOperand();
      return { type: 'negate', operand, positive: true };
    }
    if (t.type === 'ident') {
      // 聚合函数名（GROUP_CONCAT / STDDEV / FIRST...）走 aggregate 节点，
      // 否则会被当作逐行标量函数：既返回 null，又不会折叠分组
      if (AGG_FUNCS.has(String(t.value).toUpperCase()) &&
          this.peek().type === 'op' && this.peek().value === '(') {
        const agg = this.parseAggregateCall(String(t.value).toUpperCase());
        // 聚合结果也是一个完整的左操作数，后面可紧跟运算符：
        //   SELECT SUM(sal)/COUNT(*) AS avg   ← 算平均值的标准写法
        //   SELECT SUM(sal) - MIN(sal)        ← 极差
        //   SELECT MAX(sal) * 2
        // 不处理的话运算符会留在流里 → "Unexpected token '/' after statement"。
        // （加括号写成 (SUM(sal))/2 之所以正常，是走了括号分组分支。）
        let left = agg;
        for (;;) {
          const nx = this.peek();
          if (nx.type !== 'op' || !['*', '/', '%'].includes(nx.value)) break;
          this.next();
          left = { type: 'arith', op: nx.value, left, right: this.parseOperand() };
        }
        for (;;) {
          const nx = this.peek();
          if (nx.type !== 'op' || !['+', '-'].includes(nx.value)) break;
          this.next();
          left = { type: 'arith', op: nx.value, left, right: this.parseOperand() };
        }
        return left;
      }
      // 支持 alias.column 引用
      if (this.peek().type === 'op' && this.peek().value === '.') {
        this.next();
        const col = this.next();
        if (col.type === 'op' && col.value === '*') return { type: 'star', alias: t.value };
        if (!isUsableNameToken(col)) throw new Error(`Expected column name after '.', got '${col.value}'`);
        return { type: 'column', name: nameOfToken(t) + '.' + nameOfToken(col) };
      }
      // CAST(expr AS type)
      if (String(t.value).toUpperCase() === 'CAST' && this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        const expr = this.parseScalar();
        if (!this.isWord('AS')) throw new Error(`Expected AS in CAST, got '${this.peek().value}'`);
        this.next();
        const typeTok = this.next();
        let dataType = String(typeTok.value).toUpperCase();
        // VARCHAR(10) / DECIMAL(10,2) 这类带长度的类型
        if (this.peek().type === 'op' && this.peek().value === '(') {
          this.next();
          let depth = 1;
          let spec = '';
          while (depth > 0 && this.peek().type !== 'eof') {
            const tk = this.next();
            if (tk.type === 'op' && tk.value === '(') depth++;
            else if (tk.type === 'op' && tk.value === ')') { depth--; if (depth === 0) break; }
            spec += tk.value;
          }
          dataType += '(' + spec + ')';
        }
        this.expect('op', ')');
        return { type: 'cast', expr, dataType };
      }
      // CONVERT(expr, type) —— MySQL 的另一种 CAST 写法，语义与 CAST 完全一致，
      // 直接复用 cast 节点。此前完全没解析，SIGNED / CHAR 被当成列名，
      // 报 "no such column: SIGNED"。
      // `CONVERT(expr USING charset)` 是另一套语法，这里不支持（会报语法错，
      // 比静默当成列引用好）。
      if (String(t.value).toUpperCase() === 'CONVERT' && this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        const expr = this.parseScalar();
        this.expect('op', ',');
        const typeTok = this.next();
        let dataType = String(typeTok.value).toUpperCase();
        if (this.peek().type === 'op' && this.peek().value === '(') {
          this.next();
          let depth = 1;
          let spec = '';
          while (depth > 0 && this.peek().type !== 'eof') {
            const tk = this.next();
            if (tk.type === 'op' && tk.value === '(') depth++;
            else if (tk.type === 'op' && tk.value === ')') { depth--; if (depth === 0) break; }
            spec += tk.value;
          }
          dataType += '(' + spec + ')';
        }
        this.expect('op', ')');
        return { type: 'cast', expr, dataType };
      }
      // 零参时间函数：CURRENT_DATE / CURRENT_TIME / CURRENT_TIMESTAMP（可省略括号）。
      // 此前不在 KEYWORDS 里，被当成列名解析 → "no such column: CURRENT_DATE"。
      // CURRENT_TIME / CURRENT_TIMESTAMP 可带精度参数（如 CURRENT_TIME(3)）。
      if (['CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'SESSION_USER', 'USER', 'CURRENT_ROLE'].includes(String(t.value).toUpperCase())) {
        const name = String(t.value).toUpperCase() === 'USER' ? 'CURRENT_USER' : String(t.value).toUpperCase();
        const args = [];
        if (this.peek().type === 'op' && this.peek().value === '(') {
          this.next();
          if (!(this.peek().type === 'op' && this.peek().value === ')')) args.push(this.parseArgExpr());
          this.expect('op', ')');
        }
        return { type: 'func', name, args };
      }
      // POSITION(substr IN str) —— 标准 SQL / MySQL 写法，等价于 LOCATE(substr, str)。
      // IN 是关键字，通用函数参数循环会把它当成 IN 表达式的一部分并报
      // "Expected ( but got 'abc'"，所以在这里单独归一（#63）。
      if (String(t.value).toUpperCase() === 'POSITION' && this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        const substr = this.parseOperand();
        if (!(this.isWord('IN') || this.isKeyword('IN'))) {
          throw new Error(`Expected IN in POSITION, got '${this.peek().value}'`);
        }
        this.next();
        const str = this.parseOperand();
        this.expect('op', ')');
        return { type: 'func', name: 'LOCATE', args: [substr, str] };
      }
      // EXTRACT(YEAR FROM expr) —— 标准 SQL 的 FROM 形式
      if (String(t.value).toUpperCase() === 'EXTRACT' && this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        const unitTok = this.next();
        const unit = String(unitTok.value).toUpperCase();
        if (!this.isWord('FROM')) throw new Error(`Expected FROM in EXTRACT, got '${this.peek().value}'`);
        this.next();
        const arg = this.parseOperand();
        this.expect('op', ')');
        return { type: 'func', name: 'EXTRACT', args: [{ type: 'value', value: unit }, arg] };
      }
      // SUBSTR(s FROM n [FOR m]) / TRIM([LEADING|TRAILING|BOTH] ['x'] FROM s)
      if (['SUBSTR', 'SUBSTRING'].includes(String(t.value).toUpperCase()) && this.peek().type === 'op' && this.peek().value === '(') {
        const name = String(t.value).toUpperCase();
        this.next();
        const s = this.parseOperand();
        let fromV = null, forV = null;
        if (this.isWord('FROM')) {
          this.next();
          fromV = this.parseOperand();
          if (this.isWord('FOR')) { this.next(); forV = this.parseOperand(); }
        } else if (this.peek().type === 'op' && this.peek().value === ',') {
          this.next();
          fromV = this.parseOperand();
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); forV = this.parseOperand(); }
        }
        this.expect('op', ')');
        const args = [s];
        if (fromV) args.push(fromV);
        if (forV) args.push(forV);
        return { type: 'func', name, args };
      }
      if (String(t.value).toUpperCase() === 'TRIM' && this.peek().type === 'op' && this.peek().value === '(') {
        this.next();
        let spec = null;
        if (this.isWord('LEADING') || this.isWord('TRAILING') || this.isWord('BOTH')) {
          spec = String(this.next().value).toUpperCase();
        }
        // TRIM({BOTH|LEADING|TRAILING} FROM str)：省略 remstr，默认裁剪空格
        if (spec && this.isWord('FROM')) {
          this.next();
          const target = this.parseOperand();
          this.expect('op', ')');
          return { type: 'func', name: 'TRIM', args: [target, { type: 'value', value: null }, { type: 'value', value: spec }] };
        }
        const first = this.parseOperand();
        let target = null;
        let commaForm = false;
        if (this.isWord('FROM')) {
          this.next();
          target = this.parseOperand();
        } else if (this.peek().type === 'op' && this.peek().value === ',') {
          this.next();
          target = this.parseOperand();
          commaForm = true;
        }
        this.expect('op', ')');
        // 归一成 TRIM(target[, chars[, spec]])，与 applyScalarFunction 的既有签名兼容
        if (target === null) return { type: 'func', name: 'TRIM', args: [first] };
        // #232：逗号两参形式是 TRIM(目标串, 字符集)；FROM 形式是 TRIM(字符集 FROM 目标串)
        const args = commaForm ? [first, target] : [target, first];
        if (spec) args.push({ type: 'value', value: spec });
        return { type: 'func', name: 'TRIM', args };
      }
      // 函数调用: VERSION() / CONCAT(a, b) / NOW() ...
      if (this.peek().type === 'op' && this.peek().value === '(') {
        const name = t.value;
        this.next();
        const args = [];
        if (!(this.peek().type === 'op' && this.peek().value === ')')) {
          for (;;) {
            if (this.peek().type === 'op' && this.peek().value === '*') { this.next(); args.push({ type: 'star' }); }
            // INTERVAL n UNIT（DATE_ADD/DATE_SUB 用）
            else if (this.isWord('INTERVAL')) {
              this.next();
              const nTok = this.peek();
              let nVal, nExpr, nRaw;
              if (nTok.type === 'op' && (nTok.value === '-' || nTok.value === '+')) {
                this.next();
                const numTok = this.next();
                nVal = (nTok.value === '-' ? -1 : 1) * Number(numTok.value);
              } else if (nTok.type === 'number' || nTok.type === 'string') {
                this.next();
                nVal = Number(nTok.value);
                if (nTok.type === 'string') nRaw = nTok.value;
              } else {
                // 列引用 / 括号表达式数量：解析成表达式节点，按行求值
                nExpr = this.parseArgExpr();
              }
              const unitTok = this.next();
              args.push({ type: 'interval', value: nVal, raw: nRaw, expr: nExpr, unit: String(unitTok.value).toUpperCase() });
            }
            // 实参允许完整的比较/布尔表达式，例如 IF(status = 'paid', amount, 0)
            else args.push(this.parseArgExpr());
            // GROUP_CONCAT(name ORDER BY age)：聚合函数内部的排序
            if (this.isKeyword('ORDER')) {
              this.next();
              if (!this.isKeyword('BY')) throw new Error(`Expected BY after ORDER in aggregate, got '${this.peek().value}'`);
              this.next();
              const innerOrder = [];
              for (;;) {
                const orderSave = this.pos;
                let oCol;
                try {
                  oCol = this.parseColumnRef();
                  const endTok = this.isWord('ASC') || this.isWord('DESC') ||
                    (this.peek().type === 'op' && (this.peek().value === ')' || this.peek().value === ','));
                  if (!endTok) { this.pos = orderSave; oCol = this.parseScalar(); }
                } catch (e) {
                  this.pos = orderSave;
                  oCol = this.parseScalar();
                }
                let oDir = 'asc';
                if (this.isKeyword('ASC')) this.next();
                else if (this.isKeyword('DESC')) { this.next(); oDir = 'desc'; }
                innerOrder.push({ column: oCol, dir: oDir });
                if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
                break;
              }
              this.expect('op', ')');
              const nullHandling = this._parseNullsModifier();
              return this.parseOptionalOver({ type: 'func', name, args, orderBy: innerOrder, nullHandling });
            }
            if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
            break;
          }
        }
        this.expect('op', ')');
        const nullHandling = this._parseNullsModifier();
        return this.parseOptionalOver({ type: 'func', name, args, nullHandling });
      }
      // 时间单位裸关键字（TIMESTAMPDIFF(MONTH, a, b) 里的 MONTH）：
      // 解析成 unit 节点，取值时优先当列、取不到才当单位名，
      // 这样既支持裸写法，也不影响真正名为 month/year 的列。
      if (TIME_UNITS.has(String(t.value).toUpperCase()) &&
          !(this.peek().type === 'op' && (this.peek().value === '(' || this.peek().value === '.'))) {
        return { type: 'unit', name: String(t.value).toUpperCase() };
      }
      // 用原样拼写：关键字的 value 被词法层大写了，拿它当列名会让
      // `SELECT date FROM t`（列名 date）取不到值。
      return { type: 'column', name: nameOfToken(t) };
    }
    if (t.type === 'number' || t.type === 'string') return { type: 'value', value: t.value };
    if (t.type === 'sysvar') return { type: 'sysvar', name: t.value, scope: t.scope || null };
    if (t.type === 'param') return { type: 'param', index: t.value, position: this.paramCount++ };
    if (t.type === 'keyword' && t.value === 'NULL') return { type: 'value', value: null };
    // MySQL: TRUE/FALSE 是 1/0 的别名，可作为值字面量出现在任意表达式位置
    if (t.type === 'keyword' && t.value === 'TRUE') return { type: 'value', value: true };
    if (t.type === 'keyword' && t.value === 'FALSE') return { type: 'value', value: false };
    if (t.type === 'keyword' && t.value === 'CASE') return this.parseCase();
    if (t.type === 'keyword' && !['SUM', 'AVG', 'MIN', 'MAX', 'COUNT'].includes(t.value) && this.peek().type === 'op' && this.peek().value === '(') {
      const name = t.value;
      this.next();
      const args = [];
      if (!(this.peek().type === 'op' && this.peek().value === ')')) {
        for (;;) {
          if (this.peek().type === 'op' && this.peek().value === '*') { this.next(); args.push({ type: 'star' }); }
          else args.push(this.parseArgExpr());
          if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
          break;
        }
      }
      this.expect('op', ')');
      const nullHandling = this._parseNullsModifier();
      return this.parseOptionalOver({ type: 'func', name, args, nullHandling });
    }
    if (AGG_FUNCS.has(String(t.value).toUpperCase()) &&
        this.peek().type === 'op' && this.peek().value === '(') {
      return this.parseAggregateCall(String(t.value).toUpperCase());
    }
    // 裸关键字、且后面不跟 '(' → 当作列名/别名。
    // 典型场景：SELECT AVG(v) AS avg FROM t GROUP BY g ORDER BY avg DESC
    // 'avg' 已被词法器标成 keyword（AVG 在关键字表里），既进不了 parseColumnRef（只认 ident），
    // 也不满足上面的聚合调用分支（后面是 DESC 不是 '('），最终会抛 "got 'AVG'"。
    // ORDER BY 引用输出别名是标准 SQL 行为，SQLite / MySQL 都允许。
    if (t.type === 'keyword' && !(this.peek().type === 'op' && this.peek().value === '(')) {
      // 同样要用原样拼写，否则按别名排序/分组时会拿大写名去找而落空
      return { type: 'column', name: nameOfToken(t) };
    }
    // 一元按位取反 ~x
    if (t.type === 'op' && t.value === '~') {
      return { type: 'bitnot', expr: this.parseOperand() };
    }
    if (t.type === 'op' && t.value === '(' && this.peek().type === 'keyword' &&
        (this.peek().value === 'SELECT' || this.peek().value === 'WITH')) {
      let withNode = null;
      let sub;
      if (this.isKeyword('WITH')) {
        withNode = this.parseWith();
        sub = withNode.statement;
      } else {
        sub = this.parseSelect();
      }
      this.expect('op', ')');
      return { type: 'subquery', select: sub, with: withNode };
    }
    // 括号分组：支持 (1+2)、2*(3+4) 等出现在算术/函数参数任意位置
    // 注意：parseOperand 开头已通过 const t = this.next() 消费了 '(', 此处不可再 next()
    //
    // 括号整体是一个完整的左操作数，后面若紧跟运算符必须继续参与运算，
    // 否则运算符会留在流里：
    //   SELECT (1+2)*3        → Unexpected token '*' after statement
    //   WHERE (a) = 1         → Expected comparison operator, got ')'
    if (t.type === 'op' && t.value === '(') {
      // 行值构造器：(a, b) —— 首项后是顶层逗号即解析为元组；否则按括号分组标量处理。
      const first = this.parseArgExpr();
      if (this.peek().type === 'op' && this.peek().value === ',') {
        const items = [first];
        while (this.peek().type === 'op' && this.peek().value === ',') {
          this.next();
          items.push(this.parseArgExpr());
        }
        this.expect('op', ')');
        return { type: 'tuple', items };
      }
      let left = first;
      this.expect('op', ')');
      // 先乘除后加减，与 parseTerm / parseAdditive 的优先级一致
      for (;;) {
        const nx = this.peek();
        if (nx.type !== 'op' || !['*', '/', '%'].includes(nx.value)) break;
        this.next();
        left = { type: 'arith', op: nx.value, left, right: this.parseArgExpr() };
      }
      for (;;) {
        const nx = this.peek();
        if (nx.type !== 'op' || !['+', '-'].includes(nx.value)) break;
        this.next();
        left = { type: 'arith', op: nx.value, left, right: this.parseArgExpr() };
      }
      // 尾随比较运算符交给 parseComparison（完整实现，覆盖 =/</>/LIKE/IN/IS…）
      const cx = this.peek();
      if (cx.type === 'op' && ['=', '!=', '<>', '<', '<=', '>', '>=', '<=>'].includes(cx.value)) {
        return this.parseComparison(left);
      }
      return left;
    }
    if (t.type === 'op' && (t.value === '-' || t.value === '+')) {
      const num = this.next();
      if (num.type === 'number') {
        return { type: 'value', value: t.value === '-' ? -num.value : num.value };
      }
      // 负号/正号后面是列名或表达式：解析为 unary 运算符
      if (num.type === 'ident') {
        return { type: 'negate', operand: { type: 'column', name: nameOfToken(num) }, positive: t.value === '+' };
      }
      if (num.type === 'string') {
        return { type: 'negate', operand: { type: 'value', value: num.value }, positive: t.value === '+' };
      }
      throw new Error('Expected number or column after sign');
    }
    {
      // audit13 A-05：把出错 token 的字节位置带进错误对象，PG 服务端据此回 ErrorResponse 的 P 字段。
      // audit16 F-11：EOF 令牌走 tokenErrorLabel 渲染 end of statement，不再显示字面 'null'。
      const err = new Error(`Expected value or column, got ${tokenErrorLabel(t)}`);
      err.position = (typeof t.pos === 'number' ? t.pos : 0) + 1;
      throw err;
    }
  }

  // 加减（左结合）
  parseAdditive() {
    let node = this.parseTerm();
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && t.value === '||' && this.dialect === 'pg') {
        // PG 字符串拼接：两侧非 NULL 时按文本拼接，NULL 传播 NULL。
        this.next();
        const right = this.parseTerm();
        node = { type: 'concat', left: node, right };
        continue;
      }
      if (t.type === 'op' && (t.value === '+' || t.value === '-')) {
        this.next();
        const right = this.parseTerm();
        node = { type: 'arith', op: t.value, left: node, right };
        continue;
      }
      break;
    }
    return node;
  }

  /**
   * 标量表达式：算术 + 位运算，外加 IN / IS 后缀。
   * 位运算要走到这里，否则 SELECT 列表里的 `SELECT 1 << 8` 无法解析
   * （parseComparison 只在 WHERE 等布尔上下文被调用）。
   */
  parseScalar() {
    let node = this.parseBitwise();
    // 后缀：expr IN (...)、expr IS [NOT] TRUE/FALSE/NULL（标量上下文，如 SELECT 1 IN (...))
    for (;;) {
      const t = this.peek();
      if (t.type === 'keyword' && t.value === 'IN') {
        this.next();
        this.expect('op', '(');
        if (this.isKeyword('SELECT') || this.isKeyword('WITH')) {
          let withNode = null;
          let sub;
          if (this.isKeyword('WITH')) {
            withNode = this.parseWith();
            sub = withNode.statement;
          } else {
            sub = this.parseSelect();
          }
          this.expect('op', ')');
          node = { type: 'in', operand: node, subquery: sub, with: withNode };
        } else {
          const list = [];
          while (true) {
            list.push(this._parseInElement());
            if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
            break;
          }
          this.expect('op', ')');
          node = { type: 'in', operand: node, list };
        }
        continue;
      }
      if (t.type === 'keyword' && t.value === 'IS') {
        this.next();
        const not = this.isKeyword('NOT');
        if (not) this.next();
        if (this.isKeyword('NULL')) { this.next(); node = { type: 'isNull', operand: node, not: !!not }; continue; }
        if (this.isKeyword('TRUE')) { this.next(); node = { type: 'isTruth', operand: node, not: !!not, truth: true }; continue; }
        if (this.isKeyword('FALSE')) { this.next(); node = { type: 'isTruth', operand: node, not: !!not, truth: false }; continue; }
        // ANSI/PG：a IS [NOT] DISTINCT FROM b —— 空值安全比较
        if (this.isKeyword('DISTINCT')) {
          this.next();
          if (!this.isWord('FROM')) throw new Error(`Expected FROM after IS DISTINCT, got '${this.peek().value}'`);
          this.next();
          const right = this.parseBitwise();
          node = { type: 'isDistinct', left: node, right, not: !!not };
          continue;
        }
        throw new Error(`Expected NULL, TRUE or FALSE after IS, got '${this.peek().value}'`);
      }
      break;
    }
    return node;
  }

  parseTerm() {
    let node = this.parsePostfix(this.parseOperand());
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        this.next();
        const right = this.parsePostfix(this.parseOperand());
        node = { type: 'arith', op: t.value, left: node, right };
        continue;
      }
      // MySQL 整数除法：7 DIV 2 → 3
      if (this.isWord('DIV')) {
        this.next();
        const right = this.parsePostfix(this.parseOperand());
        node = { type: 'arith', op: 'DIV', left: node, right };
        continue;
      }
      // MySQL 中缀取模：5 MOD 2（与 % 同优先级，复用 % 的求值路径）
      if (this.isWord('MOD')) {
        this.next();
        const right = this.parsePostfix(this.parseOperand());
        node = { type: 'arith', op: '%', left: node, right };
        continue;
      }
      break;
    }
    return node;
  }

  /**
   * 后缀运算符（绑定最紧）：PG 风格 `::` 类型转换、`->` / `->>` JSON 取值。
   * 例：'5'::INT、meta->>'name'、meta->'addr'->>'city'。
   */
  parsePostfix(node) {
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && t.value === '::') {
        this.next();
        const typeTok = this.next();
        let dataType = String(typeTok.value).toUpperCase();
        if (this.peek().type === 'op' && this.peek().value === '(') {
          this.next();
          let depth = 1, spec = '';
          while (depth > 0 && this.peek().type !== 'eof') {
            const tk = this.next();
            if (tk.type === 'op' && tk.value === '(') depth++;
            else if (tk.type === 'op' && tk.value === ')') { depth--; if (depth === 0) break; }
            spec += tk.value;
          }
          dataType += '(' + spec + ')';
        }
        // PG 数组类型标注：int[] / text[][]，消费尾随的 [] 以免残留成语法错误。
        while (this.peek().type === 'op' && this.peek().value === '[') {
          this.next();
          this.expect('op', ']');
          dataType += '[]';
        }
        node = { type: 'cast', expr: node, dataType };
        continue;
      }
      if (t.type === 'op' && (t.value === '->' || t.value === '->>')) {
        this.next();
        // 路径键只允许字面量/标识符（atom）；此前走 parseValue 会把紧随的
        // 二元算术（json->'$.level' + 1）吞进路径键，取值静默返回 NULL。
        const key = this.parseValueAtom(false);
        node = { type: 'jsonAccess', operand: node, key, asText: t.value === '->>' };
        continue;
      }
      // PG 路径取值：meta#>'{a,b}' / meta#>>'{a,b}'
      if (t.type === 'op' && (t.value === '#>' || t.value === '#>>')) {
        this.next();
        const key = this.parseValueAtom(false);
        node = { type: 'jsonAccess', operand: node, key, asText: t.value === '#>>', isPath: true };
        continue;
      }
      break;
    }
    return node;
  }

  parseCase() {
    let base = null;
    if (!this.isKeyword('WHEN')) {
      // #322：基表达式允许完整的二元表达式（CASE 1 + 1 WHEN ...）
      base = this.parseArgExpr();
    }
    const branches = [];
    while (this.isKeyword('WHEN')) {
      this.next();
      // 简单 CASE: CASE x WHEN v THEN ... ; 搜索 CASE: CASE WHEN cond THEN ...
      let cond;
      if (base) {
        const v = this.parseArgExpr();
        cond = { type: 'compare', op: '=', left: base, right: v };
      } else {
        // 条件可能是完整比较（WHEN a > 1），也可能是裸值/裸列（WHEN 1、WHEN flag）。
        // parseComparison 只接受比较式，裸值会抛 "Expected comparison operator, got 'THEN'"。
        // 先看清下一个 token 决定走哪条路，避免用 try/catch 回溯吞掉真实错误。
        const nx = this.peek();
        const isCmp = (nx.type === 'op' && ['=', '!=', '<>', '<', '<=', '>', '>=', '<=>'].includes(nx.value)) ||
          (nx.type === 'keyword' && ['IN', 'LIKE', 'ILIKE', 'IS', 'BETWEEN', 'REGEXP', 'RLIKE', 'NOT'].includes(nx.value)) ||
          this.isWord('NOT');
        cond = isCmp ? this.parseComparison()
          : { type: 'isTruth', operand: this.parseArgExpr(), not: false, truth: true };
      }
      this.expectKeyword('THEN');
      const val = this.parseArgExpr();
      branches.push({ cond, val });
    }
    let elseVal = null;
    if (this.isKeyword('ELSE')) { this.next(); elseVal = this.parseArgExpr(); }
    this.expectKeyword('END');
    return { type: 'case', branches, elseVal };
  }

  /**
   * 解析比较表达式。
   * preLeft：已解析好的左操作数（括号分组场景 —— parseNot 消费到 ')' 后传进来），
   *          省略时正常从 parseBitwise() 取左操作数。
   */
  parseComparison(preLeft) {
    const left = preLeft !== undefined ? preLeft : this.parseBitwise();
    const t = this.peek();
    let not = false;
    if (t.type === 'keyword' && t.value === 'NOT') {
      this.next();
      not = true;
      // NOT 后必须紧跟比较关键字
      const n = this.peek();
      if (!['IN', 'BETWEEN', 'LIKE', 'REGEXP', 'RLIKE', 'ILIKE', 'SIMILAR'].includes(n.value)) {
        throw new Error(`Expected IN, BETWEEN, LIKE, ILIKE, REGEXP or RLIKE after NOT, got '${n.value}'`);
      }
    }
    const t2 = this.peek();

    if (t2.type === 'keyword' && t2.value === 'IS') {
      this.next();
      const n = this.isKeyword('NOT');
      if (n) this.next();
      if (this.isKeyword('NULL')) {
        this.next();
        return { type: 'isNull', operand: left, not: not || !!n };
      }
      if (this.isKeyword('TRUE')) { this.next(); return { type: 'isTruth', operand: left, not: not || !!n, truth: true }; }
      if (this.isKeyword('FALSE')) { this.next(); return { type: 'isTruth', operand: left, not: not || !!n, truth: false }; }
      // ANSI/PG：a IS [NOT] DISTINCT FROM b —— 空值安全比较
      if (this.isKeyword('DISTINCT')) {
        this.next();
        if (!this.isWord('FROM')) throw new Error(`Expected FROM after IS DISTINCT, got '${this.peek().value}'`);
        this.next();
        const right = this.parseBitwise();
        return { type: 'isDistinct', left, right, not: not || !!n };
      }
      throw new Error(`Expected NULL, TRUE or FALSE after IS, got '${this.peek().value}'`);
    }

    if (t2.type === 'keyword' && t2.value === 'IN') {
      this.next();
      this.expect('op', '(');
      // IN (SELECT ...) 子查询；也允许 IN (WITH ... SELECT ...)
      if (this.isKeyword('SELECT') || this.isKeyword('WITH')) {
        let withNode = null;
        let sub;
        if (this.isKeyword('WITH')) {
          withNode = this.parseWith();
          sub = withNode.statement;
        } else {
          sub = this.parseSelect();
        }
        this.expect('op', ')');
        return { type: 'in', operand: left, subquery: sub, with: withNode, not };
      }
      const list = [];
      while (true) {
        list.push(this._parseInElement());
        if (this.peek().type === 'op' && this.peek().value === ',') { this.next(); continue; }
        break;
      }
      this.expect('op', ')');
      return { type: 'in', operand: left, list, not };
    }

    if (t2.type === 'keyword' && t2.value === 'BETWEEN') {
      this.next();
      const low = this.parseOperand();
      let andTok = this.peek();
      if (andTok.type === 'keyword' && andTok.value === 'AND') {
        this.next();
        const high = this.parseOperand();
        return { type: 'between', operand: left, low, high, not };
      }
      throw new Error(`Expected AND in BETWEEN, got '${andTok.value}'`);
    }

    // ILIKE 刻意不加进 KEYWORDS（避免影响同名标识符），用 isWord 按上下文匹配
    if ((t2.type === 'keyword' && t2.value === 'LIKE') || this.isWord('ILIKE')) {
      this.next();
      // 可选 BINARY 关键字：LIKE BINARY '...' 才区分大小写
      let binary = false;
      if (this.isWord('BINARY')) { this.next(); binary = true; }
      const pattern = this.parseValue();
      // 可选 ESCAPE 子句：LIKE '...' ESCAPE '!'
      let escape = null;
      if (this.isWord('ESCAPE')) { this.next(); escape = this.parseValue(); }
      // MySQL 的 LIKE 默认不区分大小写（默认 collation 为 CI），
      // 此前写成 ci: isILike，导致 LIKE 恒为大小写敏感。
      return { type: 'like', operand: left, pattern, not, ci: !binary, escape };
    }

    // MySQL SOUNDS LIKE：同音比较谓词，等价 SOUNDEX(a) = SOUNDEX(b)。
    if (this.isWord('SOUNDS') && this.isWord('LIKE', 1)) {
      this.next();
      this.next();
      const right = this.parseValue();
      return { type: 'soundsLike', operand: left, right };
    }

    // SIMILAR TO：SQL 标准正则谓词（与 LIKE 并列）。NOT SIMILAR TO 由上方 NOT 分支放行。
    if (this.isWord('SIMILAR')) {
      this.next();
      if (!this.isWord('TO')) throw new Error(`Expected TO after SIMILAR, got '${this.peek().value}'`);
      this.next();
      const pattern = this.parseValue();
      return { type: 'similarTo', operand: left, pattern, not };
    }

    // PG 正则操作符（双目位置）：~（大小写敏感）/ ~*（不敏感）/ !~ / !~*
    if (t2.type === 'op' && (t2.value === '~' || t2.value === '~*' || t2.value === '!~' || t2.value === '!~*')) {
      this.next();
      const pattern = this.parseValue();
      return {
        type: 'regexp', operand: left, pattern,
        not: t2.value.startsWith('!') || not,
        ci: t2.value.endsWith('*'),
      };
    }

    // PG JSON 键存在：? / ?| / ?&
    // 裸 `?` 在此处处于"运算符位置"，与值位置上的 `?` 参数占位符不冲突。
    if ((t2.type === 'op' && (t2.value === '?|' || t2.value === '?&')) ||
        (t2.type === 'param' && t2.value === null)) {
      const mode = t2.type === 'param' ? '?' : t2.value;
      this.next();
      const keys = this.parseValue();
      return { type: 'jsonKeyExists', operand: left, keys, mode, not };
    }

    // MySQL 中 RLIKE 是 REGEXP 的同义词
    if (t2.type === 'keyword' && (t2.value === 'REGEXP' || t2.value === 'RLIKE')) {
      this.next();
      const pattern = this.parseValue();
      return { type: 'regexp', operand: left, pattern, not };
    }

    // PG JSON 包含操作符
    if (t2.type === 'op' && (t2.value === '@>' || t2.value === '<@')) {
      this.next();
      const right = this.parseBitwise();
      return { type: 'jsonContains', op: t2.value, left, right, not };
    }

    if (t2.type === 'op' && ['=', '!=', '<>', '<', '<=', '>', '>=', '<=>'].includes(t2.value)) {
      this.next();
      // = ANY (SELECT ...) / > ALL (SELECT ...)
      const anyAll = this.isWord('ANY') || this.isWord('ALL') || this.isWord('SOME');
      if (anyAll) {
        const quantifier = String(this.next().value).toUpperCase() === 'ALL' ? 'ALL' : 'ANY';
        this.expect('op', '(');
        const node = { type: 'quantified', op: t2.value === '<>' ? '!=' : t2.value, operand: left, quantifier, not };
        if (this.isKeyword('SELECT')) {
          // = ANY (SELECT ...) 子查询形态（既有口径，保持不变）
          node.select = this.parseSelect();
          this.expect('op', ')');
        } else if (this.isKeyword('ARRAY')) {
          // = ANY(ARRAY[1,2]) / = ALL(ARRAY[...])：数组字面量形式。
          node.array = this.parseOperand();
          this.expect('op', ')');
        } else if (this.peek().type === 'param') {
          // = ANY ($1) / = ANY ($1::int[])：绑定数组参数，求值层按元素集合匹配
          node.param = this.parsePostfix(this.parseOperand());
          this.expect('op', ')');
        } else {
          // = ANY (1, 3)：括号内为字面量/表达式逗号列表
          const list = [this.parsePostfix(this.parseOperand())];
          while (this.peek().type === 'op' && this.peek().value === ',') { this.next(); list.push(this.parsePostfix(this.parseOperand())); }
          this.expect('op', ')');
          node.list = list;
        }
        return node;
      }
      const right = this.parseBitwise();
      return { type: 'compare', op: t2.value === '<>' ? '!=' : t2.value, left, right };
    }

    // 函数实参场景允许裸操作数（IF(age, ...) / SUM(IF(...)) 等）
    if (this.bareExprDepth > 0) return left;

    // 布尔上下文（WHERE / HAVING / ON）允许裸布尔谓词（#21）：
    //   WHERE 1 / WHERE col / WHERE NULL / WHERE 'abc' / WHERE NULL AND b = 1
    // 左侧表达式直接作为布尔值返回，由求值层按 MySQL 三值逻辑判真。
    if (this.barePredicateDepth > 0) return left;

    throw new Error(`Expected comparison operator, got '${t2.value}'`);
  }
}

/** 行值元组：把 tuple 节点（或单侧标量节点）解析成 JS 值数组。 */
function resolveTupleItems(node, row, ctx) {
  if (!node) return [];
  if (node.type === 'tuple') return node.items.map(it => resolveOperand(it, row, ctx));
  // 行值比较上下文的子查询：物化结果保留整行（_row），按分量参与字典序比较。
  if (node.type === 'subquery' && node.rowContext) {
    const r = node._row !== undefined ? node._row : null;
    return Array.isArray(r) ? r : [resolveOperand(node, row, ctx)];
  }
  return [resolveOperand(node, row, ctx)];
}

/** 分量比较：返回 -1/0/1；任一分量为 NULL/undefined 返回 null（UNKNOWN）。 */
function tupleComponentCmp(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  const na = typeof a === 'number' || typeof a === 'bigint';
  const nb = typeof b === 'number' || typeof b === 'bigint';
  if (na && nb) {
    if (typeof a === 'bigint' || typeof b === 'bigint') {
      const A = typeof a === 'bigint' ? a : BigInt(a);
      const B = typeof b === 'bigint' ? b : BigInt(b);
      return A < B ? -1 : A > B ? 1 : 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** 元组字典序比较：返回 -1/0/1；遇 NULL 分量返回 null。 */
function tupleLexCmp(L, R) {
  const n = Math.max(L.length, R.length);
  for (let i = 0; i < n; i++) {
    const c = tupleComponentCmp(L[i], R[i]);
    if (c === null) return null;
    if (c !== 0) return c;
  }
  return 0;
}

/** 按比较运算符把字典序结果映射为布尔/NULL。 */
function tupleOpResult(lex, op) {
  if (lex === null) return null;
  switch (op) {
    case '=': return lex === 0;
    case '!=': case '<>': return lex !== 0;
    case '<': return lex < 0;
    case '<=': return lex <= 0;
    case '>': return lex > 0;
    case '>=': return lex >= 0;
    default: return lex === 0;
  }
}

const OPERATORS = {
  '=': (a, b) => a === b,
  '==': (a, b) => a === b,
  '!=': (a, b) => a !== b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b
};

/** CAST(expr AS type) 的类型转换 */
const SIGNED_MAX = 9223372036854775807n;
const SIGNED_MIN = -9223372036854775808n;
const UNSIGNED_MAX = 18446744073709551615n;
// 提前声明：const 有 TDZ，下面 applyCast 里要用到
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * 解析字符串的数字前缀，返回精确的整数（BigInt，必要时钳制到 64 位边界）。
 *
 * #243：CAST(... AS SIGNED/UNSIGNED) 此前用 Number() 解析，2^53 以上的整数
 * 会被浮点舍入掉低位（'9223372036854775808' → 9223372036854776000）。
 * 现在改用 BigInt 精确构造，并支持科学计数法（'1e3' → 1000）。
 *
 * 语义对齐 MySQL：
 *   · 取数字前缀（'12abc' → 12）
 *   · 无数字前缀 → 0（'abc' → 0）
 *   · 小数四舍五入（半远离零）
 *   · 溢出钳制到 64 位边界
 */
function parseSqlNumericPrefix(raw) {
  const s = String(raw).trim();
  // 数字前缀：可带符号、小数、指数
  const m = s.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?/);
  if (!m) return 0;
  const intPart = m[2] || '';
  const fracPart = m[3] || '';
  const expPart = m[4] !== undefined ? parseInt(m[4], 10) : 0;
  // 整段必须至少含一个数字，否则视为无法解析
  if (intPart === '' && fracPart === '') return 0;

  const neg = m[1] === '-';
  // 把「整数部分 + 小数部分」拼成一个十进制数字串，用 BigInt 精确处理
  const digits = (intPart || '0') + fracPart;
  // 小数点后有 fracPart.length 位，指数再移动 expPart 位
  const scale = expPart - fracPart.length;
  let mag;
  if (scale >= 0) {
    // 纯整数（含 1e3 / 1.5e3 这类）
    mag = BigInt(digits) * (10n ** BigInt(scale));
  } else {
    // 有小数：先按 10^(-scale) 放大，再四舍五入（半远离零）
    const factor = 10n ** BigInt(-scale);
    const q = BigInt(digits) / factor;
    const r = BigInt(digits) % factor;
    // 2*r >= factor 表示「恰好一半或更多」→ 进位
    mag = (r * 2n >= factor) ? q + 1n : q;
  }
  if (neg) mag = -mag;
  // 不在此处钳制：UNSIGNED 的上界是 2^64-1，比 SIGNED 上界更大，
  // 钳制交给调用方按目标类型决定。
  return mag;
}

/**
 * #693：把按 scale 放大后的精确整数 q 格式化为 DECIMAL 结果。
 * scale=0：安全整数内返回 number，超出保留 BigInt（结果信封 finalize 为字符串）；
 * scale>0：补全小数位；值在安全范围内返回 number，否则返回十进制字符串，避免
 * Number() 中转把 >2^53 的低位舍掉。
 */
function formatDecimalScaled(q, scale) {
  if (scale === 0) {
    if (q <= MAX_SAFE_BIGINT && q >= -MAX_SAFE_BIGINT) return Number(q);
    return q;
  }
  const sign = q < 0n ? '-' : '';
  const abs = q < 0n ? -q : q;
  let intStr = abs.toString();
  let fracStr;
  if (intStr.length <= scale) {
    fracStr = intStr.padStart(scale, '0');
    intStr = '0';
  } else {
    fracStr = intStr.slice(intStr.length - scale);
    intStr = intStr.slice(0, intStr.length - scale);
  }
  const str = sign + intStr + '.' + fracStr;
  const num = Number(str);
  if (Number.isFinite(num) && Math.abs(num) <= Number.MAX_SAFE_INTEGER) return num;
  return str;
}

/**
 * #693：字符串 DECIMAL 精确解析。全程 BigInt，不经 Number() 中转：
 *   · 整数 / 小数 / 科学计数法都按十进制数字串精确构造；
 *   · 按目标标度 scale 四舍五入（半远离零）；
 *   · 解析不出数字时返回 null（调用方按 0 或既有口径处理）。
 * precision 为声明的精度 p（可空）：DECIMAL(p,s) 整数位最多 p-s 位，
 * 越界时钳制到该精度可表示的最大/最小绝对值（对齐 MySQL 非严格口径）。
 */
function castDecimalExact(raw, scale, precision) {
  const s = String(raw).trim();
  const m = s.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?/);
  if (!m) return null;
  const intPart = m[2] || '';
  const fracPart = m[3] || '';
  if (intPart === '' && fracPart === '') return null;
  const exp = m[4] !== undefined ? parseInt(m[4], 10) : 0;
  const neg = m[1] === '-';
  let digits = (intPart || '0') + fracPart;
  digits = digits.replace(/^0+(?=\d)/, '') || '0';
  // value = BigInt(digits) * 10^(exp - fracPart.length)；再乘 10^scale 得到标度整数
  const target = exp - fracPart.length + scale;
  const mag = BigInt(digits);
  let q;
  if (target >= 0) {
    q = mag * (10n ** BigInt(target));
  } else {
    const factor = 10n ** BigInt(-target);
    const div = mag / factor;
    const rem = mag % factor;
    q = rem * 2n >= factor ? div + 1n : div;
  }
  if (neg) q = -q;
  if (precision != null && precision > scale) {
    const maxQ = 10n ** BigInt(precision) - 1n;
    if (q > maxQ) q = maxQ;
    else if (q < -maxQ) q = -maxQ;
  }
  return formatDecimalScaled(q, scale);
}

/** 按 DECIMAL(p,s) 钳制 Number 路径的量级（整数位最多 p-s 位）。 */
function clampDecimalNumber(x, precision, scale) {
  if (precision == null || precision <= scale || !Number.isFinite(x)) return x;
  const maxAbs = Number(10n ** BigInt(precision) - 1n) / Math.pow(10, scale);
  return Math.max(-maxAbs, Math.min(maxAbs, x));
}

function applyCast(value, dataType, strict) {
  const t = String(dataType || '').toUpperCase().replace(/\(.*\)$/, '').trim();
  if (value === null || value === undefined) return null;
  function __invalidText() {
    const err = new Error(`invalid input syntax for type ${t}: "${String(value)}"`);
    err.sqlState = '22P02';
    err.code = 'ER_INVALID_TEXT_REPRESENTATION';
    return err;
  }
  // SIGNED / UNSIGNED 是 MySQL 的整型别名（CAST(x AS SIGNED)），
  // 此前没列入整型分支，导致 CAST('12abc' AS SIGNED) 原样返回字符串。
  if (t === 'INTEGER' || t === 'INT' || t === 'BIGINT' || t === 'SMALLINT' ||
      t === 'TINYINT' || t === 'SIGNED' || t === 'MEDIUMINT' || t === 'UNSIGNED') {
    // MySQL CAST(... AS SIGNED/INT)：取数字前缀（'12abc'→12），无法解析时返回 0（而非 null）。
    // MySQL 的 CAST(x AS SIGNED/INT) 对小数是**四舍五入**（半远离零），
    // 不是截断：CAST(1.9 AS SIGNED) = 2、CAST(-1.5 AS SIGNED) = -2。
    // 此前用 Math.trunc，1.9 会得到 1。Math.round 是「半向 +∞」，
    // 负数要先取绝对值再舍入，否则 -1.5 会变成 -1。
    const roundHalfAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));
    let n;
    if (typeof value === 'boolean') n = value ? 1 : 0;
    else if (typeof value === 'number') n = Number.isFinite(value) ? roundHalfAway(value) : 0;
    else {
      // PG 严格口径：非数字文本（含 '12abc' 这种带数字前缀的）不能静默取前缀/塌成 0，
      // 整段必须是合法数字，否则抛 22P02 invalid_text_representation。
      if (strict && typeof value === 'string' &&
          !/^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(value)) {
        throw __invalidText();
      }
      // #243：改用 BigInt 精确解析。
      // 旧实现用 Number(m[0]) —— 2^53 以上的整数会被浮点舍入成
      // 9223372036854776000 这种值，低位全丢；正则也不接受科学计数法，
      // CAST('1e3' AS SIGNED) 只解析出 '1'。
      // 现在：
      //   · 用正则整体取出数字前缀（含指数形式）；
      //   · 整数部分用 BigInt 精确构造（小数按四舍五入半远离零处理）；
      //   · 溢出按 64 位边界钳制（SIGNED → [-2^63, 2^63-1]，
      //     UNSIGNED → [0, 2^64-1]），与 MySQL 一致。
      // 字符串转整数走统一的前导数字解析（小数四舍五入半远离零，如 '3.9' → 4）
      const parsed = parseSqlNumericPrefix(value);
      n = parsed === null ? 0 : parsed;
    }
    // 超过安全整数范围时用 BigInt 保留精确值（结果序列化时 finalizeBigInts 会转字符串）
    if (typeof n === 'bigint') {
      if (t === 'UNSIGNED') {
        if (n < 0n) return BigInt.asUintN(64, n);
        if (n > UNSIGNED_MAX) return UNSIGNED_MAX;
      } else {
        if (n > SIGNED_MAX) return SIGNED_MAX;
        if (n < SIGNED_MIN) return SIGNED_MIN;
      }
      // 安全整数范围内保持 number 类型（与修复前的行为一致，
      // 否则 CAST('12abc' AS INT) 会从 12 变成字符串 "12"）。
      if (n <= MAX_SAFE_BIGINT && n >= -MAX_SAFE_BIGINT) return Number(n);
      return n;
    }
    // CAST(... AS UNSIGNED) 是 BIGINT UNSIGNED：负数按 2^64 回绕，
    // 而不是原样保留负号。CAST(-5 AS UNSIGNED) 应为 18446744073709551611。
    if (t === 'UNSIGNED' && n < 0) {
      return BigInt.asUintN(64, BigInt(n));
    }
    return n;
  }
  if (t === 'FLOAT' || t === 'DOUBLE' || t === 'REAL') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (t === 'NUMERIC' || t === 'DECIMAL') {
    // #96：CAST(x AS DECIMAL(p,s)) 必须按标度 s 四舍五入，不能原样返回。
    // 此前 DECIMAL 被并入 FLOAT 分支，p/s 被剥掉后原值返回（123.456 → 123.456）。
    const m = String(dataType).match(/\((\d+)(?:,(\d+))?\)/i);
    const scale = m && m[2] !== undefined ? parseInt(m[2], 10) : 0;
    const precision = m && m[1] !== undefined ? parseInt(m[1], 10) : null;
    // PG numeric 语义：未声明精度/标度（'1.5'::NUMERIC）时保留原值小数，
    // 不做整数舍入；声明了 (p,s) 的既有按标度舍入行为不变。
    const hasDecl = !!m;
    // #693：超过 2^53 的整数/十进制不得经 Number() 中转（IEEE754 会把低位舍成
    // …992 / …7000）。纯数字串与 BigInt 走 BigInt 精确构造 + 标度舍入；
    // 带非数字后缀的串仍取前导数字（'12abc'→12），与 SIGNED 分支口径一致。
    if (typeof value === 'string') {
      const t = value.trim();
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
        if (!hasDecl) return t;
        const exact = castDecimalExact(t, scale, precision);
        if (exact !== null) return exact;
      }
      const prefix = parseSqlNumericPrefix(value);
      const n = prefix === null ? 0 : Number(prefix);
      if (!Number.isFinite(n)) return null;
      if (!hasDecl) return n;
      const roundHalfAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));
      if (scale > 0) {
        const factor = Math.pow(10, scale);
        return clampDecimalNumber(roundHalfAway(n * factor) / factor, precision, scale);
      }
      return clampDecimalNumber(roundHalfAway(n), precision, scale);
    }
    if (typeof value === 'bigint') {
      return formatDecimalScaled(value, hasDecl ? scale : 0);
    }
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (!hasDecl) return n;
    // #325：MySQL 的 DECIMAL 舍入是「半远离零」，Math.round 对负半值朝 +∞
    const roundHalfAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));
    if (scale > 0) {
      const factor = Math.pow(10, scale);
      return clampDecimalNumber(roundHalfAway(n * factor) / factor, precision, scale);
    }
    return clampDecimalNumber(roundHalfAway(n), precision, scale);
  }
  if (t === 'BOOLEAN' || t === 'BOOL') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const s = String(value).trim();
    // MySQL 口径：字符串先转数值，非零即 TRUE（CAST('2' AS BOOLEAN)=1）；
    // 无法转数值时再按真假词表匹配。
    if (s !== '') {
      const n = Number(s);
      if (!Number.isNaN(n)) return n !== 0;
    }
    return s.toLowerCase() === 'true' || s === '1' || s === 't' || s === 'yes';
  }
  if (t === 'DATE' || t === 'DATETIME' || t === 'TIMESTAMP') {
    // #517：CAST/CONVERT 到日期类型必须做严格日历校验，非法日期返回 NULL，
    // 不能像 DATE() 那样让 JS Date 把 2 月 30 日悄悄规整到 3 月 1 日。
    const d = parseSqlDate(value);
    if (!d) return null;
    if (typeof value === 'string') {
      const m = String(value).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?/);
      if (!m) return null;
      if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() + 1 !== +m[2] || d.getUTCDate() !== +m[3]) return null;
    }
    return fmtSqlDate(t === 'DATE', d);
  }
  if (t === 'TIME') {
    // 与 TIME() 同口径：先按纯 TIME 串解析；失败再回退 datetime/日期串，
    // 从日历 Date 上提取时分秒（CAST('2026-05-15 10:20:30' AS TIME) = 10:20:30）。
    const td = parseSqlTimeOnly(value);
    if (td) {
      const p = timeOnlyParts(td);
      const base = String(p.h).padStart(2, '0') + ':' + pad2(p.mi) + ':' + pad2(p.sec);
      return p.neg ? '-' + base : base;
    }
    const d = parseSqlDate(value);
    if (!d) return null;
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  }
  if (t === 'INTERVAL') return String(value);
  if (t === 'TEXT' || t === 'VARCHAR' || t === 'CHAR' || t === 'STRING') return String(value);
  return value;
}

// 行对象里是否存在 `alias.col` 形式的键（即该行是否已被加过表前缀）
function rowHasPrefixedKeys(row) {
  for (const k in row) if (k.indexOf('.') !== -1) return true;
  return false;
}

/**
 * 整棵语句树里有没有出现过「表.列」形式的限定引用。
 *
 * executeSelect 会给每一行调用 _prefixRow，把键复制成「表.列」形式。
 * 单表查询里这些键根本没被引用，10 万行就是 10 万个白造对象
 * （node --prof 显示占整个查询 30% 的 GC）。
 *
 * 但限定引用不一定长在 {type:/column/} 节点里 —— ORDER BY 的 o.column
 * 就是纯字符串 "t.age"，HAVING / pushdown 的键也是。只扫对象节点会漏，
 * 漏了就少加前缀，相关子查询和限定列全部解析错。两种形态都要查。
 *
 * 消费方清单（摸清这些才敢跳过前缀）：
 *   1. resolveOperand 的 column 分支 —— 限定引用解析
 *   2. rowHasPrefixedKeys —— 未知限定符的防自匹配守卫
 *   3. SELECT * 的 starKeys —— 单表时取 Object.keys(schema)，与行前缀无关
 *   4. JOIN 右表 —— 多表同名列消歧，本来就强制前缀
 */
const QUALIFIED_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;
function hasQualifiedRef(node, depth) {
  if (!node || typeof node !== "object" || depth > 200) return false;
  if (Array.isArray(node)) {
    for (const n of node) if (hasQualifiedRef(n, depth + 1)) return true;
    return false;
  }
  if (node.type === "column" && typeof node.name === "string" && node.name.indexOf(".") !== -1) return true;
  for (const k in node) {
    if (k === "ctx" || k === "engine" || k === "session") continue;
    const v = node[k];
    if (typeof v === "string") { if (QUALIFIED_REF_RE.test(v)) return true; }
    else if (v && typeof v === "object" && hasQualifiedRef(v, depth + 1)) return true;
  }
  return false;
}

/**
 * 字符串能否当作数值参与算术运算。
 * MySQL 里 '5' + 5 = 10、'5' + '5' = 10、'abc' + 1 = 1（非数字按 0）。
 * 纯数字（含小数/负号/科学计数）才返回数值，否则返回 null。
 */
function numericIfNumeric(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (s === '') return null;
  // 严格数字：可选符号 + 数字（含小数与指数），不接受 '12abc' 这类前缀形式
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * MySQL 数字上下文里的字符串→数字强转：数字与字符串比较时，
 * 字符串按数值前缀解析，非数字/空串一律按 0（MySQL 语义）。
 *   '' → 0、'a' → 0、'5' → 5、'5abc' → 5、'2024-01-01' → 2024
 * 与 strict 的 numericIfNumeric 不同：它拒绝非纯数字，这里宽进。
 */
function mysqlNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  // BigInt 是 issue #38 用来保 >2^53 整数精度的内部表示。此前没有这个分支，
  // 会掉到最后的 `return 0` —— 于是 SELECT -9223372036854775807 静默变成 0。
  // 这里转成 number 会让超出 2^53 的值丢精度，但至少不再是「悄悄变 0」；
  // 需要精确保留的一元负号路径在 case 'negate' 里单独短路。
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const m = v.trim().match(/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/);
    if (!m) return 0;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : 0;
  }
  // Issue #108：二进制值按 latin1 文本参与数字上下文（MySQL 的隐式转换）
  if (isBinaryValue(v)) return mysqlNum(v.toString());
  return 0;
}

// ---------------------------------------------------------------------------
// 二进制字符串（Issue #108）
//
// 问题：UNHEX() 曾用 `Buffer.from(h, 'hex').toString('latin1')` 把字节塞进
// JS 字符串，HEX()/LENGTH()/BIT_LENGTH() 再用 UTF-8 解释该字符串 —— 于是
// 码点 0x80-0xFF 被二次编码成两个字节（UNHEX('DEADBEEF') 的 4 字节变成 8 字节，
// HEX(UNHEX('DEADBEEF')) 变成 'C39EC2ADC2BEC3AF'）。数据被静默放大，无法往返。
//
// 方案：UNHEX() 返回 BinaryValue（内部持有 Buffer），字节层面无损；HEX /
// LENGTH / BIT_LENGTH / CHAR_LENGTH 识别该类型并直接按字节数/字节内容处理。
// BinaryValue 不是字符串，但在需要文本的地方（比较、CONCAT、输出）通过
// toString() 降级为 latin1 文本，与 MySQL「binary string 也当字符串用」一致。
// 结果信封（rows）里仍会降级成普通字符串（见 finalizeResultBigInts），
// 所以对外 API 与旧行为保持兼容。
// ---------------------------------------------------------------------------
class DecimalLiteral {
  constructor(raw) { this.__decimalRaw = String(raw); }
  toString() { return this.__decimalRaw; }
  valueOf() { return Number(this.__decimalRaw); }
  toJSON() { return this.__decimalRaw; }
}

class BinaryValue {
  constructor(buf) {
    this.bytes = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(String(buf), 'latin1');
  }
  /** 字节数（MySQL 的 LENGTH / CHAR_LENGTH 对二进制串都按字节计） */
  get length() { return this.bytes.length; }
  toString() { return this.bytes.toString('latin1'); }
  valueOf() { return this.bytes.toString('latin1'); }
  toJSON() { return this.bytes.toString('latin1'); }
  [Symbol.toPrimitive]() { return this.bytes.toString('latin1'); }
}

function isBinaryValue(v) { return v instanceof BinaryValue; }

/**
 * Issue #111：按 Unicode code point 定位子串，返回 1-based 字符位置；
 * 未找到返回 0（与 MySQL LOCATE/INSTR 一致）。空子串返回 1。
 * 用 Array.from 把代理对拆成单个 code point，避免 emoji 被当成两个字符。
 *
 * Issue #116：新增 startPos（1-based，含起点），从该位置开始向右扫描，
 * 返回的仍是**绝对**字符位置（不是相对偏移），与 MySQL LOCATE(substr,str,pos) 一致：
 *   LOCATE('bar','foobarbar',5) → 7
 *   LOCATE('b','abcabc',3)     → 5
 *   LOCATE('b','abcabc',6)     → 0
 * pos < 1 按 1 处理；pos 超出串长时只有空子串还可能命中（pos === len+1）。
 */
function codePointIndexOf(needle, haystack, startPos = 1) {
  const hay = Array.from(String(haystack));
  const pat = Array.from(String(needle));
  let pos = Math.trunc(Number(startPos));
  if (!Number.isFinite(pos) || pos < 1) pos = 1;
  if (pat.length === 0) return pos <= hay.length + 1 ? pos : 0;
  if (pos > hay.length) return 0;
  for (let i = pos - 1; i + pat.length <= hay.length; i++) {
    let hit = true;
    for (let j = 0; j < pat.length; j++) {
      if (hay[i + j] !== pat[j]) { hit = false; break; }
    }
    if (hit) return i + 1;
  }
  return 0;
}

/** 去重 / GROUP BY / 窗口分组用的键：二进制值按文本，其余保持原逻辑 */
function valueKey(v) {
  if (isBinaryValue(v)) return v.toString();
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

// ---------------------------------------------------------------------------
// 位运算（Issue #109）
//
// MySQL 的 `<<` / `>>`：操作数先按 64 位无符号整数处理（小数部分被丢），
// 移位量取整数部分（`1 << 1.9` = `1 << 1` = 2）。此前用的是
// `l * Math.pow(2, r)`，既没截断小数（1 << 1.9 = 3.73），又在大移位量下
// 丢浮点精度（1 << 63 = 9223372036854776000）。这里全程用 BigInt 精确计算，
// 结果超过 2^53 时保留 BigInt（由 finalizeResultBigInts 转成字符串输出）。
// 边界与 MySQL 一致：移位量 < 0 或 >= 64 → 0；64 位溢出按无符号回绕。
// ---------------------------------------------------------------------------
const U64_MASK = (1n << 64n) - 1n;

/** MySQL 整数转换：小数四舍五入（远离零），负数按补码转到 64 位无符号 */
function toUint64(v) {
  let n;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'boolean') n = v ? 1n : 0n;
  else if (isBinaryValue(v)) n = BigInt(Math.round(mysqlNum(v.toString())));
  else {
    const x = mysqlNum(v);
    // 四舍五入且远离零：-1.5 → -2（Math.round 会得到 -1）
    n = BigInt(x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5));
  }
  return n & U64_MASK;
}

/** BigInt 结果 → 对外值：安全整数范围内给 number，否则保留 BigInt（输出为字符串） */
function fromUint64(n) {
  return n <= MAX_SAFE_BIGINT ? Number(n) : n;
}

function sqlBitShift(l, r, op) {
  const a = toUint64(l);
  // 移位量只取整数部分（trunc，不是 round）—— MySQL 丢弃小数位
  const rawShift = mysqlNum(r);
  if (!Number.isFinite(rawShift)) return 0;
  const s = Math.trunc(rawShift);
  if (s < 0 || s >= 64) return 0;
  const shift = BigInt(s);
  if (op === '<<') return fromUint64((a << shift) & U64_MASK);
  return fromUint64(a >> shift);
}

// ---------------------------------------------------------------------------
// CHECK 约束（Issue #70）
//
// CREATE TABLE 里的 CHECK 条件此前被 _skipParens() 整段跳过：语法能过，
// 但约束完全不生效（列级/表级都一样），非法数据静默入库。
// 这里把条件解析成 AST，编译成 (val, row) => boolean 的判定函数：
//   • 求值走 evaluateExpr，与 WHERE 条件同一套语义（三值逻辑、类型强转一致）；
//   • MySQL 规则：条件为 TRUE 或 UNKNOWN(NULL) 视为通过，只有 FALSE 才违反；
//   • JSON 持久化会丢函数，所以同时保存 checkSql，重载时由
//     compileCheckExpr() 重新编译（lib/table.js 惰性调用）。
// ---------------------------------------------------------------------------

/** 把 token 还原成可再次解析的 SQL 文本（仅用于持久化 CHECK 条件）。 */
function tokensToSql(tokens) {
  return tokens.map(t => {
    if (t.type === 'string') return "'" + String(t.value).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
    if (t.type === 'number') return String(t.value);
    if (t.type === 'sysvar') return '@' + t.value;
    if (t.type === 'param') return '?';
    return t.text !== undefined ? t.text : String(t.value);
  }).join(' ');
}

/** 编译 CHECK 条件 AST 为判定函数。 */
function makeCheckFn(ast) {
  return function checkFn(val, row) {
    let res;
    try {
      res = evaluateExpr(ast, row || {}, {});
    } catch (_) {
      // 求值异常不能当成"约束通过"，否则又是一次静默放行
      return false;
    }
    return res === null || res === undefined ? true : Boolean(res);
  };
}

/** 从 CHECK 表达式里收集引用到的列名（按出现顺序去重）。 */
function collectCheckColumns(node, out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectCheckColumns(item, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (node.type === 'column' && node.name) {
    const name = String(node.name);
    const bare = name.indexOf('.') === -1 ? name : name.slice(name.lastIndexOf('.') + 1);
    if (!out.includes(bare)) out.push(bare);
  }
  for (const key of Object.keys(node)) {
    if (key === 'type') continue;
    const v = node[key];
    if (v && typeof v === 'object') collectCheckColumns(v, out);
  }
  return out;
}

/** 由 SQL 文本重新编译 CHECK 条件（持久化重载路径）。 */
function compileCheckExpr(sqlText) {
  const p = new Parser(tokenize(String(sqlText)));
  const ast = p.parseBooleanExpr();
  if (p.peek().type !== 'eof') throw new Error(`Unexpected token '${p.peek().value}' after CHECK expression`);
  return makeCheckFn(ast);
}

/**
 * BigInt 参与的整数算术（Issue #38）。
 *
 * BigInt 与 number 不能直接运算（TypeError），而 Number(BigInt) 会丢精度。
 * 两侧都是整数（BigInt 或整数值 number）且至少一侧是 BigInt 时，用 BigInt
 * 精确计算；否则返回 undefined，调用方退回 double 语义。
 */
function bigintExactArith(l, r, op) {
  if (typeof l !== 'bigint' && typeof r !== 'bigint') return undefined;
  const lb = typeof l === 'bigint' ? l : (typeof l === 'number' && Number.isInteger(l) ? BigInt(l) : null);
  const rb = typeof r === 'bigint' ? r : (typeof r === 'number' && Number.isInteger(r) ? BigInt(r) : null);
  if (lb === null || rb === null) return undefined;
  switch (op) {
    case '+': return lb + rb;
    case '-': return lb - rb;
    case '*': return lb * rb;
    default: return undefined;
  }
}

/**
 * 统一的 SQL 标量排序比较器（普通 ORDER BY / 窗口函数 / 组合查询共用，#103）。
 *
 * NULL 排序策略：ASC 时 NULL 排在最前，DESC 时 NULL 排在最后
 * （MySQL / SQLite 的默认语义）。此前窗口函数的比较器把 NULL 硬编码成
 * 恒小，于是 ORDER BY col DESC 时 NULL 跑到最前，与普通 SELECT 的 ORDER BY
 * 不一致；抽成一个函数后两条排序路径不会再各写一套。
 */
/**
 * SQL 比较用的类型归一（Issue #291 / #292）。
 *
 * MySQL 8.0（11.2 Type Conversion in Expression Evaluation）：
 * "If one operand is a number and the other is a string, the string is
 * converted to a number."
 *
 * 因此混合类型比较时，若一侧是数值、另一侧是可解析为有限数值的字符串，
 * 应按数值比较，而不是退化成字典序。
 *
 * 返回归一后的值；两侧无法按数值统一时返回 undefined（调用方回退原逻辑）。
 */
function sqlNumericCoerce(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'bigint') return undefined;      // BigInt 与 number 混用另有口径
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'string') {
        const t = v.trim();
        if (t === '') return undefined;
        // 必须整串都是数字（可含小数/指数），否则 'abc' 不能当 0
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return undefined;
        const n = Number(t);
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

/**
 * 分组键 / 窗口分区键的归一化（Issue #291）。
 *
 * 分组按 SQL 比较规则分组：数字 1 与字符串 '1' 是同一个键值，必须落在
 * 同一组。此前直接对原始 JS 值做 JSON.stringify，两个键文本不同 →
 * 被拆成两个伪组，COUNT(*) 偏小、SUM/AVG 被割裂。
 *
 * 归一规则：
 *   · 字符串能解析为有限数值 → 折叠为数值表示（与数字同键）
 *   · 布尔 → 0/1
 *   · 其余原样
 */
/**
 * 列的隐式默认值（Issue #252）。
 *
 * MySQL 8.0 执行 `ALTER TABLE t ADD COLUMN x INT NOT NULL`（非空表、无 DEFAULT）
 * 时，给存量行填该类型的隐式默认值：数值 → 0，字符串 → ''，
 * 日期 → '0000-00-00'（此处用 '0000-01-01' 作为可存储的近似）。
 */
function implicitDefaultForType(type) {
    const t = String(type || '').toLowerCase();
    if (t === 'integer' || t === 'int' || t === 'bigint' || t === 'smallint'
        || t === 'tinyint' || t === 'mediumint' || t === 'number' || t === 'float'
        || t === 'double' || t === 'real' || t === 'decimal' || t === 'numeric') {
        return 0;
    }
    if (t === 'boolean' || t === 'bool') return false;
    if (t === 'date') return '0000-01-01';
    if (t === 'datetime' || t === 'timestamp') return '0000-01-01 00:00:00';
    if (t === 'time') return '00:00:00';
    return '';
}

function sqlGroupKeyNormalize(v) {
    if (v === null || v === undefined) return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'string') {
        const n = sqlNumericCoerce(v);
        if (n !== undefined) return n;
        // #532：默认排序规则大小写不敏感，分组键与 WHERE 等值口径保持一致
        return v.toLowerCase();
    }
    return v;
}

function compareSqlValues(av, bv, dir, nulls) {
    const desc = dir === 'desc';
    if (av === bv) return 0;
    const aNull = av === null || av === undefined;
    const bNull = bv === null || bv === undefined;
    if (aNull || bNull) {
        if (aNull && bNull) return 0;
        // #690：显式 NULLS FIRST / LAST 覆盖默认口径；未修饰时保持既有
        // 默认（ASC NULL 先、DESC NULL 后）不变。
        let r;
        if (nulls === 'first') r = aNull ? -1 : 1;
        else if (nulls === 'last') r = aNull ? 1 : -1;
        else r = desc ? (aNull ? 1 : -1) : (aNull ? -1 : 1);
        return r;
    }
    let r;
    if (typeof av === 'number' && typeof bv === 'number') {
        r = av - bv;
    } else {
        // #292：混合 number/string 时先按 SQL 规则归一为数值比较。
        // 此前只要一侧是字符串就退化成字典序，于是 '10' 与 2 的排序反了
        // （实际输出 1, 10, 2；MySQL 是 1, 2, 10）。
        const na = sqlNumericCoerce(av);
        const nb = sqlNumericCoerce(bv);
        if (na !== undefined && nb !== undefined
            && (typeof av !== 'string' || typeof bv !== 'string' || na !== nb)) {
            // 两侧都是字符串且归一后相等（如 '1' 与 '1.0'）→ 视为相等
            r = na === nb ? 0 : (na < nb ? -1 : 1);
        } else {
            r = String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0;
        }
    }
    return desc ? -r : r;
}

function mysqlWeekMode0(d) {
  // #324：周日为一周之始，第 1 周是本年第一个含周日的周（之前为第 0 周）
  const jan1Dow = new Date(Date.UTC(d.getUTCFullYear(), 0, 1)).getUTCDay();   // 0=周日
  const firstSunday = jan1Dow === 0 ? 1 : 8 - jan1Dow;
  const doy = Math.round((d - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
  if (doy < firstSunday) return 0;
  return Math.floor((doy - firstSunday) / 7) + 1;
}

// MySQL mode 5：周一为一周之始，第 1 周是本年第一个含周一的周；本年首个周一之前的日期
// 归入上一年最后一周（返回上一年的周序号）。
function mysqlWeekMode5(d) {
  const Y = d.getUTCFullYear();
  const jan1 = new Date(Date.UTC(Y, 0, 1));
  const jan1Off = (jan1.getUTCDay() + 6) % 7;
  const firstMonday = new Date(jan1.getTime() + (jan1Off === 0 ? 0 : 7 - jan1Off) * 86400000);
  const dMon = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000);
  if (dMon >= firstMonday) {
    return Math.floor((dMon - firstMonday) / 604800000) + 1;
  }
  const prev = new Date(Date.UTC(Y - 1, 11, 31));
  const pJan1 = new Date(Date.UTC(Y - 1, 0, 1));
  const pOff = (pJan1.getUTCDay() + 6) % 7;
  const pFirst = new Date(pJan1.getTime() + (pOff === 0 ? 0 : 7 - pOff) * 86400000);
  const pMon = new Date(prev.getTime() - ((prev.getUTCDay() + 6) % 7) * 86400000);
  return Math.floor((pMon - pFirst) / 604800000) + 1;
}

// audit17 U8-06：MySQL 列名大小写不敏感。先按精确键名取值，未命中再按
// lower-case 在行对象里找；命中返回值，找不到返回 undefined。
function rowCaseInsensitiveGet(row, name) {
  if (row === null || typeof row !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  const lower = String(name).toLowerCase();
  for (const k of Object.keys(row)) {
    if (k.toLowerCase() === lower) return row[k];
  }
  return undefined;
}

// audit20 S4-05：SELECT @@ 与 SHOW VARIABLES 共用同一份默认系统变量来源，
// 避免两张表取值/口径各自硬编码导致分歧；会话覆盖在其上叠加。
const DEFAULT_SYSVARS = {
  version: '8.0.0-jsql-neo',
  version_comment: 'jsql-neo',
  version_compile_os: 'linux',
  hostname: require('os').hostname(),
  port: 3306,
  max_connections: 151,
  sql_mode: 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION',
  autocommit: 1,
  character_set_client: 'utf8mb4',
  character_set_connection: 'utf8mb4',
  character_set_results: 'utf8mb4',
  collation_connection: 'utf8mb4_general_ci',
  transaction_isolation: 'REPEATABLE-READ',
  tx_isolation: 'REPEATABLE-READ',
  max_allowed_packet: 1048576,
  wait_timeout: 28800,
  lower_case_table_names: 0,
  sql_auto_is_null: 0,
  time_zone: 'SYSTEM',
  character_set_server: 'utf8mb4',
  character_set_database: 'utf8mb4',
  collation_server: 'utf8mb4_0900_ai_ci',
};

// SHOW VARIABLES WHERE <expr>：仅支持 Variable_name / Value 的简单比较与 LIKE 过滤。
function evalShowVarWhere(where, name, value) {
  if (!where) return true;
  const cell = (node) => {
    if (node == null) return null;
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return node;
    if (node.type === 'column') return node.name;
    if (node.type === 'value' || node.type === 'literal') return node.value;
    return undefined;
  };
  const pick = (v) => {
    if (typeof v !== 'string') return v;
    const lv = v.toLowerCase();
    if (lv === 'variable_name') return name;
    if (lv === 'value') return value;
    return v;
  };
  if (where.type === 'compare') {
    const l = pick(cell(where.left));
    const r = pick(cell(where.right));
    switch (where.op) {
      case '=': return String(l) === String(r);
      case '>': return Number(l) > Number(r);
      case '<': return Number(l) < Number(r);
      case '>=': return Number(l) >= Number(r);
      case '<=': return Number(l) <= Number(r);
      case '!=': return String(l) !== String(r);
      default: return true;
    }
  }
  if (where.type === 'like') {
    const l = pick(cell(where.operand));
    const re = new RegExp('^' + String(where.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
    return re.test(String(l));
  }
  if (where.type === 'in' && Array.isArray(where.list)) {
    const l = pick(cell(where.operand));
    const hit = where.list.some((item) => String(pick(cell(item))) === String(l));
    return where.not ? !hit : hit;
  }
  return true;
}

function resolveOperand(operand, row, ctx) {
  if (operand === null || operand === undefined) return null;
  const __isPg = !!(ctx && ctx.dialect === 'pg');
  function __divZero() {
    const err = new Error('division by zero');
    err.sqlState = '22012';
    err.code = 'ER_DIVISION_BY_ZERO';
    return err;
  }
  if (typeof operand === 'string') return resolveOperand({ type: 'column', name: operand }, row, ctx);
  // #515：嵌在标量函数/算术里的窗口聚合，其值已由 _computeWindows 逐行写回 __winKey，
  // 直接取用，不能再当普通函数/聚合求值。
  if (operand.__winKey && row) {
    const wv = row[operand.__winKey];
    return wv === undefined ? null : wv;
  }
  switch (operand.type) {
    case 'value':
    case 'literal':
      return operand.value;
    case 'binary':
      return resolveOperand(operand.operand, row, ctx);
    case 'tuple':
      return resolveTupleItems(operand, row, ctx);
    case 'interval': {
      // A21-S5-10：区间字面量求值回 PG 区间文本；字符串内联形式原样保留。
      if (operand.literal !== undefined) return operand.literal;
      const v = operand.expr ? resolveOperand(operand.expr, row, ctx) : operand.value;
      return `${v} ${String(operand.unit || '').toLowerCase()}`;
    }
    case 'sysvar': {
      const s = Object.assign({}, DEFAULT_SYSVARS, (ctx && ctx.session && ctx.session.sysvars) || {});
      const name = String(operand.name).toLowerCase();
      if (name === 'connection_id') return ctx && ctx.session ? ctx.session.connectionId : null;
      return s[name] !== undefined ? s[name] : '';
    }
    case 'column': {
      const n = operand.name;
      if (n === undefined) return undefined;
      let v = rowCaseInsensitiveGet(row, n);
      if (n.indexOf('.') !== -1) {
        const col = n.slice(n.lastIndexOf('.') + 1);
        // 只有当行完全没有带前缀的键（即行未被 _prefixRow 处理过）时才回退到裸列名。
        // 否则 `e.dept` 这种未知限定符会静默取到当前行自己的 dept，
        // 让相关子查询变成“自匹配”，EXISTS 恒为真。
        if (v === undefined && !rowHasPrefixedKeys(row)) v = rowCaseInsensitiveGet(row, col);
      }
      if (v !== undefined) return boxJsonColumnScalar(n, v, ctx);
      // 相关子查询：回退到外层行（ctx.__outer 由 _evalExists 临时注入）
      if (ctx && ctx.__outer) {
        const ov = rowCaseInsensitiveGet(ctx.__outer, n);
        if (ov !== undefined) return ov;
      }
      return undefined;
    }
    case 'arith': {
      // date + INTERVAL n UNIT / date - INTERVAL n UNIT（MySQL 区间算术）
      const lIv = operand.left && operand.left.type === 'interval';
      const rIv = operand.right && operand.right.type === 'interval';
      if ((operand.op === '+' || operand.op === '-') && (lIv || rIv)) {
        if (lIv && operand.op === '-') return null; // INTERVAL - date 无意义
        const ivNode = lIv ? operand.left : operand.right;
        const dateSide = lIv ? resolveOperand(operand.right, row, ctx) : resolveOperand(operand.left, row, ctx);
        const base = parseSqlDate(dateSide);
        if (!base) return null;
        const sign = operand.op === '-' ? -1 : 1;
        const isDateOnly = String(dateSide).trim().length <= 10;
        const d = new Date(base.getTime());
        const n = sign * Number(ivNode.value || 0);
        switch (String(ivNode.unit || '').toUpperCase()) {
          case 'DAY': case 'DAYS': d.setUTCDate(d.getUTCDate() + n); break;
          case 'WEEK': case 'WEEKS': d.setUTCDate(d.getUTCDate() + n * 7); break;
          case 'MONTH': case 'MONTHS': addMonthsClamped(d, n); break;
          case 'QUARTER': addMonthsClamped(d, n * 3); break;
          case 'YEAR': case 'YEARS': addMonthsClamped(d, n * 12); break;
          case 'HOUR': case 'HOURS': d.setUTCHours(d.getUTCHours() + n); break;
          case 'MINUTE': case 'MINUTES': d.setUTCMinutes(d.getUTCMinutes() + n); break;
          case 'SECOND': case 'SECONDS': d.setUTCSeconds(d.getUTCSeconds() + n); break;
          default: return null;
        }
        return fmtSqlDate(isDateOnly, d);
      }
      const l = resolveOperand(operand.left, row, ctx);
      const r = resolveOperand(operand.right, row, ctx);
      if (l === null || r === null || l === undefined || r === undefined) return null;
      switch (operand.op) {
        // MySQL/SQLite 里 + 永远是算术加法，字符串拼接只走 || 或 CONCAT。
        // 直接用 JS 的 l + r 会让 '5' + 5 得到 '55'（静默返回字符串），
        // 数字与字符串混合的算术会一路错下去。
        // 判据：任一侧是 number，或字符串能被完整解析为数字 → 走数值加法。
        case '+': {
          const bx = bigintExactArith(l, r, '+');
          if (bx !== undefined) return bx;
          // MySQL / SQLite 语义（已用 sqlite3 实测核对）：
          //   '5' + 5 = 10   '5' + '5' = 10   'abc' + 1 = 1   'a' + 'b' = 0
          // 任一侧是「数值」时做算术加法，另一侧非数值按 0；
          // 两侧都不是数值才是 0（JS 的 l + r 会把 '5' + 5 拼成 '55'）。
          const ln = mysqlNum(l), rn = mysqlNum(r);
          return ln + rn;
        }
        case '-': {
          const bx = bigintExactArith(l, r, '-');
          if (bx !== undefined) return bx;
          const ln = mysqlNum(l), rn = mysqlNum(r);
          return ln - rn;
        }
        case '*': {
          const bx = bigintExactArith(l, r, '*');
          if (bx !== undefined) return bx;
          const ln = mysqlNum(l), rn = mysqlNum(r);
          return ln * rn;
        }
        case '/': {
          const ln = mysqlNum(l), rn = mysqlNum(r);
          if (rn === 0) { if (__isPg) throw __divZero(); return null; }
          return ln / rn;
        }
        case '%': {
          const ln = mysqlNum(l), rn = mysqlNum(r);
          if (rn === 0) { if (__isPg) throw __divZero(); return null; }
          return ln % rn;
        }
        // MySQL 整数除法 DIV（结果向零取整）
        case 'DIV': {
          if (mysqlNum(r) === 0) { if (__isPg) throw __divZero(); return null; }
          return Math.trunc(mysqlNum(l) / mysqlNum(r));
        }
        // 位运算：先按整数归一，与 MySQL 的整数位运算语义一致
        // #290：位运算按 64 位无符号整数语义（与 MySQL 和 doc/sql-reference.md 一致）。
        // 旧的 `| 0` 路径把操作数截成 32 位有符号整数，高位全丢，
        // 且与已经改成 64 位的 ~ / << / >> 口径不一致（如 5 & ~1 会算错）。
        case '&': return fromUint64(toUint64(l) & toUint64(r));
        case '|': return fromUint64(toUint64(l) | toUint64(r));
        case '^': return fromUint64(toUint64(l) ^ toUint64(r));
        // Issue #109：移位量截断为整数并用 BigInt 精确计算（见 sqlBitShift）
        case '<<': case '>>': return sqlBitShift(l, r, operand.op);
      }
      return null;
    }
    case 'bitnot':
      // #290：位非按 64 位无符号整数语义计算。
      // 旧实现 `~(x | 0)` 先截成 32 位有符号整数，JS 的 ~ 也是 32 位有符号，
      // 于是 ~0 = -1、~5 = -6，高 32 位全丢。MySQL 的位运算结果是
      // unsigned 64-bit integer：~0 = 18446744073709551615。
      // 复用 #109 建立的 sqlBitShift 同款路径（toUint64 / fromUint64）。
      // 注意 BigInt 的 ~ 是**有符号**取反，必须再用 asUintN(64) 回绕，
      // 否则 ~0n = -1n 会被 fromUint64 原样输出成 -1。
      return fromUint64(BigInt.asUintN(64, ~toUint64(resolveOperand(operand.expr, row, ctx))));
    case 'negate': {
      const v = resolveOperand(operand.operand, row, ctx);
      if (v === null || v === undefined) return null;
      // 保精度：大整数是 BigInt，直接取负仍然是 BigInt，交给
      // finalizeResultBigInts 转成字符串输出，与正数路径一致。
      // 走 mysqlNum 会先转成 number，把 >2^53 的值弄丢精度。
      if (typeof v === 'bigint') return operand.positive ? v : -v;
      const n = mysqlNum(v);
      return operand.positive ? n : -n;
    }
    // P1-19: ON DUPLICATE KEY UPDATE 表达式赋值，如 count = count + 1
    case 'binary': {
      // binary（含算术/位运算）直接求值，不走递归（避免无限递归）
      // left/right 可能是原始值（数字/字符串）或 AST 节点；
      // 字符串在这里是列名引用（如 cnt），需用 resolveOperand 解析。
      const resolve = (v) => v != null && typeof v === 'object' ? resolveOperand(v, row, ctx) : (typeof v === 'string' ? resolveOperand({ type: 'column', name: v }, row, ctx) : v);
      const l = resolve(operand.left);
      const r = resolve(operand.right);
      if (l === null || r === null || l === undefined || r === undefined) return null;
      switch (operand.op) {
        case '+': {
          const bx = bigintExactArith(l, r, '+');
          if (bx !== undefined) return bx;
          const ln = mysqlNum(l), rn = mysqlNum(r);
          return ln + rn;
        }
        case '-': { const bx = bigintExactArith(l, r, '-'); if (bx !== undefined) return bx; return mysqlNum(l) - mysqlNum(r); }
        case '*': { const bx = bigintExactArith(l, r, '*'); if (bx !== undefined) return bx; return mysqlNum(l) * mysqlNum(r); }
        case '/': { const rn = mysqlNum(r); return rn === 0 ? null : mysqlNum(l) / rn; }
        case '%': { const rn = mysqlNum(r); return rn === 0 ? null : mysqlNum(l) % rn; }
        case 'DIV': return mysqlNum(r) === 0 ? null : Math.trunc(mysqlNum(l) / mysqlNum(r));
        // #290：位运算按 64 位无符号整数语义（与 MySQL 和 doc/sql-reference.md 一致）。
        // 旧的 `| 0` 路径把操作数截成 32 位有符号整数，高位全丢，
        // 且与已经改成 64 位的 ~ / << / >> 口径不一致（如 5 & ~1 会算错）。
        case '&': return fromUint64(toUint64(l) & toUint64(r));
        case '|': return fromUint64(toUint64(l) | toUint64(r));
        case '^': return fromUint64(toUint64(l) ^ toUint64(r));
        // Issue #109：移位量截断 + BigInt 精确计算
        case '<<': case '>>': return sqlBitShift(l, r, operand.op);
        default: return null;
      }
    }
    case 'array':
      return (operand.items || []).map(it => resolveOperand(it, row, ctx));
    case 'concat': {
      // PG `||` 字符串拼接：任一侧为 NULL 结果为 NULL；否则两侧按文本拼接。
      const l = resolveOperand(operand.left, row, ctx);
      const r = resolveOperand(operand.right, row, ctx);
      if (l === null || l === undefined || r === null || r === undefined) return null;
      return String(l) + String(r);
    }
    case 'func':
      return applyScalarFunction(operand, row, ctx);
    case 'case':
      return evaluateCaseVal(operand, row, ctx);
    // 布尔类节点出现在"取值"位置时（如 IF(status = 'paid', ...)、SUM(IF(a > b,1,0))），
    // 求值成 true/false 供上层按真值判断
    case 'compare':
    case 'in':
    case 'isNull':
    case 'isTruth':
    case 'isDistinct':
    case 'exists':
    case 'regexp':
    case 'like':
    case 'similarTo':
    case 'soundsLike':
    case 'between':
      return evaluateExpr(operand, row, ctx);
    case 'and': {
      const a = sqlTruthy(resolveOperand(operand.left, row, ctx));
      const b = sqlTruthy(resolveOperand(operand.right, row, ctx));
      return sqlAnd(a, b);
    }
    case 'or': {
      const a = sqlTruthy(resolveOperand(operand.left, row, ctx));
      const b = sqlTruthy(resolveOperand(operand.right, row, ctx));
      return sqlOr(a, b);
    }
    case 'xor': {
      const a = sqlTruthy(resolveOperand(operand.left, row, ctx));
      const b = sqlTruthy(resolveOperand(operand.right, row, ctx));
      return sqlXor(a, b);
    }
    case 'not': {
      const v = sqlTruthy(resolveOperand(operand.expr, row, ctx));
      return v === null ? null : (v ? 0 : 1);
    }
    case 'unit': {
      // 裸时间单位（MONTH / DAY …）：优先当列取，取不到就返回单位名本身
      const lower = String(operand.name).toLowerCase();
      const v = row ? row[lower] : undefined;
      return v !== undefined ? v : String(operand.name).toUpperCase();
    }
    case 'param': {
      // 原生 ? 占位符。executeSQL 默认会先用 applyParams 内联替换，
      // 只有在显式传入 ctx.params 时才走这条路径。
      const params = ctx && ctx.params;
      if (params == null) return undefined;
      if (operand.index === '??') {
        return typeof params === 'object' && !Array.isArray(params) ? params['@@'] : undefined;
      }
      const i = operand.index != null && operand.index !== '??' ? operand.index - 1 : (operand.position || 0);
      return Array.isArray(params) ? params[i] : params[i];
    }
    case 'cast': {
      const v = resolveOperand(operand.expr, row, ctx);
      return applyCast(v, operand.dataType, !!(ctx && ctx.dialect === 'pg'));
    }
    case 'jsonAccess': {
      let base = resolveOperand(operand.operand, row, ctx);
      if (base === null || base === undefined) return null;
      // JSON 列可能以字符串形式存储，先解析
      if (typeof base === 'string') {
        try { base = JSON.parse(base); } catch (e) { return null; }
      }
      // '$' 开头是 JSONPath（MySQL 5.7+ 的写法，`d->>'$.name'`、`d->>'$.a.b'`）。
      // 此前把它当字面键名去取（v['$.name']），于是文档里那条示例永远返回 null。
      if (!operand.isPath && typeof operand.key === 'string' && operand.key.trim().charAt(0) === '$') {
        const jv = jsonPathGet(base, operand.key.trim());
        if (jv === null || jv === undefined) return null;
        if (operand.asText) return typeof jv === 'object' ? JSON.stringify(jv) : String(jv);
        return jsonRawValue(jv);
      }
      const keys = operand.isPath ? parsePgPath(operand.key) : [operand.key];
      let v = base;
      for (const key of keys) {
        if (v === null || v === undefined) return null;
        if (Array.isArray(v)) {
          const idx = Number(key);
          v = Number.isInteger(idx) ? (idx < 0 ? v[v.length + idx] : v[idx]) : undefined;
        } else if (typeof v === 'object') {
          v = v[key];
        } else {
          return null;
        }
      }
      if (v === undefined) return null;
      if (operand.asText) {
        if (v === null) return null;
        return typeof v === 'object' ? JSON.stringify(v) : String(v);
      }
      return jsonRawValue(v);
    }
    case 'jsonContains': {
      const l = resolveOperand(operand.left, row, ctx);
      const r = resolveOperand(operand.right, row, ctx);
      const res = jsonContains(l, r, operand.op === '<@');
      return operand.not ? !res : res;
    }
    case 'jsonKeyExists': {
      const base = resolveOperand(operand.operand, row, ctx);
      const res = jsonKeyExists(base, operand.keys, operand.mode);
      return operand.not ? !res : res;
    }
    case 'quantified': {
      // = ANY / > ALL (SELECT ...) —— 需先由执行层物化成 operand._list
      const tupleL = !!(operand.operand && operand.operand.type === 'tuple');
      const L = tupleL ? resolveTupleItems(operand.operand, row, ctx) : resolveOperand(operand.operand, row, ctx);
      const list = operand._list || [];
      if (list.length === 0) return operand.quantifier === 'ALL';
      const results = list.map(x => {
        if (tupleL) {
          const R = Array.isArray(x) ? x : resolveTupleItems(x, row, ctx);
          const lex = tupleLexCmp(L, R);
          if (lex === null) return null;
          return tupleOpResult(lex, operand.op);
        }
        const v = L;
        if (v === null || x === null || x === undefined) return false;
        const fn = OPERATORS[operand.op];
        return fn ? fn(v, x) : false;
      });
      if (operand.quantifier === 'ALL') {
        if (results.some(r => r === null)) return null;
        return results.every(Boolean);
      }
      if (results.some(r => r === true)) return true;
      if (results.some(r => r === null)) return null;
      return false;
    }
    case 'subquery':
      // 相关子查询：值由 _evalCorrelated 按外层行算好写回 _value。
      // #520 延伸：聚合参数 / DISTINCT / 窗口 ORDER BY 等同步路径无法 await，
      // 由执行层在 async 上下文逐行求值后写入 _corrRowCache（WeakMap<row, value>），
      // 这里优先读当前行的缓存，避免所有行共享同一个物化 _value。
      if (operand._corrRowCache instanceof WeakMap && row && operand._corrRowCache.has(row)) {
        return operand._corrRowCache.get(row);
      }
      return operand._value !== undefined ? operand._value : null;
    case 'aggregate':
      return undefined;
    default:
      return undefined;
  }
}

/** 解析 SQL 里的日期文本（'YYYY-MM-DD' / 'YYYY-MM-DD HH:MM:SS' / Date）
 *  时区基准：无时区标记按 UTC 墙上时间（不再用 new Date(s) 的本地时区解析）。
 *  带 Z / ±HH:MM 标记的先换算成绝对时刻。 */
function parseSqlDate(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  // #170：数值按 Unix 秒解释（0 = 1970-01-01），与 FROM_UNIXTIME 一致。
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    const d = new Date(v * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const ms = parseUtcWallClock(String(v));
  return ms === null ? null : new Date(ms);
}

/** 严格日历校验版日期解析：与 DATE()/CAST(... AS DATE) 同一口径。
 *  输入串解析后若 JS Date 把非法日号跨月/跨年滚动（如 2020-02-30 → 03-01），
 *  说明该日历日不存在，返回 null；合法日期才返回 Date 实例。 */
function parseSqlDateStrict(v) {
  const d = parseSqlDate(v);
  if (!d) return null;
  if (typeof v !== 'string') return d;
  const m = v.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\.(\d+))?(.*)$/);
  if (!m) return null;
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() + 1 !== +m[2] || d.getUTCDate() !== +m[3]) return null;
  return d;
}

/** 把数值日期号按 YYMMDD / YYYYMMDD 解析成严格日历 Date（MySQL TO_DAYS/TO_SECONDS
 *  口径；此前数值被当成 Unix 秒 epoch 解释，950501 落到 1970-01-01 附近）。 */
function parseNumericDate(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const digits = String(Math.trunc(Math.abs(v)));
  let y, mo, da;
  if (digits.length === 6) {
    const yy = Number(digits.slice(0, 2));
    y = yy >= 70 ? 1900 + yy : 2000 + yy;
    mo = Number(digits.slice(2, 4)); da = Number(digits.slice(4, 6));
  } else if (digits.length === 8) {
    y = Number(digits.slice(0, 4)); mo = Number(digits.slice(4, 6)); da = Number(digits.slice(6, 8));
  } else return null;
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const d = new Date(Date.UTC(y, mo - 1, da));
  if (d.getUTCFullYear() !== y || d.getUTCMonth() + 1 !== mo || d.getUTCDate() !== da) return null;
  return d;
}

/** #562：解析纯 TIME 串 '[-]HH:MM[:SS][.frac]'；按 1970-01-01 的 UTC 时间承载，
 *  仅供 HOUR/MINUTE/SECOND/TIME_TO_SEC 等时间部件函数使用，不参与日期解析。
 *  MySQL TIME 取值范围 -838:59:59 ~ 838:59:59；小时是「时长」分量而非钟点，
 *  允许 0..838；负号记录在内部 neg 标记上，不进入 Date 分量。 */
function parseSqlTimeOnly(v) {
  if (v === null || v === undefined || v instanceof Date) return null;
  const m = String(v).trim().match(/^(-?)(\d{1,3}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/);
  if (!m) return null;
  // MySQL 内部 TIME 的 hour/minute/second 字段均为无符号，负号只留在内部 neg 标记上；
  // HOUR/MINUTE/SECOND 提取一律返回绝对值分量（负号不带到返回值）。
  const neg = m[1] === '-';
  const h = +m[2], mi = +m[3], sec = m[4] === undefined ? 0 : +m[4];
  if (h > 838 || mi > 59 || sec > 59) return null;
  const ms = m[5] === undefined ? 0 : Math.floor(+('0.' + m[5]) * 1000);
  // 按绝对毫秒构造 Date；小时 > 23 会被 Date 按日进位，原始分量挂在实例上，
  // 由 timeOnlyParts() 读取，避免 getUTCHours() 回绕丢小时。
  const d = new Date(h * 3600000 + mi * 60000 + sec * 1000 + ms);
  d.__jsqlTime = { neg, h, mi, sec, ms };
  return d;
}

/** 读取纯 TIME 解析结果的时分秒/符号分量；非 TIME 承载的 Date 回退到 UTC 取值器。 */
function timeOnlyParts(d) {
  if (d && d.__jsqlTime) return d.__jsqlTime;
  return { neg: false, h: d.getUTCHours(), mi: d.getUTCMinutes(), sec: d.getUTCSeconds(), ms: d.getUTCMilliseconds() };
}

/** 'YYYY-MM-DD[ HH:MM[:SS]]' 无时区 → UTC 墙上时间的毫秒；带时区标记则按标记换算。
 *  非法返回 null。与 date-types 的解析保持一致，避免两套口径。 */
/** 'Z' / '±HH:MM' / '±HHMM' → 相对 UTC 的分钟偏移；无标记或非法返回 null */
function tzOffsetMinutes(rest) {
  let s = String(rest == null ? '' : rest).trim();
  if (s.startsWith('.')) s = s.replace(/^\.\d+/, '');
  if (s === 'Z' || s === 'z') return 0;
  const m = s.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return null;
  const hh = parseInt(m[2], 10), mm = parseInt(m[3], 10);
  if (hh > 23 || mm > 59) return null;
  return (m[1] === '-' ? -1 : 1) * (hh * 60 + mm);
}

/** CONVERT_TZ 时区名 → 相对 UTC 的分钟偏移。先认固定偏移 ±HH:MM / Z，再落常用 IANA 名
 *  （标准时间偏移，不做夏令时换算）；无法识别返回 null。 */
const TZ_NAME_MINUTES = {
  UTC: 0, GMT: 0, 'Etc/UTC': 0, 'Etc/GMT': 0, Z: 0,
  'America/New_York': -300, 'America/Chicago': -360, 'America/Denver': -420,
  'America/Los_Angeles': -480, 'America/Sao_Paulo': -180,
  'Europe/London': 0, 'Europe/Paris': 60, 'Europe/Berlin': 60, 'Europe/Moscow': 180,
  'Asia/Shanghai': 480, 'Asia/Hong_Kong': 480, 'Asia/Tokyo': 540, 'Asia/Singapore': 480,
  'Australia/Sydney': 600,
};
function tzToMinutes(name) {
  if (name == null) return null;
  const s = String(name).trim();
  if (TZ_NAME_MINUTES[s] !== undefined) return TZ_NAME_MINUTES[s];
  return tzOffsetMinutes(s);
}

function parseUtcWallClock(str) {
  const s = String(str == null ? '' : str).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?)?(.*)$/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], day = +m[3];
  const h = m[4] === undefined ? 0 : +m[4];
  const mi = m[5] === undefined ? 0 : +m[5];
  const sec = m[6] === undefined ? 0 : +m[6];
  const frac = m[7] === undefined ? 0 : Math.floor(+('0.' + m[7]) * 1000);
  // 月份/日号越界非法；日号溢出当月天数沿用 JS 归一行为（2026-02-29 → 2026-03-01）
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  if (h > 23 || mi > 59 || sec > 59) return null;
  let ms = Date.UTC(y, mo - 1, day, h, mi, sec, frac);
  const rest = (m[8] || '').trim();
  if (rest !== '') {
    const tz = tzOffsetMinutes(rest);
    if (tz === null) return null;
    ms -= tz * 60000;
  }
  return ms;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 年内日序（1 起）：按 UTC 日历日计算，先把时分秒毫秒归零，避免时间分量
 *  经 Math.round(epoch ms / 86400000) 在中午后被四舍五入到次日。 */
function dayOfYearUtc(d) {
  const dayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return Math.floor((dayMs - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
}

/** 解析 PERIOD_ADD / PERIOD_DIFF 的周期参数（YYMM 或 YYYYMM）。
 *  两位年份按 MySQL 窗口 70-99→1970-1999、00-69→2000-2069 换算；
 *  返回 { year, month, twoDigit }，非法返回 null。 */
function parsePeriodMonths(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{2}|\d{4})(\d{2})$/);
  if (!m) return null;
  let year;
  if (m[1].length === 4) year = Number(m[1]);
  else { const yy = Number(m[1]); year = yy >= 70 ? 1900 + yy : 2000 + yy; }
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year, month, twoDigit: m[1].length === 2 };
}

/** UTC 墙上时间的 'YYYY-MM-DD HH:mm:ss'（引擎统一基准；会话时区固定为 UTC） */
function sqlLocalDateTime(d = new Date()) {
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + ' ' +
    pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
}

/** 按 fsp 精度（0..6）给整秒墙上时间串补小数秒；prec 缺省/非法/0 时返回整秒。 */
function withFsp(base, now, prec) {
  if (prec == null) return base;
  const p = Number(prec);
  if (!Number.isFinite(p)) return base;
  const digits = Math.min(Math.max(Math.trunc(p), 0), 6);
  if (digits === 0) return base;
  const micros = now.getUTCMilliseconds() * 1000;
  return base + '.' + String(micros).padStart(6, '0').slice(0, digits);
}

/** 按输入形态回写日期（UTC）：纯日期返回 YYYY-MM-DD，带时间返回 YYYY-MM-DD HH:MM:SS；
 *  fracMicros（0..999999，亚毫秒微秒分量）非零时附加小数秒。 */
function fmtSqlDate(dateOnly, d, fracMicros) {
  const ymd = String(d.getUTCFullYear()).padStart(4, '0') + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  if (dateOnly) return ymd;
  let out = ymd + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  if (fracMicros && fracMicros > 0) {
    out += '.' + String(fracMicros).padStart(6, '0').replace(/0+$/, '');
  }
  return out;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/** 可作为裸关键字出现的时间单位（TIMESTAMPDIFF(MONTH, a, b) / DATE_ADD 的 INTERVAL n unit） */
const TIME_UNITS = new Set([
  'MICROSECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR',
  'SECONDS', 'MINUTES', 'HOURS', 'DAYS', 'WEEKS', 'MONTHS', 'YEARS',
]);

/** MySQL DATE_FORMAT 的 % 说明符（全部取 UTC 部件，与落库值一致） */
function strftime(d, fmt, source) {
  const h12 = ((d.getUTCHours() % 12) || 12);
  const day = d.getUTCDate();
  // #564：补齐 MySQL DATE_FORMAT 标准说明符；未知说明符不再原样残留。
  const ordinal = (day % 100 >= 11 && day % 100 <= 13) ? 'th'
    : ({ 1: 'st', 2: 'nd', 3: 'rd' })[day % 10] || 'th';
  // Date 只有毫秒精度；原始字符串带更多分数位时从字符串取足 6 位微秒。
  let micros = String(d.getUTCMilliseconds()).padStart(3, '0') + '000';
  if (typeof source === 'string') {
    const fm = source.match(/\.(\d+)/);
    if (fm) micros = (fm[1] + '000000').slice(0, 6);
  }
  const isoWeek = pgDatePart('week', d);
  const sundayYear = new Date(d.getTime());
  sundayYear.setUTCDate(sundayYear.getUTCDate() - mysqlWeekMode0(d));
  const thu = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), day));
  thu.setUTCDate(thu.getUTCDate() - ((thu.getUTCDay() + 6) % 7) + 3);
  const hms = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  const map = {
    '%Y': String(d.getUTCFullYear()).padStart(4, '0'), '%y': pad2(d.getUTCFullYear() % 100),
    '%m': pad2(d.getUTCMonth() + 1), '%c': String(d.getUTCMonth() + 1),
    '%d': pad2(day), '%e': String(day),
    '%H': pad2(d.getUTCHours()), '%k': String(d.getUTCHours()),
    '%h': pad2(h12), '%I': pad2(h12), '%l': String(h12),
    '%i': pad2(d.getUTCMinutes()), '%S': pad2(d.getUTCSeconds()), '%s': pad2(d.getUTCSeconds()),
    '%p': d.getUTCHours() < 12 ? 'AM' : 'PM',
    '%M': MONTH_NAMES[d.getUTCMonth()], '%b': MONTH_NAMES[d.getUTCMonth()].slice(0, 3),
    '%W': DAY_NAMES[d.getUTCDay()], '%a': DAY_NAMES[d.getUTCDay()].slice(0, 3),
    '%w': String(d.getUTCDay()),
    '%j': String(dayOfYearUtc(d)).padStart(3, '0'),
    '%f': micros, '%T': hms,
    '%r': pad2(h12) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()) + ' ' + (d.getUTCHours() < 12 ? 'AM' : 'PM'),
    '%D': String(day) + ordinal,
    '%U': String(mysqlWeekMode0(d)), '%u': String(isoWeek),
    '%V': String(isoWeek), '%v': String(isoWeek),
    '%X': String(sundayYear.getUTCFullYear()), '%x': String(thu.getUTCFullYear()),
    '%%': '%',
  };
  return String(fmt).replace(/%[A-Za-z%]/g, (m) => (m in map ? map[m] : m));
}

/** PG 日期格式串（YYYY-MM-DD / HH24:MI:SS）→ MySQL 的 % 说明符 */
function pgFmtToMysql(fmt) {
  const s = String(fmt);
  if (s.indexOf('%') !== -1) return s;
  // 长模式先替换成占位符，避免被短模式（MM 吃掉 MMMM）误匹配；
  // PG 混用大小写的 Month/Mon/Day 与大写 MMMM/MMM/DDDD/DDD 同口径归一。
  const rules = [
    [/Month/g, '\u0015'], [/Mon/g, '\u0016'], [/Day/g, '\u0017'],
    [/YYYY/g, '\u0001'], [/YY/g, '\u0002'],
    [/MMMM/g, '\u0003'], [/MMM/g, '\u0004'], [/MM/g, '\u0005'],
    [/DDDD/g, '\u0006'], [/DDD/g, '\u0007'], [/DD/g, '\u0008'],
    [/HH24/g, '\u0009'], [/HH12/g, '\u0010'], [/HH/g, '\u0011'],
    [/MI/g, '\u0012'], [/SS/g, '\u0013'],
    [/AM/g, '\u0014'], [/PM/g, '\u0014'],
  ];
  let out = s;
  for (const [re, ch] of rules) out = out.replace(re, ch);
  const back = { '\u0001': '%Y', '\u0002': '%y', '\u0003': '%M', '\u0004': '%b', '\u0005': '%m',
    '\u0006': '%W', '\u0007': '%a', '\u0008': '%d', '\u0009': '%H', '\u0010': '%h', '\u0011': '%H',
    '\u0012': '%i', '\u0013': '%S', '\u0014': '%p',
    '\u0015': '%M', '\u0016': '%b', '\u0017': '%W' };
  return out.replace(/[\u0001-\u0017]/g, (c) => back[c] || c);
}

/** STR_TO_DATE / TO_DATE：按格式串反解出 Date */
function strToDate(s, fmt) {
  // 复合说明符先展开为原子说明符：%r = hh:mm:ss AM/PM，%T = HH:mm:ss
  let fmtStr = String(fmt || '')
    .replace(/%r/g, '%h:%i:%s %p')
    .replace(/%T/g, '%H:%i:%s');
  const spec = {
    Y: '(\\d{4})', y: '(\\d{2})', m: '(\\d{1,2})', c: '(\\d{1,2})',
    d: '(\\d{1,2})', e: '(\\d{1,2})',
    H: '(\\d{1,2})', k: '(\\d{1,2})', h: '(\\d{1,2})', I: '(\\d{1,2})', l: '(\\d{1,2})',
    i: '(\\d{1,2})', S: '(\\d{1,2})', s: '(\\d{1,2})', f: '(\\d{1,6})',
    M: '([A-Za-z]+)', b: '([A-Za-z]+)', p: '(?:AM|PM|am|pm)?',
    W: '([A-Za-z]+)', a: '([A-Za-z]+)',
  };
  let pattern = '';
  const order = [];
  for (let i = 0; i < fmtStr.length;) {
    if (fmtStr[i] === '%' && i + 1 < fmtStr.length) {
      const c = fmtStr[i + 1];
      if (c === '%') { pattern += '%'; i += 2; continue; }
      if (spec[c]) { pattern += spec[c]; order.push(c); i += 2; continue; }
      pattern += c; i += 2; continue;
    }
    pattern += fmtStr[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i++;
  }
  const m = new RegExp('^' + pattern + '$').exec(String(s));
  if (!m) return null;
  let year = 1970, month = 0, day = 1, hour = 0, min = 0, sec = 0;
  let invalid = false;
  const inRange = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
  order.forEach((c, idx) => {
    const v = m[idx + 1];
    if (v === undefined) return;
    const num = Number(v);
    switch (c) {
      case 'Y': year = num; if (!inRange(year, 0, 9999)) invalid = true; break;
      case 'y': year = num < 70 ? 2000 + num : 1900 + num; break;
      case 'm': case 'c': month = num - 1; if (!inRange(num, 1, 12)) invalid = true; break;
      case 'M': case 'b': {
        const mi = MONTH_NAMES.findIndex((x) => x.toLowerCase().startsWith(String(v).toLowerCase().slice(0, 3)));
        // #559：未知月份名必须判非法，不能静默落到默认的 1 月
        if (mi < 0) invalid = true;
        else month = mi;
        break;
      }
      case 'd': case 'e': day = num; if (!inRange(num, 1, 31)) invalid = true; break;
      // %W/%a 星期名：解析识别，不参与日期分量（与 MySQL 一致，星期由年月日决定）
      case 'W': case 'a': break;
      // %f 微秒：Date 仅保留毫秒精度，分量不在此回写（解析成功即不判非法）
      case 'f': break;
      case 'H': case 'k': hour = num; if (!inRange(num, 0, 23)) invalid = true; break;
      case 'h': case 'I': case 'l': {
        if (!inRange(num, 1, 12)) { invalid = true; break; }
        const hh = num % 12;
        hour = /pm/i.test(String(s)) ? hh + 12 : hh;
        break;
      }
      case 'i': min = num; if (!inRange(num, 0, 59)) invalid = true; break;
      case 'S': case 's': sec = num; if (!inRange(num, 0, 59)) invalid = true; break;
      default: break;
    }
  });
  if (invalid) return null;
  // 无时区 → UTC 墙上时间（与 parseSqlDate 一致）
  const d = new Date(Date.UTC(year, month, day, hour, min, sec));
  if (Number.isNaN(d.getTime())) return null;
  // 回读校验：JS 会把 2 月 30 日归一到 3 月 1 日；MySQL 对非法日历日期返回 NULL
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day ||
      d.getUTCHours() !== hour || d.getUTCMinutes() !== min || d.getUTCSeconds() !== sec) return null;
  return d;
}

/** PG DATE_PART / EXTRACT 的部件取值（UTC 部件） */
function pgDatePart(part, d) {
  switch (String(part).toLowerCase()) {
    case 'year': case 'y': return d.getUTCFullYear();
    case 'month': case 'mon': case 'mm': return d.getUTCMonth() + 1;
    case 'day': case 'dd': case 'd': return d.getUTCDate();
    case 'hour': case 'hh': return d.getUTCHours();
    case 'minute': case 'mi': return d.getUTCMinutes();
    case 'second': case 'ss': return d.getUTCSeconds();
    case 'dow': return d.getUTCDay();
    case 'doy': return Math.round((d - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
    case 'quarter': return Math.floor(d.getUTCMonth() / 3) + 1;
    case 'epoch': return Math.floor(d.getTime() / 1000);
    case 'week': {
      // ISO 8601 周序号
      const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const dayNr = (t.getUTCDay() + 6) % 7;
      t.setUTCDate(t.getUTCDate() - dayNr + 3);
      const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
      const fdayNr = (firstThursday.getUTCDay() + 6) % 7;
      firstThursday.setUTCDate(firstThursday.getUTCDate() - fdayNr + 3);
      return 1 + Math.round((t - firstThursday) / (7 * 86400000));
    }
    default: return null;
  }
}

/**
 * 按自然月推进并在月末做「钳制」，对齐 MySQL 的日期加减语义。
 * JS 的 setMonth()/setFullYear() 会溢出（2023-01-31 +1 月 → 2023-03-03），
 * 而 MySQL 会把超出目标月天数的日期夹到当月最后一天（→ 2023-02-28）。
 * 先 setDate(1) 再切月，避免切换过程中先溢出再被钳制。
 */
function addMonthsClamped(d, n) {
  const day = d.getUTCDate();
  const t = new Date(d.getTime());
  t.setUTCDate(1);
  t.setUTCMonth(t.getUTCMonth() + n);
  const lastDay = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, lastDay));
  d.setTime(t.getTime());
  return d;
}

/** 解析复合 INTERVAL 值串（YEAR_MONTH '1-2'、HOUR_MINUTE '10:30'、DAY_HOUR '1 12' …）。
 *  返回 { months, ms }；非复合单位或非法串返回 null。 */
function parseCompositeInterval(unit, raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === '') return null;
  const parts = s.split(/[\s:-]+/).map(Number);
  if (parts.some(x => !Number.isFinite(x))) return null;
  switch (unit) {
    case 'YEAR_MONTH':
      if (parts.length !== 2) return null;
      return { months: parts[0] * 12 + parts[1], ms: 0 };
    case 'DAY_HOUR':
      if (parts.length === 2) return { months: 0, ms: parts[0] * 86400000 + parts[1] * 3600000 };
      if (parts.length === 3) return { months: 0, ms: parts[0] * 86400000 + parts[1] * 3600000 + parts[2] * 60000 };
      return null;
    case 'DAY_MINUTE':
      if (parts.length < 2 || parts.length > 3) return null;
      return { months: 0, ms: parts[0] * 86400000 + parts[1] * 3600000 + (parts[2] || 0) * 60000 };
    case 'DAY_SECOND':
      if (parts.length < 2 || parts.length > 4) return null;
      return { months: 0, ms: parts[0] * 86400000 + parts[1] * 3600000 + parts[2] * 60000 + (parts[3] || 0) * 1000 };
    case 'HOUR_MINUTE':
      if (parts.length !== 2) return null;
      return { months: 0, ms: parts[0] * 3600000 + parts[1] * 60000 };
    case 'HOUR_SECOND':
      if (parts.length < 2 || parts.length > 3) return null;
      return { months: 0, ms: parts[0] * 3600000 + parts[1] * 60000 + (parts[2] || 0) * 1000 };
    case 'MINUTE_SECOND':
      if (parts.length !== 2) return null;
      return { months: 0, ms: parts[0] * 60000 + parts[1] * 1000 };
    default:
      return null;
  }
}

/** PG AGE(from, to) 的间隔文本：'6 years 7 mons 11 days' */
function pgAge(from, to) {
  let years = to.getUTCFullYear() - from.getUTCFullYear();
  let months = to.getUTCMonth() - from.getUTCMonth();
  let days = to.getUTCDate() - from.getUTCDate();
  if (days < 0) {
    months -= 1;
    days += new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 0)).getUTCDate();
  }
  if (months < 0) { years -= 1; months += 12; }
  return `${years} years ${months} mons ${days} days`;
}

/**
 * 数学定义域外的输入（SQRT(-1) / POWER(-2,0.5) 等）在 JS 里会得到
 * NaN / Infinity。MySQL 语义应返回 NULL；NaN 还会通过后续算术与聚合
 * 继续传播，且 JSON.stringify(NaN) === 'null' 会在序列化时把问题藏起来。
 * 统一在这里拦掉（#65）。
 */
function finiteOrNull(x) {
  return (typeof x === 'number' && !Number.isFinite(x)) ? null : x;
}

/** 整数语义、必须用 BigInt 精确算的数学函数（见 applyScalarFunction）。 */
const INTEGER_MATH_FNS = new Set([
  'ABS', 'SIGN', 'FLOOR', 'CEIL', 'CEILING', 'ROUND', 'TRUNCATE', 'MOD',
  'POWER', 'POW',
]);

/** 入参需要 number（不能是 BigInt）的数学标量函数，见 applyScalarFunction。 */
const MATH_SCALAR_FNS = new Set([
  'ABS', 'SIGN', 'SQRT', 'POWER', 'POW', 'FLOOR', 'CEIL', 'CEILING', 'MOD',
  'ROUND', 'TRUNCATE', 'LOG', 'LOG10', 'LOG2', 'LN', 'EXP',
  'SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN', 'ATAN2',
  'DEGREES', 'RADIANS', 'COT',
]);
// NULLIF 等场景需要 SQL 风格的等值比较：数字与数字字符串按数值比较，
// 不能用 JS 的 ===（1 === '1' 为 false，而 MySQL 里 1 = '1' 为真）。
function sqlValuesEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  // MySQL 中 TRUE 即 1、FALSE 即 0，布尔要参与数值归一（NULLIF 等场景）。
  const asNum = v => typeof v === 'boolean' ? (v ? 1 : 0) : v;
  const numeric = v => typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean'
    || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
  const hasNumericOperand = typeof a === 'number' || typeof a === 'bigint' || typeof a === 'boolean'
    || typeof b === 'number' || typeof b === 'bigint' || typeof b === 'boolean';
  if (hasNumericOperand && numeric(a) && numeric(b)) return Number(asNum(a)) === Number(asNum(b));
  return String(a) === String(b);
}

// 判断表达式节点是否带有 BINARY 语义（BINARY x / CAST(x AS BINARY)）；
// LIKE / REGEXP 默认大小写不敏感，带 BINARY 时必须按字节大小写敏感比较。
function isBinaryNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'binary') return true;
  if (node.type === 'cast') {
    const dt = typeof node.dataType === 'string' ? node.dataType : '';
    return /\b(BINARY|VARBINARY|BLOB)\b/i.test(dt);
  }
  return false;
}

function applyScalarFunction(fnNode, row, ctx) {
  const name = (fnNode.name || '').toUpperCase();
  const rawArgs = fnNode.args || [];
  // INTERVAL n UNIT 是语法结构而非普通值，原样传给 DATE_ADD / DATE_SUB
  const args = rawArgs.map(a => (a && a.type === 'interval')
    ? { __interval: true, value: a.expr ? resolveOperand(a.expr, row, ctx) : a.value, raw: a.raw, unit: a.unit }
    : resolveOperand(a, row, ctx));

  // >2^53 的整数在 jsql 内部是 BigInt（issue #38）。Math.* 不接受 BigInt，
  // 直接传会抛 "Cannot convert a BigInt value to a number"；一律降级成
  // number 又会把 MOD(9007199254740993, 2) 算成 0（正确是 1）—— 静默错值
  // 比抛错更糟。所以分两类：
  //   a) 整数语义的函数走 BigInt 精确路径，保留精度；
  //   b) 真正的浮点运算（SQRT/LOG/三角…）降级为 number，MySQL 下本就返回 DOUBLE。
  if (args.length && args.some(a => typeof a === 'bigint') && INTEGER_MATH_FNS.has(name)) {
    const v = args[0];
    if (typeof v === 'bigint') {
      switch (name) {
        case 'ABS': return v < 0n ? -v : v;
        case 'SIGN': return v > 0n ? 1 : (v < 0n ? -1 : 0);
        case 'FLOOR': case 'CEIL': case 'CEILING':
          return v;   // 整数本身就是它的 floor/ceil/round
        case 'ROUND': case 'TRUNCATE': {
          const d = args[1];
          if (d == null || d === 0 || d === 0n) return v;
          const di = typeof d === 'bigint' ? Number(d) : Math.trunc(Number(d));
          if (!Number.isFinite(di) || di >= 0) return v;
          const factor = 10n ** BigInt(-di);
          const q = v / factor;
          if (name === 'TRUNCATE') return q * factor;
          const r = v % factor;
          const ar = r < 0n ? -r : r;
          let rounded = q;
          if (ar * 2n >= factor) rounded += (v < 0n ? -1n : 1n);
          return rounded * factor;
        }
        case 'MOD': {
          const d = args[1];
          if (d == null || d === 0 || d === 0n) return null;
          if (typeof d === 'bigint') return v % d;
          const dn = Number(d);
          if (!Number.isFinite(dn)) return null;
          if (Number.isInteger(dn)) return v % BigInt(dn);
          // 小数除数：MySQL 按浮点语义求值，避免 BigInt(Math.trunc(...)) 截断为 0
          // 以及大整数经 Number() 丢失精度。用整数缩放保持精确余数。
          const decimals = (String(dn).split('.')[1] || '').length;
          const scale = 10 ** decimals;
          const dInt = BigInt(Math.round(dn * scale));
          if (dInt === 0n) return null;
          const remScaled = (v * BigInt(scale)) % dInt;
          return Number(remScaled) / scale;
        }
        case 'POWER': case 'POW': {
          const e = args[1];
          if (typeof e === 'bigint' || (typeof e === 'number' && Number.isInteger(e) && e >= 0)) {
            return v ** BigInt(e);
          }
          break;  // 非整数指数 → 落到下面的浮点路径
        }
      }
    }
  }
  if (MATH_SCALAR_FNS.has(name)) {
    for (let i = 0; i < args.length; i++) {
      if (typeof args[i] === 'bigint') args[i] = Number(args[i]);
    }
  }
  const session = ctx && ctx.session;
  if (ctx && ctx.functions && Object.prototype.hasOwnProperty.call(ctx.functions, name)) {
    return ctx.functions[name].apply(null, args);
  }
  switch (name) {
    // 🎄 圣诞彩蛋：SELECT xmas() / noel() / christmas()
    case 'XMAS': case 'NOEL': case 'CHRISTMAS': return require('./xmas').MESSAGE;
    // 🎆 元旦彩蛋：SELECT new_year() / newyear()
    case 'NEW_YEAR': case 'NEWYEAR': return require('./newyear').MESSAGE;
    case 'VERSION': {
      // S5-12：PG 方言返回与握手 server_version 同源的 PG 版本串；MySQL 口径保持旧串。
      const pkgVersion = (() => { try { return require('../package.json').version; } catch (_) { return '0.0.0'; } })();
      if (ctx && ctx.dialect === 'pg') return `16.4 (jsql-neo ${pkgVersion})`;
      return '8.0.0-jsql-neo';
    }
    case 'PI': return Math.PI;
    case 'LAST_INSERT_ID':
    case 'LAST_INSERT_ROWID': {
      if (args.length > 0) {
        if (session) session.lastInsertId = args[0];
        return args[0];
      }
      return session && session.lastInsertId !== undefined ? session.lastInsertId : 0;
    }
    case 'ROW_COUNT': return session && session.rowCount !== undefined ? session.rowCount : 0;
    case 'FOUND_ROWS': return session && session.foundRows !== undefined ? session.foundRows : 0;
    case 'CONNECTION_ID': return session && session.connectionId !== undefined ? session.connectionId : 0;
    case 'DATABASE': case 'SCHEMA': return session && session.currentDb ? session.currentDb : null;
    // MySQL 语义：CURRENT_USER()/USER()/SESSION_USER()/SYSTEM_USER() 返回当前会话 `user@host`；
    // 无会话上下文（直连内存引擎、未握手）时回退 `root@%`。
    case 'CURRENT_USER': case 'USER': case 'SESSION_USER': case 'SYSTEM_USER': case 'CURRENT_ROLE': {
      const u = session && session.user ? String(session.user) : 'root';
      // PG 语义只返回角色名；仅当会话显式带主机时才拼 MySQL 口径的 `user@host`。
      return session && session.host ? `${u}@${String(session.host)}` : u;
    }
    // PG 探测函数：current_database() 返回连接库名；current_schema() 返回当前 schema（默认 public）。
    case 'CURRENT_DATABASE': return session && session.currentDb ? session.currentDb : null;
    case 'CURRENT_SCHEMA': return (session && session.currentSchema) || 'public';
    // NOW() / CURDATE() / CURTIME() 返回 **UTC 墙上时间**（引擎会话时区固定为 UTC）。
    // 落库的日期字面量也按 UTC 基准，两者必须同一口径，否则 NOW() 写入值与
    // 字面量比较会错开整个主机时区偏移。
    case 'NOW': case 'CURRENT_TIMESTAMP': {
      const now = new Date();
      return withFsp(sqlLocalDateTime(now), now, args[0]);
    }
    case 'CURDATE': case 'CURRENT_DATE': return sqlLocalDateTime().slice(0, 10);
    case 'CURTIME': {
      const now = new Date();
      return withFsp(sqlLocalDateTime(now).slice(11, 19), now, args[0]);
    }
    // MySQL 标准日期时间函数：SYSDATE / LOCALTIME / LOCALTIMESTAMP 与 NOW 同值；
    // UTC_DATE / UTC_TIME 取 UTC 墙上日历日/时刻；CURRENT_TIME 可带精度参数（0..6 位小数秒）。
    case 'SYSDATE': case 'LOCALTIME': case 'LOCALTIMESTAMP': {
      const now = new Date();
      return withFsp(sqlLocalDateTime(now), now, args[0]);
    }
    case 'UTC_DATE': return new Date().toISOString().slice(0, 10);
    case 'UTC_TIME': {
      const now = new Date();
      return withFsp(now.toISOString().slice(11, 19), now, args[0]);
    }
    case 'CURRENT_TIME': {
      const now = new Date();
      return withFsp(sqlLocalDateTime(now).slice(11, 19), now, args[0]);
    }
    case 'MAKETIME': {
      if (args[0] == null || args[1] == null || args[2] == null) return null;
      const h = Number(args[0]), mi = Number(args[1]), sec = Number(args[2]);
      if (![h, mi, sec].every(Number.isFinite)) return null;
      // MySQL 取值域：小时 0..838（TIME 上限），分/秒 0..59；越界（含负值）返回 NULL。
      const whole = Math.trunc(sec);
      if (h < 0 || h > 838 || mi < 0 || mi > 59 || whole < 0 || whole > 59) return null;
      const micros = Math.min(Math.round((sec - whole) * 1000000), 999999);
      const out = String(h).padStart(2, '0') + ':' + pad2(mi) + ':' + pad2(whole);
      return micros ? out + '.' + String(micros).padStart(6, '0') : out;
    }
      case 'UTC_TIMESTAMP': {
        const now = new Date();
        const base = now.toISOString().slice(0, 19).replace('T', ' ');
        return withFsp(base, now, args[0]);
      }
    case 'CONCAT': {
      // 任一参数是 NULL 就返回 NULL —— MySQL 语义，也是本引擎其余所有标量
      // 函数（UPPER / LENGTH / TRIM / ABS / SUBSTRING / REPLACE ...）的统一约定。
      // 此前把 NULL 当成空串，会悄悄拼出一个「看起来正常」的错值：
      // CONCAT(first, ' ', last) 里 last 为 NULL 时会得到 "John " 而不是 NULL，
      // 缺失的字段就此被掩盖。
      if (args.some(a => a == null)) return null;
      return args.map(a => String(a)).join('');
    }
    case 'CONCAT_WS': {
      // 与 CONCAT 相反：CONCAT_WS 跳过值为 NULL 的参数（MySQL 语义）。
      // 但分隔符本身为 NULL 时整体返回 NULL —— 此前会悄悄退回逗号，
      // 拼出一个用户没要求的分隔符。
      if (args[0] == null) return null;
      const sep = String(args[0]);
      return args.slice(1).filter(a => a !== null && a !== undefined).map(a => String(a)).join(sep);
    }
    case 'UPPER': case 'UCASE': return args[0] == null ? null : String(args[0]).toUpperCase();
    case 'LOWER': case 'LCASE': return args[0] == null ? null : String(args[0]).toLowerCase();
    // MySQL 语义：LENGTH / OCTET_LENGTH 返回**字节**数（UTF-8），
    // CHAR_LENGTH / CHARACTER_LENGTH 返回**字符**数。
    // 此前 LENGTH 返回 String#length：「héllo」得 5（应为 6）、「🚀🌟」得 4（应为 8），
    // 按字节计长的 varchar(n) 长度校验会被绕过；OCTET_LENGTH 则整个缺失（静默 NULL）。
    // Issue #108：二进制值按原始字节计数，不能再走 UTF-8 编码（会被放大）
    case 'LENGTH': case 'OCTET_LENGTH':
      return args[0] == null ? null
        : (isBinaryValue(args[0]) ? args[0].bytes.length : Buffer.byteLength(String(args[0]), 'utf8'));
    case 'CHAR_LENGTH': case 'CHARACTER_LENGTH':
      // MySQL：二进制串的 CHAR_LENGTH 也等于字节数
      // Issue #111：文本按 Unicode code point 计数（Array.from 会按代理对合并），
      // 否则 '🚀' 会被算成 2（UTF-16 code unit 数）。
      return args[0] == null ? null
        : (isBinaryValue(args[0]) ? args[0].bytes.length : Array.from(String(args[0])).length);
    // TRIM(s) / TRIM([LEADING|TRAILING|BOTH] chars FROM s) / TRIM(s, chars)
    case 'TRIM': {
      if (args[0] == null) return null;
      const s = String(args[0]);
      const spec = args[2] ? String(args[2]).toUpperCase() : 'BOTH';
      if (args.length === 1) return s.trim();
      const chars = args[1] == null ? '' : String(args[1]);
      if (!chars) {
        if (spec === 'LEADING') return s.replace(/^\s+/, '');
        if (spec === 'TRAILING') return s.replace(/\s+$/, '');
        return s.trim();
      }
      const esc = chars.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const head = new RegExp('^[' + esc + ']+');
      const tail = new RegExp('[' + esc + ']+$');
      if (spec === 'LEADING') return s.replace(head, '');
      if (spec === 'TRAILING') return s.replace(tail, '');
      return s.replace(head, '').replace(tail, '');
    }
    // EXTRACT(YEAR FROM d) —— 解析层会把 unit 作为第一个参数传入
    case 'EXTRACT': {
      const unit = String(args[0] == null ? '' : args[0]).toUpperCase();
      // #562 等价写法：与标量 HOUR/MINUTE/SECOND 同口径，纯 TIME 串 'HH:MM:SS' 也要能解析
      const dateBase = parseSqlDateStrict(args[1]);
      const d = dateBase || parseSqlTimeOnly(args[1]);
      if (!d) return null;
      // 纯 TIME 源不含年/月/日信息，只有时间部件允许消费时间基；日期部件返回 NULL，
      // 不能从 1970-01-01 的承载日期上编造 YEAR/MONTH/DAY 等幻影分量。
      const timeOnly = !dateBase;
      if (timeOnly && !/^(HOUR|MINUTE|SECOND|MICROSECOND)$/.test(unit)) return null;
      const p = timeOnlyParts(d);
      switch (unit) {
        case 'YEAR': return d.getUTCFullYear();
        case 'MONTH': return d.getUTCMonth() + 1;
        case 'DAY': return d.getUTCDate();
        case 'HOUR': return p.h;
        case 'MINUTE': return p.mi;
        case 'SECOND': return p.sec;
        case 'DOW': return d.getUTCDay();              // 0 = 周日
        case 'DAYOFWEEK': case 'DAY_OF_WEEK': return d.getUTCDay() + 1;    // 1 = 周日（MySQL 语义）
        case 'QUARTER': return Math.floor(d.getUTCMonth() / 3) + 1;
        case 'DAYOFYEAR': case 'DOY': case 'DAY_OF_YEAR':
          return dayOfYearUtc(d);
        case 'MICROSECOND':
          return p.sec * 1000000 + p.ms * 1000;
        case 'EPOCH': return Math.floor(d.getTime() / 1000);
        case 'WEEK': {
          const start = Date.UTC(d.getUTCFullYear(), 0, 1);
          return Math.floor((d - start) / 604800000) + 1;
        }
        default: return null;
      }
    }
    case 'DATE_ADD': case 'ADDDATE':
    case 'DATE_SUB': case 'SUBDATE': {
      const sign = (name === 'DATE_SUB' || name === 'SUBDATE') ? -1 : 1;
      const base = parseSqlDateStrict(args[0]);
      if (!base) return null;
      const iv = args[1];
      const isDateOnly = String(args[0]).trim().length <= 10;
      // MySQL 两参数形式：ADDDATE(date, N) = DATE_ADD(date, INTERVAL N DAY)
      if (iv && !iv.__interval && typeof iv !== 'object') {
        const days = Number(iv);
        if (!Number.isFinite(days)) return null;
        const d = new Date(base.getTime());
        d.setUTCDate(d.getUTCDate() + sign * Math.trunc(days));
        return fmtSqlDate(isDateOnly, d);
      }
      if (!iv || !iv.__interval) return fmtSqlDate(isDateOnly, base);
      const unit = String(iv.unit || '').toUpperCase();
      const d = new Date(base.getTime());
      // 复合单位（YEAR_MONTH / HOUR_MINUTE / DAY_HOUR …）的值是复合串，不能按数值取；
      // 先拆出月数/毫秒再累加，不进入下方单值 n 的校验与 switch。
      const composite = parseCompositeInterval(unit, iv.raw);
      if (composite) {
        if (composite.months) addMonthsClamped(d, sign * Math.trunc(composite.months));
        if (composite.ms) d.setTime(d.getTime() + sign * composite.ms);
        return fmtSqlDate(isDateOnly && composite.ms === 0, d);
      }
      // 数量为 NULL / 非数值（列引用取到空值）时按 MySQL 语义返回 NULL，
      // 不再用 `|| 0` 把 NaN 兜成 0 天静默加减。
      if (iv.value == null || !Number.isFinite(Number(iv.value))) return null;
      const n = sign * Number(iv.value || 0);
      // 源字符串的小数秒微秒分量：parser 只保留到毫秒，亚毫秒部分需从原文取，
      // 供 MICROSECOND 累加后回写亚毫秒精度。
      const srcFracMatch = String(args[0] ?? '').match(/\.(\d+)/);
      let fracMicros = d.getUTCMilliseconds() * 1000;
      if (srcFracMatch) fracMicros = Math.floor(Number('0.' + srcFracMatch[1]) * 1000000);
      let residualMicros = 0;
      switch (unit) {
        case 'DAY': case 'DAYS': d.setUTCDate(d.getUTCDate() + n); break;
        case 'WEEK': case 'WEEKS': d.setUTCDate(d.getUTCDate() + n * 7); break;
        case 'MONTH': case 'MONTHS': addMonthsClamped(d, n); break;
        case 'QUARTER': addMonthsClamped(d, n * 3); break;
        case 'YEAR': case 'YEARS': addMonthsClamped(d, n * 12); break;
        case 'HOUR': case 'HOURS': d.setUTCHours(d.getUTCHours() + n); break;
        case 'MINUTE': case 'MINUTES': d.setUTCMinutes(d.getUTCMinutes() + n); break;
        case 'SECOND': case 'SECONDS': d.setUTCSeconds(d.getUTCSeconds() + n); break;
        // #558 等价写法：MICROSECOND 按微秒累加；Date 只有毫秒分辨率，
        // 亚毫秒部分单独留在 residualMicros 里回写，不再被量化丢弃。
        case 'MICROSECOND': case 'MICROSECONDS': {
          const totalMicros = fracMicros + n;
          const wholeMs = Math.floor(totalMicros / 1000);
          residualMicros = ((totalMicros % 1000) + 1000) % 1000;
          d.setUTCMilliseconds(wholeMs);
          break;
        }
        default: return null;
      }
      // #558：日期-only 输入加 HOUR/MINUTE/SECOND 后结果应是 DATETIME，
      // 不能再按输入长度的格式剥掉新增的时间部分。
      const timeUnit = /^(HOURS?|MINUTES?|SECONDS?|MICROSECONDS?)$/.test(unit);
      const outFrac = unit === 'MICROSECOND' || unit === 'MICROSECONDS'
        ? d.getUTCMilliseconds() * 1000 + residualMicros : 0;
      return fmtSqlDate(isDateOnly && !timeUnit, d, outFrac);
    }
    // ===== 日期/时间（补齐 README 契约：此前这些全部缺失，静默返回 null）=====
    case 'YEAR': {
      const d = parseSqlDateStrict(args[0]);
      return d ? d.getUTCFullYear() : null;
    }
    case 'MONTH': {
      const d = parseSqlDateStrict(args[0]);
      return d ? d.getUTCMonth() + 1 : null;
    }
    case 'DAY': case 'DAYOFMONTH': {
      const d = parseSqlDateStrict(args[0]);
      return d ? d.getUTCDate() : null;
    }
    case 'HOUR': {
      // #562：参数也可以是 TIME（'10:20:30'），不能只走日期解析
      const d = parseSqlDateStrict(args[0]) || parseSqlTimeOnly(args[0]);
      // 负 TIME 同样返回绝对值小时分量（MySQL 口径：负号不带到 HOUR 返回值）
      return d ? timeOnlyParts(d).h : null;
    }
    case 'MINUTE': {
        const d = parseSqlDate(args[0]) || parseSqlTimeOnly(args[0]);
        return d ? timeOnlyParts(d).mi : null;
      }
      case 'SECOND': {
        const d = parseSqlDate(args[0]) || parseSqlTimeOnly(args[0]);
        return d ? timeOnlyParts(d).sec : null;
    }
    case 'QUARTER': {
      const d = parseSqlDateStrict(args[0]);
      return d ? Math.floor(d.getUTCMonth() / 3) + 1 : null;
    }
    case 'WEEK': {
      const d = parseSqlDate(args[0]);
      if (!d) return null;
      const mode = args[1] != null ? Number(args[1]) : 0;
      // mode 1/3/4：周一首日且首周 ≥4 天（ISO 周序）；mode 5：周一首日、含周一即首周
      if (mode === 1 || mode === 3 || mode === 4) return pgDatePart('week', d);
      if (mode === 5) return mysqlWeekMode5(d);
      return mysqlWeekMode0(d);
    }
    case 'WEEKOFYEAR': {   // ISO 周序（同 WEEK(date,3)）
      const d = parseSqlDate(args[0]);
      return d ? pgDatePart('week', d) : null;
    }
    case 'YEARWEEK': {
      const d = parseSqlDate(args[0]);
      if (!d) return null;
      // #324：MySQL 单参默认 mode=0（周日为周首日），与 WEEK(date,0) 同源
      const mode = args[1] != null ? Number(args[1]) : 0;
      if (mode === 1 || mode === 3) {
        const week = pgDatePart('week', d);
        const thu = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
        const dow = (thu.getUTCDay() + 6) % 7;   // 周一 = 0
        thu.setUTCDate(thu.getUTCDate() - dow + 3);   // 该周星期四决定 ISO 年
        return thu.getUTCFullYear() * 100 + week;
      }
      return d.getUTCFullYear() * 100 + mysqlWeekMode0(d);
    }
    case 'DAYOFWEEK': {   // MySQL：1=周日 … 7=周六
      const d = parseSqlDateStrict(args[0]);
      return d ? d.getUTCDay() + 1 : null;
    }
    case 'DATE': {
      const d = parseSqlDate(args[0]);
      if (!d) return null;
      // #audit7 H2-15：与 CAST(... AS DATE)（#517）同一套严格日历校验，
      // 非法日号（如 2020-02-30）不能让 JS Date 跨月滚成 03-01。
      if (typeof args[0] === 'string') {
        const m = String(args[0]).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?/);
        if (!m) return null;
        if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() + 1 !== +m[2] || d.getUTCDate() !== +m[3]) return null;
      }
      return fmtSqlDate(true, d);
    }
    case 'TIME': {
      // 与 HOUR/MINUTE/SECOND/TIME_TO_SEC 同口径：日期/日期时间解析失败后回退纯 TIME 串。
      const d = parseSqlDate(args[0]) || parseSqlTimeOnly(args[0]);
      if (!d) return null;
      let out = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
      const micros = d.getUTCMilliseconds() * 1000;
      if (micros) out += '.' + String(micros).padStart(6, '0').replace(/0+$/, '');
      return out;
    }
    case 'DATEDIFF': {
      const a = parseSqlDate(args[0]);
      const b = parseSqlDate(args[1]);
      if (!a || !b) return null;
      // MySQL 语义：按日期相减（忽略时间部分）
      const ua = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
      const ub = Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate());
      return Math.round((ua - ub) / 86400000);
    }
    case 'TIMESTAMPDIFF': {
      // unit 允许写成裸关键字（TIMESTAMPDIFF(MONTH, a, b)），此时会被解析成列名而取不到值，
      // 回退用列名文本；不影响真正名为 month/year 的列。
      const raw0 = rawArgs[0];
      const unit = String(args[0] != null ? args[0]
        : (raw0 && raw0.type === 'column' ? raw0.name : '') || '').toUpperCase();
      // MySQL 语义：TIMESTAMPDIFF(unit, start, end) = end - start
      const a = parseSqlDate(args[2]);
      const b = parseSqlDate(args[1]);
      if (!a || !b) return null;
      const ms = a.getTime() - b.getTime();
      // MySQL 的整月差：先算日历月数差，再按「结束日的日 < 起始日的日」退一档。
      // 只算日历月差会高估：
      //   TIMESTAMPDIFF(MONTH,'2026-01-15','2026-03-14') = 1（差 1 个月零 29 天，不足 2 个月）
      //   TIMESTAMPDIFF(MONTH,'2026-01-31','2026-03-01') = 1（1/31+1月=2/28，2/28+1月=3/28，够不到 3/1）
      let months = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + (a.getUTCMonth() - b.getUTCMonth());
      // #557：借位要按时间先后做，保证差值为负时也只退一档（反对称）。
      // 先以较早者为起点算出正向整月数，再按 a<b 补上符号。
      const negative = months < 0 || (months === 0 && (a.getTime() < b.getTime()));
      const early = negative ? a : b;
      const late = negative ? b : a;
      let mag = (late.getUTCFullYear() - early.getUTCFullYear()) * 12 + (late.getUTCMonth() - early.getUTCMonth());
      if (late.getUTCDate() < early.getUTCDate()) mag--;
      months = negative ? -mag : mag;
      // MySQL 对负差值按「向零截断」取整；Math.floor 会向 -∞ 多减 1。
      switch (unit) {
        case 'MICROSECOND': return Math.trunc(ms * 1000);
        case 'SECOND': return Math.trunc(ms / 1000);
        case 'MINUTE': return Math.trunc(ms / 60000);
        case 'HOUR': return Math.trunc(ms / 3600000);
        case 'DAY': return Math.trunc(ms / 86400000);
        case 'WEEK': return Math.trunc(ms / (86400000 * 7));
        case 'MONTH': return months;
        // #557：QUARTER 按日历季度序号差（年差 + 季度差）计，保证反向恰好多退一档被修正
        case 'QUARTER': return (a.getUTCFullYear() - b.getUTCFullYear()) +
          (Math.floor(a.getUTCMonth() / 3) - Math.floor(b.getUTCMonth() / 3));
        case 'YEAR': return Math.trunc(months / 12);
        default: return null;
      }
    }
    case 'DATE_FORMAT': {
      // audit17 U8-05：非法日历日返回 NULL，不再溢出归一格式化。
      const d = parseSqlDateStrict(args[0]);
      // #564：把原始日期串传给 strftime，%f 才能取到 6 位微秒
      return d ? strftime(d, String(args[1] || '%Y-%m-%d'), args[0]) : null;
    }
    case 'STR_TO_DATE': {
      const d = strToDate(String(args[0] == null ? '' : args[0]), String(args[1] || ''));
      // %r/%T 展开后含时间分量，按 datetime 输出
      return d ? fmtSqlDate(!/(?:%[HhIiklsS]|%[rT])/.test(String(args[1] || '')), d) : null;
    }
    case 'TO_CHAR': {   // PG：TO_CHAR(d, fmt) —— 格式串用 PG 风格（YYYY-MM-DD）
      const d = parseSqlDate(args[0]);
      return d ? strftime(d, pgFmtToMysql(args[1] || '%Y-%m-%d')) : null;
    }
    case 'TO_DATE': {   // PG：TO_DATE(s, fmt)
      const d = strToDate(String(args[0] == null ? '' : args[0]), pgFmtToMysql(String(args[1] || '')));
      return d ? fmtSqlDate(true, d) : null;
    }
    case 'DATE_PART': { // PG：DATE_PART('year', d)
      // 与 EXTRACT 同口径：纯 TIME 串 'HH:MM:SS' 也要能解析出 hour/minute/second。
      const dateBase = parseSqlDate(args[1]);
      const d = dateBase || parseSqlTimeOnly(args[1]);
      if (!d) return null;
      // 纯 TIME 源不含年/月/日信息，只有时间部件允许消费时间基；日期部件返回 NULL，
      // 不能从 1970-01-01 的承载日期上编造 YEAR/MONTH/DAY 等幻影分量。
      const part = String(args[0] == null ? '' : args[0]).toLowerCase();
      const timeOnly = !dateBase;
      if (timeOnly && !/^(hour|hh|minute|mi|second|ss|microsecond)$/.test(part)) return null;
      return pgDatePart(args[0], d);
    }
    case 'AGE': {       // PG：AGE(a, b) —— a 相对 b 的间隔
      const a = parseSqlDate(args[0]);
      const b = args[1] !== undefined && args[1] !== null ? parseSqlDate(args[1]) : new Date();
      return (a && b) ? pgAge(b, a) : null;
    }
    case 'TIMEDIFF': {
      // MySQL：TIMEDIFF(expr1, expr2) → TIME。两个参数必须同为 TIME 或同为 DATETIME，
      // 混用返回 NULL；结果以 '[-]HH:MM:SS[.fff]' 表示（小时可超过 24，上限 838）。
      if (args[0] == null || args[1] == null) return null;
      const parseTd = (v) => {
        const dt = parseSqlDate(v);
        if (dt) return { ms: dt.getTime(), timeOnly: false };
        const t = parseSqlTimeOnly(v);
        if (t) return { ms: t.getTime(), timeOnly: true };
        return null;
      };
      const a = parseTd(args[0]), b = parseTd(args[1]);
      if (!a || !b || a.timeOnly !== b.timeOnly) return null;
      let diff = a.ms - b.ms;
      const sign = diff < 0 ? '-' : '';
      diff = Math.abs(diff);
      const hours = Math.floor(diff / 3600000);
      const mins = Math.floor((diff % 3600000) / 60000);
      const secs = Math.floor((diff % 60000) / 1000);
      const ms = diff % 1000;
      if (hours > 838) return null;   // 超出 TIME 表示范围
      const hhmmss = sign + String(hours).padStart(2, '0') + ':' +
        String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
      return ms ? hhmmss + '.' + String(ms).padStart(3, '0') : hhmmss;
    }
    case 'FROM_UNIXTIME': {
      // #256：NULL 必须传播，不能当成时间戳 0。
      // JS 里 Number(null) === 0，Number(null) 又是有限数 —— 于是
      // FROM_UNIXTIME(NULL) 与 FROM_UNIXTIME(0) 输出完全一样。
      // MySQL：「If unix_timestamp or format is NULL, this function returns NULL」。
      if (args[0] == null) return null;
      const ts = Number(args[0]);
      if (!Number.isFinite(ts)) return null;
      const d = new Date(ts * 1000);
      // 越界时间戳构造出无效 Date 时返回 NULL，不能拼出 NaN-NaN-NaN 日期串。
      if (Number.isNaN(d.getTime())) return null;
      if (args[1] !== undefined && args[1] !== null) return strftime(d, String(args[1]));
      const base = fmtSqlDate(false, d);
      // 同 UNIX_TIMESTAMP：小数秒部分不能丢（1577836800.123 → '...00.123'）
      const fracMs = Math.round((ts - Math.floor(ts)) * 1000);
      return fracMs ? base + '.' + String(fracMs).padStart(3, '0') : base;
    }
    case 'LAST_DAY': {
      const d = parseSqlDateStrict(args[0]);
      return d ? fmtSqlDate(true, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))) : null;
    }
    case 'WEEKDAY': {   // MySQL：0=周一 … 6=周日
      const d = parseSqlDateStrict(args[0]);
      return d ? (d.getUTCDay() + 6) % 7 : null;
    }
    case 'DAYOFYEAR': {
      const d = parseSqlDateStrict(args[0]);
      return d ? dayOfYearUtc(d) : null;
    }
    case 'DAYNAME': {
      const d = parseSqlDateStrict(args[0]);
      return d ? DAY_NAMES[d.getUTCDay()] : null;
    }
    case 'MONTHNAME': {
      const d = parseSqlDateStrict(args[0]);
      return d ? MONTH_NAMES[d.getUTCMonth()] : null;
    }
    case 'MAKEDATE': {
      if (args[0] == null || args[1] == null) return null;
      const y = Number(args[0]);
      const doy = Number(args[1]);
      if (!Number.isFinite(y) || !Number.isFinite(doy) || doy < 1) return null;
      // Date.UTC(1,0,1) 在 V8 会归一到 1901；先锚到 2000 再 setUTCFullYear 保留公元 1–99 年
      const d = new Date(Date.UTC(2000, 0, 1));
      d.setUTCFullYear(y);
      d.setUTCDate(doy);
      return fmtSqlDate(true, d);
    }
    // MySQL 的「天数/秒数 ↔ 日期/时间」互转。此前这五个函数完全没实现，
    // 调用时落到 switch 的 default 静默返回 null（不是报错，很容易被当成
    // 「数据里没有这个值」）。基准与 6.6.0 起的 UTC 墙上时间口径一致。
    case 'TO_DAYS': {
      // audit17 U8-05：非法日历日（如 2026-02-30）按 MySQL 口径返回 NULL，
      // 不再靠 Date.UTC 溢出归一到相邻月。
      // 数值参数按 YYMMDD/YYYYMMDD 日期号解析，而非 Unix 秒 epoch。
      const d = typeof args[0] === 'number' ? parseNumericDate(args[0]) : parseSqlDateStrict(args[0]);
      return d ? Math.floor(d.getTime() / 86400000) + 719528 : null;
    }
    case 'FROM_DAYS': {
      if (args[0] == null) return null;
      const days = Number(args[0]);
      if (!Number.isFinite(days)) return null;
      // audit17 U8-08：MySQL 口径下基准日前的天数（< 366，即 0001-01-01 之前）
      // 返回零日期 '0000-00-00'，此前用负 epoch 构造 Date 格式成 '0-01-01'。
      if (days < 366) return '0000-00-00';
      return fmtSqlDate(true, new Date((days - 719528) * 86400000));
    }
    case 'TO_SECONDS': {
      const d = typeof args[0] === 'number' ? parseNumericDate(args[0]) : parseSqlDateStrict(args[0]);
      if (!d) return null;
      const days = Math.floor(d.getTime() / 86400000) + 719528;
      const secOfDay = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
      return days * 86400 + secOfDay;
    }
    case 'TIME_TO_SEC': {
      if (args[0] == null) return null;
      const m = String(args[0]).trim().match(/^(-?)(\d{1,3}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/);
      if (!m) return null;
      const sign = m[1] === '-' ? -1 : 1;
      const secWhole = m[4] === undefined ? 0 : Number(m[4]);
      const frac = m[5] === undefined ? 0 : Number('0.' + m[5]);
      return sign * (Number(m[2]) * 3600 + Number(m[3]) * 60 + secWhole + frac);
    }
    case 'SEC_TO_TIME': {
      if (args[0] == null) return null;
      const total = Number(args[0]);
      if (!Number.isFinite(total)) return null;
      const sign = total < 0 ? '-' : '';
      let rest = Math.abs(total);
      const h = Math.floor(rest / 3600); rest -= h * 3600;
      const mi = Math.floor(rest / 60);
      const sec = rest - mi * 60;
      const secWhole = Math.floor(sec);
      const micros = Math.min(Math.round((sec - secWhole) * 1000000), 999999);
      const base = sign + String(h).padStart(2, '0') + ':' + pad2(mi) + ':' + pad2(secWhole);
      return micros > 0 ? base + '.' + String(micros).padStart(6, '0') : base;
    }
    case 'PERIOD_ADD': {
      const p = parsePeriodMonths(args[0]);
      const n = Number(args[1]);
      if (!p || !Number.isFinite(n)) return null;
      const total = p.year * 12 + (p.month - 1) + Math.trunc(n);
      const outYear = Math.floor(total / 12);
      const outMonth = (total % 12) + 1;
      // 输出口径与输入位数一致：YYMM 输入回两位年份，YYYYMM 输入回四位。
      if (p.twoDigit) return (outYear % 100) * 100 + outMonth;
      return outYear * 100 + outMonth;
    }
    case 'TIMESTAMP': {
      const d = parseSqlDateStrict(args[0]);
      if (!d) return null;
      if (args[1] != null) {
        // MySQL：TIMESTAMP(expr1, expr2) 把 expr2 的时间加到 expr1 上，
        // 不是用 expr2 覆盖 expr1 的时分秒（跨日进位沿用 Date UTC 累加）。
        const tm = String(args[1]).trim().match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/);
        if (!tm) return null;
        const h = Number(tm[1]), mi = Number(tm[2]), s = tm[3] === undefined ? 0 : Number(tm[3]);
        if (mi > 59 || s > 59) return null;
        const out = new Date(d.getTime());
        out.setUTCHours(out.getUTCHours() + h);
        out.setUTCMinutes(out.getUTCMinutes() + mi);
        out.setUTCSeconds(out.getUTCSeconds() + s);
        return fmtSqlDate(false, out);
      }
      return fmtSqlDate(false, d);
    }
    case 'PERIOD_DIFF': {
      const a = parsePeriodMonths(args[0]);
      const b = parsePeriodMonths(args[1]);
      if (!a || !b) return null;
      return (a.year * 12 + (a.month - 1)) - (b.year * 12 + (b.month - 1));
    }
    case 'DATE_TRUNC': { // PG：DATE_TRUNC('month', d)
      const part = String(args[0] || '').toLowerCase();
      const d = parseSqlDate(args[1]);
      if (!d) return null;
      const y = d.getUTCFullYear();
      let nd;
      let fracMicros = 0;
      switch (part) {
        case 'year': nd = new Date(Date.UTC(y, 0, 1)); break;
        case 'quarter': nd = new Date(Date.UTC(y, Math.floor(d.getUTCMonth() / 3) * 3, 1)); break;
        case 'month': nd = new Date(Date.UTC(y, d.getUTCMonth(), 1)); break;
        case 'week': { const wd = (d.getUTCDay() + 6) % 7; nd = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate() - wd)); break; }
        case 'day': nd = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate())); break;
        case 'hour': nd = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())); break;
        case 'minute': nd = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes())); break;
        case 'second': nd = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds())); break;
        case 'decade': nd = new Date(Date.UTC(y - (y % 10), 0, 1)); break;
        case 'century': nd = new Date(Date.UTC(Math.floor((y - 1) / 100) * 100 + 1, 0, 1)); break;
        case 'millennium': nd = new Date(Date.UTC(Math.floor((y - 1) / 1000) * 1000 + 1, 0, 1)); break;
        case 'millisecond':
          nd = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
          break;
        case 'microsecond':
          // 保留亚秒分量：从原始串取 6 位微秒（Date 只承载毫秒，不足部分按串补齐）。
          nd = d;
          fracMicros = d.getUTCMilliseconds() * 1000;
          if (typeof args[1] === 'string') {
            const fm = args[1].match(/\.(\d+)/);
            if (fm) fracMicros = Number((fm[1] + '000000').slice(0, 6));
          }
          break;
        default: return null;
      }
      return fmtSqlDate(false, nd, fracMicros);
    }
    // ── MySQL 进制 / 字符串 / IP 工具函数 ──
    // 这十三个此前全部落到 switch 的 default 静默返回 null —— 调用方很容易
    // 把「函数没实现」误读成「这个值不存在」。补齐常用的一批；
    // MAKE_SET / EXPORT_SET / SOUNDEX 仍未实现（未在文档中承诺）。
    case 'BIT_LENGTH': {
      if (args[0] == null) return null;
      // Issue #108：二进制值按原始字节数 × 8
      if (isBinaryValue(args[0])) return args[0].bytes.length * 8;
      return Buffer.byteLength(String(args[0]), 'utf8') * 8;
    }
    case 'BIN': case 'OCT': {
      if (args[0] == null) return null;
      const v = args[0];
      const n = typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v)));
      return (n < 0n ? BigInt.asUintN(64, n) : n).toString(name === 'BIN' ? 2 : 8);
    }
    case 'HEX': {
      if (args[0] == null) return null;
      const v = args[0];
      if (typeof v === 'number' || typeof v === 'bigint') {
        const n = typeof v === 'bigint' ? v : BigInt(Math.trunc(v));
        return (n < 0n ? BigInt.asUintN(64, n) : n).toString(16).toUpperCase();
      }
      // Issue #108：二进制值直接按字节转十六进制，保证 HEX(UNHEX(x)) 恒等
      if (isBinaryValue(v)) return v.bytes.toString('hex').toUpperCase();
      return Buffer.from(String(v), 'utf8').toString('hex').toUpperCase();
    }
    case 'UNHEX': {
      if (args[0] == null) return null;
      const h = String(args[0]);
      if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) return null;
      // Issue #108：返回 BinaryValue 而不是 latin1 字符串 —— 后者在 UTF-8
      // 编解码往返中会把 0x80-0xFF 摊成两字节，数据被静默放大。
      return new BinaryValue(Buffer.from(h, 'hex'));
    }
    case 'CONV': {
      if (args[0] == null || args[1] == null || args[2] == null) return null;
      const from = Math.trunc(Number(args[1])), to = Math.trunc(Number(args[2]));
      if (from < 2 || from > 36 || to < 2 || to > 36) return null;
      const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      let n;
      if (typeof args[0] === 'number' || typeof args[0] === 'bigint') {
        // 数值参数本身就是十进制整数；负数按 64 位无符号（补码）处理
        const num = typeof args[0] === 'bigint' ? args[0] : BigInt(Math.trunc(Number(args[0])));
        n = BigInt.asUintN(64, num);
      } else {
        let raw = String(args[0]).trim().toUpperCase();
        let neg = false;
        if (raw[0] === '-') { neg = true; raw = raw.slice(1); }
        else if (raw[0] === '+') raw = raw.slice(1);
        if (!raw) return null;
        n = 0n;
        for (const ch of raw) {
          const d = digits.indexOf(ch);
          if (d < 0 || d >= from) return null;
          n = n * BigInt(from) + BigInt(d);
        }
        if (neg) n = BigInt.asUintN(64, -n);
      }
      if (n === 0n) return '0';
      let out = '';
      while (n > 0n) { out = digits[Number(n % BigInt(to))] + out; n /= BigInt(to); }
      return out;
    }
    case 'QUOTE': {
      if (args[0] == null) return null;
      const s = String(args[0]).replace(/\\/g, '\\\\').replace(/\0/g, '\\0')
        .replace(/\n/g, '\\n').replace(/\r/g, '\\r')
        .replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\x1a/g, '\\Z');
      return "'" + s + "'";
    }
    case 'FIND_IN_SET': {
      if (args[0] == null || args[1] == null) return null;
      const i = String(args[1]).split(',').indexOf(String(args[0]));
      return i < 0 ? 0 : i + 1;
    }
    case 'INSERT': {
      const s = args[0], pos = args[1], len = args[2], ins = args[3];
      if (s == null || pos == null || len == null || ins == null) return null;
      // #289：按 code point 切分。MySQL 的 INSERT() 是 multibyte safe 的，
      // 此前用 str.length / str.slice 按 UTF-16 code unit 切，
      // emoji（占两个 code unit）会被劈成孤立代理项。
      const cps = Array.from(String(s));
      const p = Math.trunc(Number(pos)), l = Math.trunc(Number(len));
      // MySQL：pos 不在字符串长度范围内时返回原串（含 pos = 0）。
      if (p < 1 || p > cps.length + 1 || l < 0) return String(s);
      return cps.slice(0, p - 1).join('') + String(ins) + cps.slice(p - 1 + l).join('');
    }
    case 'STRCMP': {
      if (args[0] == null || args[1] == null) return null;
      const a = String(args[0]), b = String(args[1]);
      return a < b ? -1 : (a > b ? 1 : 0);
    }
    case 'JSON_ARRAY_APPEND': {
      // JSON_ARRAY_APPEND(json, path, val, ...)：把值追加到 path 指向的数组
      if (args[0] == null) return null;
      let data = args[0];
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { return null; } }
      data = JSON.parse(JSON.stringify(data));
      for (let i = 1; i + 1 < args.length; i += 2) {
        const loc = jsonPathParent(data, args[i]);
        if (!loc) continue;
        const cur = loc.root ? data : loc.parent[loc.key];
        // 非数组目标按 MySQL 口径归一为单元素数组：原标量必须保留在前，
        // 不能重置成空数组把原值丢掉。路径缺失（cur === undefined）时新建空数组，
        // 不能把 undefined 包成 [undefined]，序列化后变成 [null, value]。
        const arr = Array.isArray(cur) ? cur : (cur === undefined ? [] : [cur]);
        arr.push(args[i + 1]);
        if (loc.root) data = arr; else loc.parent[loc.key] = arr;
      }
      return data;
    }
    case 'JSON_ARRAY_INSERT': {
      // JSON_ARRAY_INSERT(json, path, val, ...)：在 path 的数值下标处插入
      if (args[0] == null) return null;
      let data = args[0];
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { return null; } }
      data = JSON.parse(JSON.stringify(data));
      for (let i = 1; i + 1 < args.length; i += 2) {
        const loc = jsonPathParent(data, args[i]);
        if (!loc || !Number.isInteger(loc.key) || !Array.isArray(loc.parent)) continue;
        loc.parent.splice(Math.max(0, loc.key), 0, args[i + 1]);
      }
      return data;
    }
    case 'INET_ATON': {
      if (args[0] == null) return null;
      // 兼容四段 a.b.c.d 与三段 a.b.c（三段按 a<<16 | b<<8 | c 解释，MySQL 口径）。
      const m4 = String(args[0]).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      const m3 = !m4 && String(args[0]).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (!m4 && !m3) return null;
      const parts = (m4 ? m4.slice(1) : m3.slice(1)).map(Number);
      if (parts.some(x => x > 255)) return null;
      if (m4) return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
      return (((parts[0] << 16) >>> 0) + (parts[1] << 8) + parts[2]) >>> 0;
    }
    case 'INET_NTOA': {
      if (args[0] == null) return null;
      const n = Number(args[0]);
      // MySQL：越界（负数 / > 2^32-1 / 非整数）返回 NULL，`>>> 0` 的静默截断会伪造合法 IP
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 4294967295) return null;
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    }
    case 'FORMAT': {
      if (args[0] == null || args[1] == null) return null;
      const x = Number(args[0]), d = Math.trunc(Number(args[1]));
      if (!Number.isFinite(x) || !Number.isFinite(d) || d < 0 || d > 30) return null;
      const [ip, fp] = x.toFixed(d).split('.');
      const sign = ip.startsWith('-') ? '-' : '';
      const grouped = (sign ? ip.slice(1) : ip).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return sign + grouped + (fp ? '.' + fp : '');
    }
    case 'CRC32': {
      if (args[0] == null) return null;
      let crc = 0xFFFFFFFF;
      for (const b of Buffer.from(String(args[0]), 'utf8')) {
        crc ^= b;
        for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
      }
      return (crc ^ 0xFFFFFFFF) >>> 0;
    }
    case 'MAKE_SET': {
      if (args[0] == null) return null;
      const bits = Math.trunc(Number(args[0]));
      if (!Number.isFinite(bits)) return '';
      const out = [];
      // 用 BigInt 移位：1 << 31 在 JS 是 32 位有符号负数，会使第 32 个候选位失效
      const b = BigInt(bits);
      for (let i = 1; i < args.length; i++) {
        const v = args[i];
        if (v != null && ((b >> BigInt(i - 1)) & 1n)) out.push(String(v));
      }
      return out.join(',');
    }
    case 'EXPORT_SET': {
      const bits = args[0], on = args[1], off = args[2];
      if (bits == null || on == null || off == null) return null;
      const sep = args[3] == null ? ',' : String(args[3]);
      // MySQL 默认 number_of_bits = 11（此前硬编码 64）。
      const n = args[4] == null ? 11 : Math.trunc(Number(args[4]));
      if (!Number.isFinite(n) || n < 0 || n > 64) return null;
      const b = BigInt(Math.trunc(Number(bits)));
      const out = [];
      for (let i = 0; i < n; i++) {
        out.push(((b >> BigInt(i)) & 1n) ? String(on) : String(off));
      }
      return out.join(sep);
    }
    case 'SOUNDEX': {
      if (args[0] == null) return null;
      const s = String(args[0]).toUpperCase().replace(/[^A-Z]/g, '');
      if (!s) return '';
      const MAP = { B: '1', F: '1', P: '1', V: '1', C: '2', G: '2', J: '2', K: '2', Q: '2', S: '2', X: '2', Z: '2', D: '3', T: '3', L: '4', M: '5', N: '5', R: '6' };
      let out = s[0];
      let prev = MAP[s[0]] || '';
      for (let i = 1; i < s.length && out.length < 4; i++) {
        const c = MAP[s[i]];
        if (!c) {
          // 标准 Soundex（US Census）：H/W 不隔断相邻同码，只有元音（A E I O U Y）隔断。
          if (!'AEIOUY'.includes(s[i])) continue;
          prev = '';
          continue;
        }
        if (c !== prev) out += c;
        prev = c;
      }
      return (out + '000').slice(0, 4);
    }
    case 'LTRIM': return args[0] == null ? null : String(args[0]).replace(/^\s+/, '');
    case 'RTRIM': return args[0] == null ? null : String(args[0]).replace(/\s+$/, '');
    case 'ABS': return args[0] == null ? null : Math.abs(args[0]);
    case 'SIGN': {   // MySQL：正数 1 / 0 → 0 / 负数 -1；NULL → NULL
      const v = numericIfNumeric(args[0]);
      if (v === null) return args[0] == null ? null : 0;
      return v > 0 ? 1 : (v < 0 ? -1 : 0);
    }
    case 'TRUNCATE': {   // MySQL：直接截断，不四舍五入；NULL → NULL
      const x = numericIfNumeric(args[0]);
      if (x === null) return args[0] == null ? null : null;
      const digits = args[1] === undefined || args[1] === null ? 0 : Math.trunc(Number(args[1])) || 0;
      const factor = Math.pow(10, digits);
      if (!Number.isFinite(factor)) return x;
      return Math.trunc(x * factor) / factor;
    }
    case 'SUBSTRING_INDEX': {   // MySQL：按分隔符切，返回左边 count 段（count<0 从右数）
      const s = args[0] == null ? null : String(args[0]);
      const d = args[1] == null ? null : String(args[1]);
      if (s === null || d === null || d === '') return null;
      const n = Math.trunc(Number(args[2]));
      if (!Number.isFinite(n)) return null;
      if (n === 0) return '';
      const parts = s.split(d);
      if (n > 0) return parts.slice(0, n).join(d);
      return parts.slice(n).join(d);   // n<0：取末尾 |n| 段
    }
    case 'ROUND': {
      // MySQL 语义：四舍五入「半远离零」（Math.round 是半向 +∞，对负数会错，如 -3.5→-3）
      // 位数 D 可为负（向小数点左侧舍入）；非数值/非法输入返回 null，绝不抛 TypeError/RangeError。
      if (args[0] == null) return null;
      const x = Number(args[0]);
      if (!Number.isFinite(x)) return null;
      const digits = args[1] === undefined ? 0 : (Math.trunc(Number(args[1])) || 0);
      const factor = Math.pow(10, digits);
      if (!Number.isFinite(factor)) return x;      // 位数过大：值不变
      if (factor === 0) return 0;                   // 位数过小：舍入到 0
      const sign = x < 0 ? -1 : 1;
      const scaled = Math.abs(x) * factor;
      const floor = Math.floor(scaled);
      const frac = scaled - floor;
      // 二进制浮点误差会把恰好落在中点的值存成略小（1.005*100 = 100.49999999999999），
      // 在中点附近按相对误差判定为「半」，以「半远离零」进位，避免静默少 1。
      const eps = Math.abs(scaled) * Number.EPSILON * 4 + Number.EPSILON;
      const rounded = Math.abs(frac - 0.5) < eps ? floor + 1 : Math.round(scaled);
      return sign * rounded / factor;
    }
    case 'FLOOR': return args[0] == null ? null : Math.floor(args[0]);
    case 'CEIL': case 'CEILING': return args[0] == null ? null : Math.ceil(args[0]);
    case 'MOD': {
      // #514：除数以字符串给出时先按数值上下文转换；'0'/'abc'→0 除零返回 NULL，
      // 且结果必须有限，不能把 JS NaN 泄漏进 SUM / 比较运算。
      if (args[0] == null || args[1] == null) return null;
      const d = Number(args[1]);
      if (!Number.isFinite(d) || d === 0) return null;
      const r = Number(args[0]) % d;
      return Number.isFinite(r) ? r : null;
    }
    case 'POWER': case 'POW': return (args[0] == null || args[1] == null) ? null : finiteOrNull(Math.pow(args[0], args[1]));
    case 'SQRT': return args[0] == null ? null : finiteOrNull(Math.sqrt(args[0]));
    // #117：这些函数在 MATH_SCALAR_FNS 里声明了，却没有 case 分支，落到
    // default 静默返回 NULL。定义域外（LOG(0)、ASIN(2)、COT(0)…）按 MySQL
    // 返回 NULL，统一走 finiteOrNull。
    case 'LOG': {   // LOG(X) = ln(X)；LOG(B, X) = 以 B 为底
      if (args[0] == null) return null;
      if (args.length < 2) return finiteOrNull(Math.log(args[0]));
      if (args[1] == null) return null;
      if (args[0] <= 0 || args[0] === 1 || args[1] <= 0) return null;
      return finiteOrNull(Math.log(args[1]) / Math.log(args[0]));
    }
    case 'LN': return args[0] == null ? null : finiteOrNull(Math.log(args[0]));
    case 'LOG10': return args[0] == null ? null : finiteOrNull(Math.log10(args[0]));
    case 'LOG2': return args[0] == null ? null : finiteOrNull(Math.log2(args[0]));
    case 'EXP': return args[0] == null ? null : finiteOrNull(Math.exp(args[0]));
    case 'SIN': return args[0] == null ? null : finiteOrNull(Math.sin(args[0]));
    case 'COS': return args[0] == null ? null : finiteOrNull(Math.cos(args[0]));
    case 'TAN': return args[0] == null ? null : finiteOrNull(Math.tan(args[0]));
    case 'COT': return args[0] == null ? null : finiteOrNull(1 / Math.tan(args[0]));
    case 'ASIN': return args[0] == null ? null : finiteOrNull(Math.asin(args[0]));
    case 'ACOS': return args[0] == null ? null : finiteOrNull(Math.acos(args[0]));
    case 'ATAN': {   // ATAN(X)；ATAN(Y, X) 等同 ATAN2(Y, X)
      if (args[0] == null) return null;
      if (args.length < 2) return finiteOrNull(Math.atan(args[0]));
      return args[1] == null ? null : finiteOrNull(Math.atan2(args[0], args[1]));
    }
    case 'ATAN2': {
      if (args[0] == null || args[1] == null) return null;
      // MySQL 口径：两参数同为 0（向量零向量）时反正切无定义，返回 NULL。
      if (Number(args[0]) === 0 && Number(args[1]) === 0) return null;
      return finiteOrNull(Math.atan2(args[0], args[1]));
    }
    case 'DEGREES': return args[0] == null ? null : finiteOrNull(args[0] * 180 / Math.PI);
    case 'RADIANS': return args[0] == null ? null : finiteOrNull(args[0] * Math.PI / 180);
    case 'IFNULL': case 'NVL': return args[0] != null ? args[0] : args[1];
    case 'ISNULL': return args[0] === null || args[0] === undefined ? 1 : 0;
    case 'COALESCE': {
      // 不能直接 return find(...)：全都取不到值时 find 返回 undefined，
      // 而 undefined 在结果行里会整个键消失（JSON.stringify 会丢掉它），
      // 于是这一列凭空不见了。统一成 null，与 IFNULL / CASE 的行为一致。
      const hit = args.find(a => a != null);
      return hit === undefined ? null : hit;
    }
    case 'NULLIF': return sqlValuesEqual(args[0], args[1]) ? null : args[0];
    case 'IF': return sqlTruthy(args[0]) ? args[1] : args[2];
    case 'REPLACE': {
      // #231：NULL 全传播；空搜索符原样返回，不能按字符拆分
      if (args[0] == null || args[1] == null || args[2] == null) return null;
      const s = String(args[0]);
      const from = String(args[1]);
      if (from === '') return s;
      return s.split(from).join(String(args[2]));
    }
    case 'REPEAT': {
      // 此前完全缺失，静默返回 null
      if (args[0] == null || args[1] == null) return null;
      const n = Math.trunc(Number(args[1]));
      if (!Number.isFinite(n) || n <= 0) return '';
      return String(args[0]).repeat(n);
    }
    case 'SUBSTRING': case 'SUBSTR': case 'MID': {
      if (args[0] == null) return null;
      // Issue #111：按 code point 切分，避免把 emoji/增补平面字符劈成孤立代理项
      const cps = Array.from(String(args[0]));
      const len = cps.length;
      let start = Number(args[1]);
      // MySQL 语义：1-based；负数从末尾倒数；0 视为 1（MySQL 返回空串）
      if (start === 0) return '';
      if (start < 0) start = len + start + 1;
      // #288：负偏移调整后若仍落在字符串起始之前，结果应为空串。
      // 此前没有钳制 start，把负下标交给 Array.prototype.slice ——
      // JS 的 slice 对负下标按「从末尾倒数」解释，于是 SUBSTRING('abc',-10)
      // 返回整串 'abc'、SUBSTRING('abcdef',-10) 返回尾部 'cdef'。
      if (!Number.isFinite(start) || start < 1) return '';
      if (args[2] !== undefined) {
        const n = Number(args[2]);
        if (n < 0) return '';
        return cps.slice(start - 1, start - 1 + n).join('');
      }
      return cps.slice(start - 1).join('');
    }
    case 'LEFT': {
      if (args[0] == null) return null;
      const n = Number(args[1]);
      // MySQL：长度 <= 0 返回空串（此前 slice(0, -1) 返回「去尾 1 字符」的 'ab'）
      if (!Number.isFinite(n) || n <= 0) return '';
      return Array.from(String(args[0])).slice(0, Math.trunc(n)).join('');
    }
    case 'RIGHT': {
      if (args[0] == null) return null;
      const n = Math.trunc(Number(args[1]));
      // 长度 <= 0 返回空串。注意 slice(-0) === slice(0) 会返回**整个字符串**，
      // 所以 0 必须显式短路，不能只判 n < 0。
      if (!Number.isFinite(n) || n <= 0) return '';
      const s = String(args[0]);
      const cps = Array.from(s);   // Issue #111：code point 语义
      return n >= cps.length ? s : cps.slice(cps.length - n).join('');
    }
    case 'LOCATE': {
      if (args[0] == null || args[1] == null) return null;
      // Issue #116：三参形式 LOCATE(substr, str, pos) 必须从 pos 开始（含 pos）扫描，
      // 返回绝对 1-based 字符位置；此前 pos 被静默忽略，导致结果错误。
      // 任一参数为 NULL 时返回 NULL（与 MySQL 一致）。
      const startPos = args.length > 2 ? args[2] : 1;
      if (startPos == null) return null;
      // Issue #111：按 code point 定位，返回**字符**位置（不是 UTF-16 code unit 下标）
      return codePointIndexOf(String(args[0]), String(args[1]), startPos);
    }
    case 'INSTR': {
      // INSTR(str, substr)：参数顺序与 LOCATE(substr, str) 相反。
      // 此前两者共用一段代码，导致 INSTR 静默返回 0。
      if (args[0] == null || args[1] == null) return null;
      // Issue #111：code point 语义，返回字符位置
      return codePointIndexOf(String(args[1]), String(args[0]));
    }
    // Issue #111：code point 反转，否则代理对会被倒着拼成非法字符串（'b\uDE80\uD83Da'）
    case 'REVERSE': return args[0] == null ? null : Array.from(String(args[0])).reverse().join('');

    // ---- 以下这批此前没有实现：调用时静默返回 null（不报错），
    //      只有拿标准答案对照才发现。语义按 MySQL 8.0。
    case 'ASCII': {
      // 最左字符的最左字节 ASCII 码（UTF-8 首字节）；空串返回 0，NULL 返回 NULL
      if (args[0] == null) return null;
      const s = String(args[0]);
      if (!s.length) return 0;
      const buf = isBinaryValue(args[0]) ? args[0].bytes : Buffer.from(s, 'utf8');
      return buf.length ? buf[0] : 0;
    }
    case 'ORD': {
      if (args[0] == null) return null;
      const s = String(args[0]);
      return s.length ? s.codePointAt(0) : 0;
    }
    case 'CHAR': {
      // CHAR(65,66) → 'AB'；跳过 NULL 参数
      const codes = args.filter(a => a != null).map(a => Number(a));
      if (!codes.length) return '';
      // 用 fromCodePoint 支持增补平面（>0xFFFF）码点；fromCharCode 会把高码点
      // 截断成孤立代理项。非法/越界码点按空字符跳过，避免抛 RangeError。
      return codes.map(n => (Number.isFinite(n) && n >= 0 && n <= 0x10FFFF)
        ? String.fromCodePoint(Math.trunc(n)) : '').join('');
    }
    case 'SPACE': {
      if (args[0] == null) return null;
      const n = Math.max(0, Math.floor(Number(args[0])) || 0);
      return ' '.repeat(n);
    }
    case 'FIELD': {
      // FIELD(x, a, b, ...) → x 在列表中的 1 基下标；找不到返回 0；x 为 NULL 返回 NULL
      if (args[0] == null) return null;
      const needle = String(args[0]);
      for (let i = 1; i < args.length; i++) {
        if (args[i] != null && String(args[i]) === needle) return i;
      }
      return 0;
    }
    case 'ELT': {
      // ELT(n, a, b, ...) → 第 n 个；越界或 n 为 NULL 返回 NULL
      if (args[0] == null) return null;
      const idx = Math.floor(Number(args[0]));
      if (!Number.isFinite(idx) || idx < 1 || idx >= args.length) return null;
      return args[idx] == null ? null : String(args[idx]);
    }
    case 'JSON_ARRAY_LENGTH': {
      if (args[0] == null) return null;
      let v = args[0];
      if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch (e) { return null; }
      }
      return Array.isArray(v) ? v.length : null;
    }
    // LPAD(str, len, padstr) / RPAD 的 MySQL 语义：
    //   · len 为负/非有限 → NULL（不是空串，也不是倒着截）
    //   · 需要填充时 padstr **循环使用并截断**到恰好 len（LPAD('hi',5,'ab') = 'abahi'）
    //   · padstr 为空串且 len > 原长 → ''（MySQL 语义）；旧 while 循环此时会死循环
    case 'LPAD': {
      // #318：填充串为 NULL → 整体返回 NULL（MySQL 三值逻辑）。
      // 此前只守卫 args[0]/args[1]，args[2] 为 NULL 时用字面量 ' ' 兜底，
      // 产出 '  7' 这种错误字符串。缺省第三参（args.length < 3）才用空格填充。
      if (args[0] == null || args[1] == null) return null;
      if (args.length > 2 && args[2] == null) return null;
      const s = String(args[0]);
      const cps = Array.from(s);   // Issue #111：长度/截断都按 code point
      const n = Math.trunc(Number(args[1]));
      if (!Number.isFinite(n) || n < 0) return null;
      if (n <= cps.length) return cps.slice(0, n).join('');
      const pad = args[2] == null ? ' ' : String(args[2]);
      if (pad === '') return '';
      const padCps = Array.from(pad);
      let fill = '';
      const need = n - cps.length;
      for (let i = 0; i < need; i++) fill += padCps[i % padCps.length];
      return fill + s;
    }
    case 'RPAD': {
      // #318：同 LPAD，填充串为 NULL → 整体 NULL。
      if (args[0] == null || args[1] == null) return null;
      if (args.length > 2 && args[2] == null) return null;
      const s = String(args[0]);
      const cps = Array.from(s);   // Issue #111：长度/截断都按 code point
      const n = Math.trunc(Number(args[1]));
      if (!Number.isFinite(n) || n < 0) return null;
      if (n <= cps.length) return cps.slice(0, n).join('');
      const pad = args[2] == null ? ' ' : String(args[2]);
      if (pad === '') return '';
      const padCps = Array.from(pad);
      let fill = '';
      const need = n - cps.length;
      for (let i = 0; i < need; i++) fill += padCps[i % padCps.length];
      return s + fill;
    }
    case 'RAND': return args.length > 0 && args[0] != null ? seedRand(Number(args[0]))() : Math.random();
    case 'UNIX_TIMESTAMP': {
      // #257：显式传 NULL 与「不传参」必须区分。
      // 此前 `args.length > 0 && args[0] != null` 把两者合并成同一分支，
      // UNIX_TIMESTAMP(NULL) 于是落到 Date.now() 兜底，返回执行时刻的时间戳。
      // MySQL：date 为 NULL 时返回 NULL；只有无参形式才返回当前时间戳。
      if (args.length > 0) {
        if (args[0] == null) return null;
        // 字符串按 UTC 基准解释（与落库值同口径），Date / 数字走绝对时刻
        let ms = null;
        if (args[0] instanceof Date) ms = args[0].getTime();
        else if (typeof args[0] === 'number') ms = args[0] * 1000;
        else ms = parseUtcWallClock(String(args[0]));
        // #561：非法/越界日期按 MySQL 返回 NULL，不能伪装成 1970-01-01 的时间戳 0
        if (ms === null || !Number.isFinite(ms)) return null;
        // MySQL：输入带小数秒时返回带小数的 DECIMAL（如 '...00.123' → 1577836800.123），
        // 整数秒仍返回整数，避免给既有调用方引入 .000 尾巴。
        const secs = ms / 1000;
        return Number.isInteger(secs) ? secs : Math.round(secs * 1000) / 1000;
      }
      return Math.floor(Date.now() / 1000);
    }
    case 'GREATEST': {
      // 任一参数是 NULL 就返回 NULL（MySQL 语义）。
      // 此前直接拿 JS 的 > 比较，而 JS 里 null 会被强转成 0 ——
      // 于是 GREATEST(NULL, 1) 得 1 而 LEAST(NULL, 1) 得 NULL：
      // 这一对函数自相矛盾，总有一个是错的。
      if (!args.length || args.some(a => a == null)) return null;
      return args.reduce((m, a) => (a > m ? a : m));
    }
    case 'LEAST': {
      if (!args.length || args.some(a => a == null)) return null;
      return args.reduce((m, a) => (a < m ? a : m));
    }
    case 'INTERVAL': {
      // #435：INTERVAL(N,N1,N2,...) 返回第一个 > N 的参数下标（N 小于全部时 0）
      if (!args.length || args.some(a => a == null)) return null;
      const n = Number(args[0]);
      let i = 1;
      while (i < args.length && n >= Number(args[i])) i++;
      return i - 1;
    }
    case 'UUID': return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0; const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
    case 'UUID_SHORT': {
      // MySQL 口径：返回 64 位无符号短整数 ID。高位取时间戳，低位取进程内递增序列，
      // 保证单次会话内不重复；不依赖外部 server_id 配置。
      uuidShortSeq = (uuidShortSeq + 1n) % 0xffffn;
      const hi = BigInt(Date.now() & 0x1fffffff);
      return (hi << 16n) | uuidShortSeq;
    }
    case 'MICROSECOND': {
      // MySQL 独立标量函数：返回时间串的微秒分量（0..999999），不含秒。
      if (args[0] == null) return null;
      const d = parseSqlDate(args[0]) || parseSqlTimeOnly(args[0]);
      if (!d) return null;
      let micros = d.getUTCMilliseconds() * 1000;
      if (typeof args[0] === 'string') {
        const fm = args[0].match(/\.(\d+)/);
        if (fm) micros = Number((fm[1] + '000000').slice(0, 6));
      }
      return micros;
    }
    case 'TO_NUMBER': {
      // PG/Oracle 口径：把数值文本解析为数值；非法/不可解析返回 NULL。
      if (args[0] == null) return null;
      if (typeof args[0] === 'number') return args[0];
      const n = Number(String(args[0]).trim().replace(/,/g, ''));
      return Number.isFinite(n) ? n : null;
    }
    case 'CONVERT_TZ': {
      if (args[0] == null || args[1] == null || args[2] == null) return null;
      const d = parseSqlDate(args[0]);
      if (!d) return null;
      const fromOff = tzToMinutes(args[1]);
      const toOff = tzToMinutes(args[2]);
      if (fromOff === null || toOff === null) return null;
      const nd = new Date(d.getTime() - fromOff * 60000 + toOff * 60000);
      return fmtSqlDate(false, nd);
    }
    case 'BIT_COUNT': {
      // MySQL 口径：按 64 位无符号位统计置 1 个数。
      if (args[0] == null) return null;
      let n;
      if (typeof args[0] === 'bigint') n = args[0];
      else {
        const num = Number(args[0]);
        if (!Number.isFinite(num)) return null;
        n = BigInt(Math.trunc(num));
      }
      n = BigInt.asUintN(64, n);
      let cnt = 0;
      while (n > 0n) { cnt += Number(n & 1n); n >>= 1n; }
      return cnt;
    }
    case 'TO_BASE64':
      if (args[0] == null) return null;
      return Buffer.from(String(args[0]), 'utf8').toString('base64');
    case 'FROM_BASE64':
      if (args[0] == null) return null;
      return Buffer.from(String(args[0]), 'base64').toString('utf8');
    // ===== 加密哈希标量函数（MD5 / SHA1 / SHA2）；NULL 入参返回 NULL =====
    case 'MD5': {
      if (args[0] == null) return null;
      return crypto.createHash('md5').update(String(args[0]), 'utf8').digest('hex');
    }
    case 'SHA1': case 'SHA': {
      if (args[0] == null) return null;
      return crypto.createHash('sha1').update(String(args[0]), 'utf8').digest('hex');
    }
    case 'SHA2': {
      if (args[0] == null || args[1] == null) return null;
      const alg = { 224: 'sha224', 256: 'sha256', 384: 'sha384', 512: 'sha512', 0: 'sha256' }[Number(args[1])];
      if (!alg) return null;
      return crypto.createHash(alg).update(String(args[0]), 'utf8').digest('hex');
    }
    case 'TIMESTAMPADD': {
      // TIMESTAMPADD(unit, n, datetime)：把 n 个 unit 加到 datetime 上（同族 TIMESTAMPDIFF 反向）。
      const raw0 = rawArgs[0];
      const unit = String(args[0] != null ? args[0]
        : (raw0 && raw0.type === 'column' ? raw0.name : '')).toUpperCase();
      const n = Number(args[1]);
      const base = parseSqlDate(args[2]);
      if (!base || !Number.isFinite(n)) return null;
      const d = new Date(base.getTime());
      switch (unit) {
        case 'MICROSECOND': d.setUTCMilliseconds(d.getUTCMilliseconds() + n / 1000); break;
        case 'SECOND': case 'SECONDS': d.setUTCSeconds(d.getUTCSeconds() + n); break;
        case 'MINUTE': case 'MINUTES': d.setUTCMinutes(d.getUTCMinutes() + n); break;
        case 'HOUR': case 'HOURS': d.setUTCHours(d.getUTCHours() + n); break;
        case 'DAY': case 'DAYS': d.setUTCDate(d.getUTCDate() + n); break;
        case 'WEEK': case 'WEEKS': d.setUTCDate(d.getUTCDate() + n * 7); break;
        case 'MONTH': case 'MONTHS': addMonthsClamped(d, n); break;
        case 'QUARTER': addMonthsClamped(d, n * 3); break;
        case 'YEAR': case 'YEARS': addMonthsClamped(d, n * 12); break;
        default: return null;
      }
      const timeUnit = /^(MICROSECOND|SECOND|MINUTE|HOUR)S?$/.test(unit);
      return fmtSqlDate(!timeUnit, d);
    }
    case 'JSON_VALUE': {
      // JSON_VALUE(json_doc, path)：按路径取值，标量脱引号返回裸值；对象/数组回 JSON 文本。
      const json = args[0], path = args[1];
      if (json == null || path == null) return null;
      let data = json;
      if (typeof json === 'string') { try { data = JSON.parse(json); } catch (e) { return null; } }
      const MISSING = {};
      const v = jsonPathGet(data, String(path), MISSING);
      if (v === MISSING) return null;
      if (v == null) return null;
      if (typeof v === 'object') return JSON.stringify(v);
      return v;
    }
    case 'DATABASE': case 'SCHEMA': return row && row.__db !== undefined ? row.__db : null;
    // ===== JSON 函数（B2 修复：此前未实现，静默返回 NULL）=====
    // 辅助函数：获取 JSON 值的类型
    function getJsonType(val) {
      // MySQL 8.0 的 JSON_TYPE 返回**大写**类型名，且数字区分 INTEGER / DOUBLE
      // （此前返回小写、数字统一 'number'，与 MySQL 不一致）。
      if (val === null) return 'NULL';
      if (Array.isArray(val)) return 'ARRAY';
      if (typeof val === 'object') return 'OBJECT';
      if (typeof val === 'string') return 'STRING';
      if (typeof val === 'number') return Number.isInteger(val) ? 'INTEGER' : 'DOUBLE';
      if (typeof val === 'boolean') return 'BOOLEAN';
      return 'UNKNOWN';
    }
    case 'JSON_OBJECT': {
      // JSON_OBJECT(k1, v1, k2, v2, ...) → { k1: v1, k2: v2 }
      // MySQL 要求参数成对；奇数个时抛错（1582 Incorrect parameter count），
      // 不能静默丢弃落单的末位键。
      if (args.length % 2 !== 0) {
        throw createError('ER_PARSE_ERROR', 'JSON_OBJECT: odd number of arguments; expected key/value pairs');
      }
      const obj = {};
      for (let i = 0; i + 1 < args.length; i += 2) {
        const k = args[i];
        // MySQL：键名不得为 NULL；不能把 NULL 静默转成空串 "" 作键。
        if (k == null) throw createError('ER_PARSE_ERROR', 'JSON_OBJECT: key name cannot be NULL');
        obj[String(k)] = args[i + 1] === undefined ? null : args[i + 1];
      }
      return obj;
    }
    case 'JSON_ARRAY': {
      // #438：MySQL 返回 JSON 文本（文本协议下是字符串），不能泄漏 JS 数组对象
      const values = args.map(v => v === undefined ? null : v);
      return JSON.stringify(values);
    }
    case 'JSON_EXTRACT': {
      // JSON_EXTRACT(json, '$.key' or '$.a.b' [, path] ...) → 值；多条路径时按序打包成数组
      const json = args[0];
      const paths = args.slice(1).map(p => p == null ? '' : String(p));
      if (json == null || paths.length === 0) return null;
      // 解析 JSON 字符串或对象
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      if (paths.length === 1) return jsonRawValue(jsonPathGet(data, paths[0]));
      return paths.map(p => jsonRawValue(jsonPathGet(data, p)));
    }
    case 'JSON_KEYS': {
      // JSON_KEYS(json[, path]) → [key1, key2, ...]；给定时先沿 path 定位到目标对象
      const json = args[0];
      const path = args[1];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      if (path != null) data = jsonPathGet(data, String(path));
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
      return Object.keys(data);
    }
    case 'JSON_LENGTH': {
      // JSON_LENGTH(json[, path]) → 元素数/长度
      const json = args[0];
      const path = args[1];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      if (path != null) {
        // 按路径提取后取长度
        const p = String(path).replace(/^\$\.?/, '');
        if (p === '') return Array.isArray(data) ? data.length : (typeof data === 'object' && data !== null ? Object.keys(data).length : 0);
        let current = data;
        for (const seg of p.split('.')) {
          if (current == null) return null;
          const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
          if (arrMatch) {
            const key = arrMatch[1];
            const idx = parseInt(arrMatch[2], 10);
            if (key) current = current[key];
            if (Array.isArray(current)) current = current[idx];
            else return null;
          } else {
            if (typeof current !== 'object' || current === null) return null;
            current = current[seg];
          }
        }
        if (current == null) return null;
        if (Array.isArray(current)) return current.length;
        if (typeof current === 'object') return Object.keys(current).length;
        // JSON 标量（字符串/数字/布尔/null）的 JSON_LENGTH 恒为 1，不能按字符长度计
        return 1;
      }
      if (Array.isArray(data)) return data.length;
      if (typeof data === 'object' && data !== null) return Object.keys(data).length;
      return 1;
    }
    case 'JSON_MERGE': case 'JSON_MERGE_PRESERVE': {
      // JSON_MERGE_PRESERVE(json1, json2, ...) → 合并后的 JSON
      const items = args.filter(a => a != null);
      if (!items.length) return null;
      const parsed = items.map(item => {
        if (typeof item === 'string') { try { return JSON.parse(item); } catch (e) { return null; } }
        return item;
      }).filter(a => a != null);
      if (!parsed.length) return null;
      // 递归合并
      function mergePreserve(target, source) {
        if (Array.isArray(target) && Array.isArray(source)) {
          return [...target, ...source];
        }
        if (typeof target === 'object' && target !== null && typeof source === 'object' && source !== null && !Array.isArray(target) && !Array.isArray(source)) {
          const result = { ...target };
          for (const k of Object.keys(source)) {
            if (k in result) result[k] = mergePreserve(result[k], source[k]);
            else result[k] = source[k];
          }
          return result;
        }
        // PRESERVE 语义：叶值相遇把两侧值追加成数组（标量+标量 / 标量+数组 /
        // 数组+标量都合并），只有 JSON_MERGE_PATCH 才按后值覆盖。
        const wrap = (v) => (Array.isArray(v) ? v : [v]);
        if (target === undefined) return source;
        return [...wrap(target), ...wrap(source)];
      }
      return parsed.reduce((acc, cur) => mergePreserve(acc, cur));
    }
    case 'JSON_MERGE_PATCH': {
      // JSON_MERGE_PATCH(json1, json2, ...) → RFC 7396 合并
      // 注意：只过滤 SQL NULL/undefined 入参；JSON null 文档（JSON.parse('null')）
      // 必须保留参与 reduce，由 mergePatch 规则 2「来源为非对象时结果即来源」返回 SQL NULL，
      // 不能在入参层被 filter(a => a != null) 丢掉。
      const items = args.filter(a => a !== null && a !== undefined);
      if (!items.length) return null;
      const parsed = items.map(item => {
        if (typeof item === 'string') { try { return JSON.parse(item); } catch (e) { return undefined; } }
        return item;
      }).filter(a => a !== undefined);
      if (!parsed.length) return null;
      function mergePatch(target, source) {
        if (typeof source !== 'object' || source === null || Array.isArray(source)) return source;
        if (typeof target !== 'object' || target === null || Array.isArray(target)) return { ...source };
        const result = { ...target };
        for (const k of Object.keys(source)) {
          if (source[k] === null) delete result[k];
          else result[k] = mergePatch(result[k], source[k]);
        }
        return result;
      }
      return parsed.reduce((acc, cur) => mergePatch(acc, cur));
    }
    case 'JSON_OBJECTAGG': {
      // JSON_OBJECTAGG(key, value) → { key: value } (聚合函数)
      // 在 JSQL 中作为普通函数调用，接收 key 和 value
      const key = args[0];
      const value = args[1];
      if (key == null) return null;
      const obj = {};
      obj[String(key)] = value === undefined ? null : value;
      return obj;
    }
    case 'JSON_ARRAYAGG': {
      // JSON_ARRAYAGG(expr) → [expr] (聚合函数)
      // 在 JSQL 中作为普通函数调用，接收单个值
      const val = args[0];
      return [val === undefined ? null : val];
    }
    case 'JSON_SET': {
      // JSON_SET(json, path, val, ...) → 设置值（路径存在则更新，不存在则创建）
      const json = args[0];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      // 深拷贝
      data = JSON.parse(JSON.stringify(data));
      for (let i = 1; i + 1 < args.length; i += 2) {
        const path = String(args[i]);
        const val = args[i + 1];
        const p = path.replace(/^\$\.?/, '');
        if (p === '') continue;
        const segments = p.split('.');
        const lastIsArr = /\[(\d+)\]$/.test(segments[segments.length - 1]);
        let current = data;
        for (let j = 0; j < segments.length - 1; j++) {
          const seg = segments[j];
          const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
          if (arrMatch) {
            const key = arrMatch[1];
            const idx = parseInt(arrMatch[2], 10);
            if (key) {
              if (!(key in current) || current[key] == null) current[key] = [];
              current = current[key];
            }
            if (Array.isArray(current)) {
              if (idx < current.length) current = current[idx];
              else { current[idx] = {}; current = current[idx]; }
            } else { current = null; break; }
          } else {
            if (typeof current !== 'object' || current === null) { current = null; break; }
            // 末段是数组下标时，新建中间层应为数组而非对象（对象路径 $.obj.b 保持对象）。
            if (!(seg in current)) current[seg] = lastIsArr ? [] : {};
            current = current[seg];
          }
        }
        if (current == null) continue;
        const last = segments[segments.length - 1];
        const arrMatch = last.match(/^([^\[]*)\[(\d+)\]$/);
        if (arrMatch) {
          const key = arrMatch[1];
          const idx = parseInt(arrMatch[2], 10);
          if (key) {
            if (!(key in current) || current[key] == null) current[key] = [];
            current = current[key];
          }
          if (Array.isArray(current)) {
            while (current.length <= idx) current.push(null);
            current[idx] = val;
          }
        } else {
          current[last] = val;
        }
      }
      return data;
    }
    case 'JSON_REPLACE': {
      // JSON_REPLACE(json, path, val, ...) → 仅替换已存在路径的值；缺失路径保持原样
      // （与 JSON_SET 的「存在更新、不存在创建」相对）。
      const json = args[0];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      data = JSON.parse(JSON.stringify(data));
      for (let i = 1; i + 1 < args.length; i += 2) {
        const path = String(args[i]);
        const val = args[i + 1];
        const p = path.replace(/^\$\.?/, '');
        if (p === '') continue;
        const MISSING = {};
        if (jsonPathGet(data, path, MISSING) === MISSING) continue; // 路径不存在：不新增
        const segments = p.split('.');
        let current = data;
        let alive = true;
        for (let j = 0; j < segments.length - 1; j++) {
          const seg = segments[j];
          const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
          if (arrMatch) {
            const key = arrMatch[1];
            const idx = parseInt(arrMatch[2], 10);
            if (key) current = current[key];
            if (Array.isArray(current)) current = current[idx];
            else { alive = false; break; }
          } else {
            if (typeof current !== 'object' || current === null) { alive = false; break; }
            current = current[seg];
          }
        }
        if (!alive || current == null) continue;
        const last = segments[segments.length - 1];
        const arrMatch = last.match(/^([^\[]*)\[(\d+)\]$/);
        if (arrMatch) {
          const key = arrMatch[1];
          const idx = parseInt(arrMatch[2], 10);
          if (key) current = current[key];
          if (Array.isArray(current) && idx < current.length) current[idx] = val;
        } else if (typeof current === 'object' && current !== null && last in current) {
          current[last] = val;
        }
      }
      return data;
    }
    case 'JSON_INSERT': {
      // JSON_INSERT(json, path, val, ...) → 仅路径不存在时插入
      const json = args[0];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      data = JSON.parse(JSON.stringify(data));
      for (let i = 1; i + 1 < args.length; i += 2) {
        const path = String(args[i]);
        const val = args[i + 1];
        const p = path.replace(/^\$\.?/, '');
        if (p === '') continue;
        const segments = p.split('.');
        let current = data;
        let exists = true;
        for (let j = 0; j < segments.length - 1; j++) {
          const seg = segments[j];
          const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
          if (arrMatch) {
            const key = arrMatch[1];
            const idx = parseInt(arrMatch[2], 10);
            if (key) current = current[key];
            if (Array.isArray(current)) current = current[idx];
            else { exists = false; break; }
          } else {
            if (typeof current !== 'object' || current === null || !(seg in current)) { exists = false; break; }
            current = current[seg];
          }
        }
        if (!exists) continue;
        const last = segments[segments.length - 1];
        // audit16 B-01：末尾段同样解析 [idx] 数组下标（此前整体被当成字面量对象键，
        // 数组既未插入又多出一个带方括号的脏键）。
        const lastArrMatch = last.match(/^([^\[]*)\[(\d+)\]$/);
        if (lastArrMatch) {
          const key = lastArrMatch[1];
          const idx = parseInt(lastArrMatch[2], 10);
          let target = current;
          if (key) target = current[key];
          if (key && (target == null || typeof target !== 'object')) {
            // 源对象无此键（或值为标量）：新建数组并写入首元素（新数组路径可整体创建）。
            current[key] = [val];
            continue;
          }
          if (Array.isArray(target)) {
            // JSON_INSERT 仅在路径不存在时插入：已存在下标不覆盖；越界追加到数组尾。
            if (idx < target.length) continue;
            if (key) current[key] = target.concat(val);
            else target.push(val);
          }
        } else if (typeof current === 'object' && current !== null && !(last in current)) {
          current[last] = val;
        }
      }
      return data;
    }
    case 'JSON_REMOVE': {
      // JSON_REMOVE(json, path, ...) → 删除路径
      const json = args[0];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      data = JSON.parse(JSON.stringify(data));
      for (let i = 1; i < args.length; i++) {
        const path = String(args[i]);
        const p = path.replace(/^\$\.?/, '');
        if (p === '') continue;
        const segments = p.split('.');
        let current = data;
        for (let j = 0; j < segments.length - 1; j++) {
          const seg = segments[j];
          const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
          if (arrMatch) {
            const key = arrMatch[1];
            const idx = parseInt(arrMatch[2], 10);
            if (key) current = current[key];
            if (Array.isArray(current)) current = current[idx];
            else { current = null; break; }
          } else {
            if (typeof current !== 'object' || current === null) { current = null; break; }
            current = current[seg];
          }
        }
        if (current == null) continue;
        const last = segments[segments.length - 1];
        const arrMatch = last.match(/^([^\[]*)\[(\d+)\]$/);
        if (arrMatch) {
          const key = arrMatch[1];
          const idx = parseInt(arrMatch[2], 10);
          if (key) current = current[key];
          if (Array.isArray(current)) current.splice(idx, 1);
        } else if (Array.isArray(current) && /^\d+$/.test(last)) {
          // 点号数字下标（$.1）：数组按下标 splice，不能 delete 字符串键留下 null 空洞
          current.splice(parseInt(last, 10), 1);
        } else {
          delete current[last];
        }
      }
      return data;
    }
    case 'JSON_UNQUOTE': {
      // JSON_UNQUOTE(json_val) → 去掉 JSON 字符串的引号
      const val = args[0];
      if (val == null) return null;
      if (typeof val === 'string') {
        // 如果是 JSON 字符串（带引号），解析它
        const trimmed = val.trim();
        if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
          try { return JSON.parse(trimmed); } catch (e) { return trimmed.slice(1, -1); }
        }
        return val;
      }
      return val;
    }
    case 'JSON_QUOTE': {
      // JSON_QUOTE(str) → 给字符串加引号
      const val = args[0];
      if (val == null) return null;
      return JSON.stringify(String(val));
    }
    case 'JSON_TYPE': {
      // JSON_TYPE(json[, path]) → 返回类型
      const json = args[0];
      const path = args[1];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      if (path != null) {
        const p = String(path).replace(/^\$\.?/, '');
        if (p === '') return getJsonType(data);
        let current = data;
        for (const seg of p.split('.')) {
          if (current == null) return null;
          const arrMatch = seg.match(/^([^\[]*)\[(\d+)\]$/);
          if (arrMatch) {
            const key = arrMatch[1];
            const idx = parseInt(arrMatch[2], 10);
            if (key) current = current[key];
            if (Array.isArray(current)) current = current[idx];
            else return null;
          } else {
            if (typeof current !== 'object' || current === null) return null;
            current = current[seg];
          }
        }
        // audit15 pr02 B-02：取到不存在的对象键 / 越界数组下标后 current 是
        // undefined（JSON null 才是 null）；与 JSON_KEYS / JSON_LENGTH 缺失路径
        // 口径一致返回 NULL，不再落到 getJsonType 兜底的 'UNKNOWN'。
        if (current === undefined) return null;
        return getJsonType(current);
      }
      return getJsonType(data);
    }
    case 'JSON_DEPTH': {
      // JSON_DEPTH(json) → 返回深度
      const json = args[0];
      if (json == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      // MySQL 8.0 的 JSON_DEPTH 口径：
      //   标量 / 空容器          → 1
      //   非空、元素全是标量     → 2
      //   含非标量元素           → 3 起（每深一层 +1）
      // 此前把 flat object 算成 1，与 MySQL 不一致。
      // 用显式栈迭代，避免深 JSON 爆栈。
      function depth(obj) {
        if (obj === null || typeof obj !== 'object') return 1;
        let max = 1;
        const stack = [{ o: obj, d: 1 }];
        while (stack.length) {
          const { o, d } = stack.pop();
          if (o === null || typeof o !== 'object') continue;
          const values = Array.isArray(o) ? o : Object.keys(o).map(k => o[k]);
          const cur = values.length === 0 ? d : d + 1;
          if (cur > max) max = cur;
          for (const x of values) {
            if (x !== null && typeof x === 'object') stack.push({ o: x, d: cur });
          }
        }
        return max;
      }
      return depth(data);
    }
    case 'JSON_VALID': {
      // JSON_VALID(json) → 1 if valid JSON, 0 otherwise
      const val = args[0];
      // #563：MySQL 的 JSON_VALID(NULL) 返回 NULL（未知值），不是 0（非法 JSON）
      if (val == null) return null;
      if (typeof val !== 'string') return 1; // 非字符串视为有效
      try { JSON.parse(val); return 1; } catch (e) { return 0; }
    }
    case 'JSON_SEARCH': {
      // JSON_SEARCH(json, one_or_all, search_str) → 搜索路径
      const json = args[0];
      const mode = String(args[1] == null ? '' : args[1]).toLowerCase();
      const search = args[2];
      if (json == null || search == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      // MySQL 的 search_str 是 **LIKE 模式**（% 任意串、_ 单字符，\ 转义），
      // 且 JSON_SEARCH 大小写敏感（#105）。旧实现用 String.includes +
      // toLowerCase：既不支持通配符，又把 'hello' 错配到 'Hello'。
      // 复用 likeMatch(ci=false)，与 SQL 的 LIKE 语义保持一致。
      const searchStr = String(search);
      const results = [];
      function searchObj(obj, currentPath) {
        if (typeof obj === 'string' && likeMatch(obj, searchStr, false) === true) {
          results.push(currentPath);
        } else if (Array.isArray(obj)) {
          obj.forEach((item, i) => searchObj(item, currentPath + '[' + i + ']'));
        } else if (typeof obj === 'object' && obj !== null) {
          for (const k of Object.keys(obj)) {
            searchObj(obj[k], currentPath ? currentPath + '.' + k : '$.' + k);
          }
        }
      }
      searchObj(data, '$');
      if (results.length === 0) return null;
      if (mode === 'one') return results[0];
      return results;
    }
    case 'JSON_CONTAINS': {
      // MySQL: JSON_CONTAINS(target, candidate[, path]) → 1 / 0
      //
      // 旧实现是 `JSON.stringify(data).includes(JSON.stringify(val))`，
      // 有两个错（#105）：
      //   1. candidate 是 JSON 文本，从未被解析 —— '2' 一直是字符串 "2"，
      //      所以 '[1,2,3]' 里找不到 '"2"'；只有数值字面量 2 碰巧能命中。
      //   2. 可选的第三个 path 参数被完全忽略。
      // 同文件里本来就有正确的 jsonContainsValue()（数组/对象/标量递归），
      // 只是这里没用。现在解析 candidate、用 jsonPathGet 应用 path，再委托它。
      const json = args[0];
      const val = args[1];
      const path = args[2];
      if (json == null || val === undefined) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      if (path != null && String(path) !== '$' && String(path) !== '') {
        // 用哨兵区分「路径不存在」和「该路径的值恰好是 JSON null」。
        // jsonPathGet 默认把两者都返回 null；直接判 === null 会把合法的
        // JSON null 误判成找不到（JSON_CONTAINS('{"a":null}','null','$.a')
        // 会错返回 0）。
        const MISSING = {};
        const sliced = jsonPathGet(data, String(path), MISSING);
        if (sliced === MISSING) return 0;
        data = sliced;
      }
      let candidate = val;
      if (typeof val === 'string') {
        try { candidate = JSON.parse(val); } catch (e) { /* 非法 JSON 文本按字面字符串处理 */ }
      }
      return jsonContainsValue(data, candidate) ? 1 : 0;
    }
    case 'JSON_OVERLAPS': {
      // JSON_OVERLAPS(json1, json2) → 1 / 0：两个 JSON 文档是否共享公共元素。
      //   数组 ↔ 数组：至少一个共同元素；对象 ↔ 对象：至少一个共同键值对；
      //   标量：两者相等；任一参数为 NULL → NULL。
      const a = args[0], b = args[1];
      if (a == null || b == null) return null;
      const parseJson = (v) => {
        if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return v; } }
        return v;
      };
      const x = parseJson(a), y = parseJson(b);
      if (Array.isArray(x) && Array.isArray(y)) {
        return y.some(vi => x.some(ui => jsonDeepEqual(ui, vi))) ? 1 : 0;
      }
      // 数组 ↔ 标量：标量作为数组元素出现即算重叠（对称两种方向）
      if (Array.isArray(x) && y != null && typeof y !== 'object') {
        return x.some(ui => jsonDeepEqual(ui, y)) ? 1 : 0;
      }
      if (Array.isArray(y) && x != null && typeof x !== 'object') {
        return y.some(ui => jsonDeepEqual(ui, x)) ? 1 : 0;
      }
      if (x && typeof x === 'object' && !Array.isArray(x) &&
          y && typeof y === 'object' && !Array.isArray(y)) {
        return Object.keys(x).some(k => Object.prototype.hasOwnProperty.call(y, k) && jsonDeepEqual(x[k], y[k])) ? 1 : 0;
      }
      if (!Array.isArray(x) && !Array.isArray(y) && typeof x !== 'object' && typeof y !== 'object') {
        return jsonDeepEqual(x, y) ? 1 : 0;
      }
      // 数组 ↔ 对象：不存在公共元素/键值对口径 → 0
      return 0;
    }
    case 'JSON_CONTAINS_PATH': {
      // JSON_CONTAINS_PATH(json, 'one'|'all', path[, ...]) → 1 / 0：给定路径是否存在。
      //   'one' 任一命中、'all' 全部命中；json 或 mode 为 NULL → NULL。
      const json = args[0];
      const mode = args[1];
      const paths = args.slice(2).map(p => p == null ? null : String(p));
      if (json == null || mode == null) return null;
      let data = json;
      if (typeof json === 'string') {
        try { data = JSON.parse(json); } catch (e) { return null; }
      }
      const MISSING = {};
      const hit = paths.map(p => p != null && jsonPathGet(data, p, MISSING) !== MISSING);
      if (hit.length === 0) return 0;
      const modeStr = String(mode).toLowerCase();
      // MySQL：one_or_all 仅允许 'one' / 'all'；非法值必须报错，不能静默按 'one' 兜底。
      if (modeStr !== 'one' && modeStr !== 'all') {
        throw createError('ER_PARSE_ERROR', `JSON_CONTAINS_PATH: invalid mode '${String(mode)}'; expected 'one' or 'all'`);
      }
      return modeStr === 'all'
        ? (hit.every(Boolean) ? 1 : 0)
        : (hit.some(Boolean) ? 1 : 0);
    }
    case 'VECTOR_DISTANCE': {
      // VECTOR_DISTANCE(a, b[, metric]) — metric: cosine (default) | l2 | inner/dot
      // 统一「越小越近」口径：cosine = 1-cos，l2 = 欧氏距离，inner/dot = 负内积（pgvector <#> 口径）
      const a = args[0], b = args[1], metric = args[2];
      if (a === null || a === undefined || b === null || b === undefined) return null;
      // 任一参数为 NULL（含显式 NULL 的 metric）即返回 NULL；仅省略参数才回退默认 cosine。
      if (metric === null) return null;
      return vectorLib.vectorDistance(a, b, metric);
    }
    case 'COSINE_SIMILARITY': {
      const a = args[0], b = args[1];
      if (a === null || a === undefined || b === null || b === undefined) return null;
      return vectorLib.cosineSimilarity(a, b);
    }
    case 'COSINE_DISTANCE': {
      const a = args[0], b = args[1];
      if (a === null || a === undefined || b === null || b === undefined) return null;
      return vectorLib.cosineDistance(a, b);
    }
    case 'L2_DISTANCE': {
      const a = args[0], b = args[1];
      if (a === null || a === undefined || b === null || b === undefined) return null;
      return vectorLib.l2Distance(a, b);
    }
    case 'INNER_PRODUCT': {
      const a = args[0], b = args[1];
      if (a === null || a === undefined || b === null || b === undefined) return null;
      return vectorLib.innerProduct(a, b);
    }
    case 'VECTOR_NORM': {
      const a = args[0];
      if (a === null || a === undefined) return null;
      return vectorLib.vectorNorm(a);
    }
    case 'VECTOR_DIMS': {
      const a = args[0];
      if (a === null || a === undefined) return null;
      return vectorLib.vectorDims(a);
    }
    // 正则标量函数：默认大小写不敏感（与 RLIKE/REGEXP 运算符口径一致）；非法模式归一 1139
    case 'REGEXP_LIKE': {
      if (args[0] == null || args[1] == null) return null;
      let re;
      try { re = new RegExp(String(args[1]), 'i'); }
      catch (e) { const err = new Error('Illegal argument to a regular expression'); err.code = 'ER_REGEXP_ERROR'; err.errno = 1139; err.sqlState = '42000'; throw err; }
      return re.test(String(args[0])) ? 1 : 0;
    }
    case 'REGEXP_REPLACE': {
      if (args[0] == null || args[1] == null || args[2] == null) return null;
      let re;
      try { re = new RegExp(String(args[1]), 'gi'); }
      catch (e) { const err = new Error('Illegal argument to a regular expression'); err.code = 'ER_REGEXP_ERROR'; err.errno = 1139; err.sqlState = '42000'; throw err; }
      return String(args[0]).replace(re, String(args[2]));
    }
    case 'REGEXP_SUBSTR': {
      if (args[0] == null || args[1] == null) return null;
      let re;
      try { re = new RegExp(String(args[1]), 'i'); }
      catch (e) { const err = new Error('Illegal argument to a regular expression'); err.code = 'ER_REGEXP_ERROR'; err.errno = 1139; err.sqlState = '42000'; throw err; }
      const m = String(args[0]).match(re);
      return m ? m[0] : null;
    }
    default:
      // #185：未知/拼错的函数不能伪装成 NULL，否则 WHERE 里会静默变成 0 行
      throw createError('ER_FUNCTION_NOT_EXIST', name);
  }
}

function seedRand(seed) {
  let s = Math.abs(seed) % 2147483647;
  if (s <= 0) s = 1;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

// UUID_SHORT() 进程内递增序列（低 16 位）。
let uuidShortSeq = 0n;

// ci 默认 true：保持 LIKE 既有的大小写不敏感行为不变；ILIKE 同为不敏感。
// escape：可选转义符（ESCAPE 子句），默认反斜杠；转义符后跟 % _ 或转义符本身按字面量匹配。
function likeMatch(value, pattern, ci = true, escape = '\\') {
  // #94：NULL LIKE ... → UNKNOWN(null)，不能当 false。
  if (value === null || value === undefined) return null;
  // #94：MySQL 语义——数值列（及其他类型）先转成字符串再 LIKE（10 LIKE '1%' → '10' LIKE '1%' → true）。
  const sv = String(value);
  const p = String(pattern);
  const e = (escape === null || escape === undefined || escape === '') ? '\\' : String(escape);
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === e && i + 1 < p.length && (p[i + 1] === '%' || p[i + 1] === '_' || p[i + 1] === e)) {
      out += reEsc(p[i + 1]);
      i++;
      continue;
    }
    if (ch === '%') out += '.*';
    else if (ch === '_') out += '.';
    else out += reEsc(ch);
  }
  // #560：u 标志让 `_` 编译出的 `.` 匹配一个 Unicode 字符（code point），
  // 而不是一个 UTF-16 code unit；否则 emoji 等代理对占两个单元会漏匹配。
  return new RegExp('^' + out + '$', (ci ? 'i' : '') + 'u').test(sv);
}

// SIMILAR TO：SQL 标准正则谓词。`%`→`.*`、`_`→`.`，保留 `| () []` 分组/交替/字符类，
// 其余正则元字符转义；整串锚定匹配（PG 语义），大小写敏感。
function similarToMatch(value, pattern) {
  if (value === null || value === undefined) return null;
  const sv = String(value);
  const p = String(pattern);
  let out = '';
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '[') { inClass = true; out += ch; continue; }
    if (ch === ']') { inClass = false; out += ch; continue; }
    if (inClass) { out += ch; continue; }
    if (ch === '%') out += '.*';
    else if (ch === '_') out += '.';
    else if (ch === '|' || ch === '(' || ch === ')') out += ch;
    else out += ch.replace(/[.*+?^${}+?{}\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$', 'u').test(sv);
}

/** 解析 PG 的路径字面量：'{a,b}' 或数组 → ['a','b'] */
function parsePgPath(key) {
  if (Array.isArray(key)) return key.map(String);
  if (typeof key === 'string') {
    const s = key.trim();
    if (s.startsWith('{') && s.endsWith('}')) {
      return s.slice(1, -1).split(',').map(x => x.trim().replace(/^"(.*)"$/, '$1')).filter(x => x !== '');
    }
    return [s];
  }
  return [String(key)];
}

/** 把可能是 JSON 字符串的值归一为 JS 值 */
function toJsonValue(v) {
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return v; } }
  return v;
}

/** JSON 包含语义（PG 的 @> / <@）。swap=true 时判断 target 是否包含 container。 */
function jsonContains(a, b, swap) {
  const container = toJsonValue(swap ? b : a);
  const target = toJsonValue(swap ? a : b);
  return jsonContainsValue(container, target);
}

// JSON 深比较（类型敏感）：供 JSON_OVERLAPS 判断公共元素/键值对。
function jsonDeepEqual(u, v) {
  if (u === v) return true;
  if (u === null || v === null || u === undefined || v === undefined) return u == v;
  const ua = Array.isArray(u), va = Array.isArray(v);
  if (ua || va) {
    if (!ua || !va) return false;
    return u.length === v.length && u.every((ui, i) => jsonDeepEqual(ui, v[i]));
  }
  if (typeof u === 'object' && typeof v === 'object') {
    const uk = Object.keys(u), vk = Object.keys(v);
    return uk.length === vk.length && uk.every(k => Object.prototype.hasOwnProperty.call(v, k) && jsonDeepEqual(u[k], v[k]));
  }
  return false;
}

function jsonContainsValue(container, target) {
  if (target === null || target === undefined) return true;
  if (Array.isArray(target)) {
    if (!Array.isArray(container)) return false;
    return target.every(t => container.some(c => jsonContainsValue(c, t)));
  }
  if (typeof target === 'object') {
    if (container === null || typeof container !== 'object') return false;
    // 容器为数组：遍历元素与候选对象递归比较（与数组候选分支对称）
    if (Array.isArray(container)) return container.some(c => jsonContainsValue(c, target));
    return Object.keys(target).every(k => Object.prototype.hasOwnProperty.call(container, k) && jsonContainsValue(container[k], target[k]));
  }
  // JSON 包含是**类型敏感**的：数字 2 与字符串 "2" 是不同值（MySQL / PG
  // 都如此）。此前用 String(c) === String(target) 做宽松比较，导致
  // JSON_CONTAINS('[1,2,3]', '"2"') 错返回 1。PG 的 @> 同样受益于此修正。
  if (Array.isArray(container)) return container.some(c => c === target);
  if (container !== null && typeof container === 'object') return false;
  return container === target;
}

/** JSON 键存在（PG 的 ? / ?| / ?&）。keys 为单个键名或 '{a,b}' 形式的键列表。 */
function jsonKeyExists(base, keys, mode) {
  const v = toJsonValue(base);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const has = (k) => Object.prototype.hasOwnProperty.call(v, k);
  if (mode === '?|') return parsePgPath(keys).some(has);
  if (mode === '?&') return parsePgPath(keys).every(has);
  return has(String(keys));
}

function extractEqualPushdown(expr, schema) {
  if (!expr || !schema) return null;
  const filter = {};
  const restParts = [];
  const walk = (node) => {
    if (!node) return;
    if (node.type === 'and') { walk(node.left); walk(node.right); return; }
    if (node.type === 'compare' && node.op === '=') {
      const col = node.left && node.left.type === 'column' ? node.left.name : null;
      const val = node.right && (node.right.type === 'literal' || node.right.type === 'value') ? node.right.value : undefined;
      if (col && val !== undefined && val !== null && schema[col] && !(schema[col].primaryKey && schema[col].autoIncrement === false)) {
        filter[col] = val;
        return;
      }
    }
    restParts.push(node);
  };
  walk(expr);
  if (Object.keys(filter).length === 0) return null;
  let rest = null;
  if (restParts.length === 1) rest = restParts[0];
  else if (restParts.length > 1) rest = restParts.slice(1).reduce((a, b) => ({ type: 'and', left: a, right: b }), restParts[0]);
  return { filter, rest };
}

// C/08：默认 collation 为 CI，去重键里的字符串值先折叠大小写（显式 BINARY/COLLATE
// 口径归 C/09 处理，这里只做默认 CI）。列名键保持原样，只折叠值叶子。
function ciFoldValue(v) {
  if (typeof v === 'string') return v.toLowerCase();
  if (Array.isArray(v)) return v.map(ciFoldValue);
  if (v && typeof v === 'object' && !(v instanceof Date) && typeof v !== 'bigint' &&
      !(typeof Buffer !== 'undefined' && Buffer.isBuffer(v))) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = ciFoldValue(x);
    return out;
  }
  return v;
}
function ciRowKey(row) { return bigintJson.stringify(ciFoldValue(row)); }

// 行去重（保持首次出现顺序），供 UNION / INTERSECT / EXCEPT 的 DISTINCT 语义使用
function dedupeRows(rows) {
  const seen = new Set();
  return rows.filter(r => {
    // #78：去重键用 BigInt 安全序列化；C/08：默认 CI 先折叠字符串大小写。
    const k = ciRowKey(r);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * 集合运算两侧列数必须一致（#60）。
 * MySQL/PostgreSQL 遇到列数不同的组合查询会直接报错；此前 jsql-neo 静默按左分支
 * 截断，第二个 SELECT 多出的列被丢弃 → 静默数据丢失。
 */
function assertSetOpColumnCount(left, right) {
  const lc = (left && left.columns ? left.columns.length : 0);
  const rc = (right && right.columns ? right.columns.length : 0);
  if (lc !== rc) {
    const err = new Error('The used SELECT statements have a different number of columns');
    err.code = 'ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT';
    err.errno = 1222;
    throw err;
  }
}

// 比较前把布尔归一化为 1/0，但只在“另一侧是数值/布尔”时做，
// 避免把 true 与字符串 'true' 的比较悄悄改成 1 与 'true' 的比较。
function normalizeCmpValue(a, other) {
  if (typeof a !== 'boolean') return a;
  // #83：MySQL BOOL/TINYINT(1) 语义下，布尔与数值字符串 '1'/'0' 直接可比。
  // 此前只认 number/boolean，导致 WHERE b = '1'（b 为 BOOLEAN）恒为空。
  const otherIsNumeric = typeof other === 'number' || typeof other === 'boolean' ||
    (typeof other === 'string' && /^[0-9]+$/.test(other.trim()));
  return otherIsNumeric ? (a ? 1 : 0) : a;
}

// MySQL 数值强转（#26 / #39）：数字原样返回，布尔按 1/0，字符串按 MySQL 规则
// 转换（空串和非数字字符串都算 0）。数字与字符串混合比较时必须走这里，
// 否则 '10' >= '5' 会退化成字典序比较而得到错误结果。
function mysqlNumeric(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return 0;
    const n = Number(t);
    return Number.isFinite(n) ? n : 0;
  }
  return NaN;
}

// #77：BIGINT 列比较不能用 String(...) 字典序（"50" > "1000" 为真，但 50 < 1000）。
// 这里提供 bigint/number 混合的精确数值相等与三路比较。
// 仅当两个操作数都是整数可无损转换时才用 BigInt 精确比较；
// 遇到小数（BigInt 无法表示）则回退到 Number 比较。
function numEq(a, b) {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a === b;
  if (typeof a === 'bigint') {
    if (typeof b !== 'number' || !Number.isInteger(b)) return false;
    return a === BigInt(b);
  }
  if (typeof b === 'bigint') {
    if (typeof a !== 'number' || !Number.isInteger(a)) return false;
    return BigInt(a) === b;
  }
  return a === b;
}
function numCmp(a, b) {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'bigint') {
    if (typeof b === 'number' && !Number.isInteger(b)) {
      const x = Number(a); return x < b ? -1 : x > b ? 1 : 0;
    }
    const bb = BigInt(b);
    return a < bb ? -1 : a > bb ? 1 : 0;
  }
  if (typeof b === 'bigint') {
    if (typeof a === 'number' && !Number.isInteger(a)) {
      const y = Number(b); return a < y ? -1 : a > y ? 1 : 0;
    }
    const aa = BigInt(a);
    return aa < b ? -1 : aa > b ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// C/03：把数值 epoch（秒/毫秒自适应）或日期时间串归一化成 epoch 秒；不可解析返回 null。
function epochSec(v) {
  if (typeof v === 'bigint') v = Number(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    return Math.abs(v) >= 1e12 ? Math.floor(v / 1000) : v;
  }
  if (typeof v === 'string' && /^\s*\d{4}-\d{2}-\d{2}/.test(v)) {
    const ms = parseUtcWallClock(v);
    return ms === null || !Number.isFinite(ms) ? null : Math.floor(ms / 1000);
  }
  return null;
}

// C/03：一侧是 epoch 数值、另一侧是日期时间串的混合比较，按 epoch 对齐；
// 两侧同为数值/同为非数值，或任一侧解析不出日期，返回 undefined 交回原路径。
function epochCompare(a, b, op) {
  const aNum = typeof a === 'number' || typeof a === 'bigint';
  const bNum = typeof b === 'number' || typeof b === 'bigint';
  if (aNum === bNum) return undefined;
  const ea = epochSec(a), eb = epochSec(b);
  if (ea === null || eb === null) return undefined;
  const nc = numCmp(ea, eb);
  switch (op) {
    case '=': return numEq(ea, eb);
    case '!=': case '<>': return !numEq(ea, eb);
    case '<': return nc < 0;
    case '<=': return nc <= 0;
    case '>': return nc > 0;
    case '>=': return nc >= 0;
    default: return nc === 0;
  }
}

/** 严格数值解析：只有真正能解析成有限数值时才返回 number，否则 null。
 *  用来判断字符串边界是否“看起来像数字”（'9' / '0.01' / ' 100 ' 是，'abc' 不是）。
 *  与 mysqlNumeric 的区别：非数字字符串返回 null 而不是 0 —— 判断“要不要按数值比较”
 *  时不能用 0 冒充，否则 'abc' 会被当成 0。 */
function strictNumeric(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// MySQL 默认 collation（utf8mb4_general_ci）下字符串比较不区分大小写，
// 与 LIKE 保持一致。cs=true 表示显式 BINARY/COLLATE 强制大小写敏感。
function ciEq(a, b, cs) {
  // Issue #108：二进制值先降级为 latin1 文本再比较（MySQL 允许 binary 与文本互比）
  if (isBinaryValue(a)) a = a.toString();
  if (isBinaryValue(b)) b = b.toString();
  if (cs) return a === b;
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  return String(a) === String(b);
}
function ciCompare(a, b, cs) {
  if (isBinaryValue(a)) a = a.toString();
  if (isBinaryValue(b)) b = b.toString();
  if (cs) return a === b ? 0 : (a < b ? -1 : 1);
  const as = String(a).toLowerCase(), bs = String(b).toLowerCase();
  return as === bs ? 0 : (as < bs ? -1 : 1);
}

// audit12 C/09：列声明的排序规则是否大小写敏感。
// 仅显式 *_bin / *_binary / binary 按字节敏感；默认（无 collation 或 *_ci）保持 CI 折叠，
// 不改默认行为。比较/唯一/DISTINCT 三处共用这一口径。
function collationIsCaseSensitive(def) {
  const c = def && def.collation;
  if (!c) return false;
  const name = String(c).toLowerCase();
  return /(?:_bin|_binary)$/.test(name) || name === 'binary';
}

// 从比较表达式操作数取列定义（经 ctx.schemaMap，列名小写归一）。
function _colDefFromOperand(operand, ctx) {
  if (!operand || operand.type !== 'column') return null;
  const n = operand.name;
  if (typeof n !== 'string') return null;
  const sm = ctx && ctx.schemaMap;
  if (!sm) return null;
  // 限定名（如 jb.k）优先查带前缀条目：JOIN 两侧同名列不同排序规则时，
  // 裸名互相覆盖会取错一侧的列定义。
  if (n.indexOf('.') !== -1) {
    const prefixed = sm[n.toLowerCase()];
    if (prefixed) return prefixed;
  }
  const bare = n.indexOf('.') !== -1 ? n.slice(n.lastIndexOf('.') + 1) : n;
  return sm[bare.toLowerCase()] || null;
}

// ── 三值逻辑（SQL 标准：TRUE / FALSE / UNKNOWN）──────────────────────
// NULL 参与布尔运算时结果不是 0/1，而是 UNKNOWN（用 null 表示）。
// 此前 resolveOperand 没有 and/or/xor/not 分支，SELECT TRUE AND TRUE 落到
// default 返回 undefined → 数值化成 0，所有布尔表达式全部失效。
function sqlTruthy(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  // Issue #108：二进制值按文本判定真值
  if (isBinaryValue(v)) return sqlTruthy(v.toString());
  if (typeof v === 'string') {
    // #516：MySQL 的逻辑运算先数值化操作数，非数字开头的字符串数值为 0（假）。
    // 沿用引擎的数值前缀解析：'5abc'→5 真，'abc'→0 假。
    const parsed = parseSqlNumericPrefix(v);
    const n = typeof parsed === 'bigint' ? Number(parsed) : parsed;
    return Number.isFinite(n) ? n !== 0 : false;
  }
  return Boolean(v);
}
// 三值真值表，入参已归一化为 true / false / null，返回 1 / 0 / null
function sqlAnd(a, b) {
  if (a === false || b === false) return 0;
  if (a === null || b === null) return null;
  return 1;
}
function sqlOr(a, b) {
  if (a === true || b === true) return 1;
  if (a === null || b === null) return null;
  return 0;
}
function sqlXor(a, b) {
  if (a === null || b === null) return null;
  return a !== b ? 1 : 0;
}

// #86：递归把表达式 AST 里的 VALUES(col)/EXCLUDED.col 节点替换成目标行 d 的对应列值。
// ON DUPLICATE KEY UPDATE 里 VALUES(col) 引用"本次本应插入的值"（新行 d），
// 求值前必须先替换，否则 evaluateExpr/resolveOperand 不认识 _valuesOf 节点。
function substituteValuesOf(node, d) {
  if (node && typeof node === 'object') {
    if (node._valuesOf !== undefined || node._excludedOf !== undefined) {
      const col = node._valuesOf !== undefined ? node._valuesOf : node._excludedOf;
      return (d && d[col] !== undefined) ? d[col] : null;
    }
    if (Array.isArray(node)) return node.map(n => substituteValuesOf(n, d));
    const out = {};
    for (const k of Object.keys(node)) out[k] = substituteValuesOf(node[k], d);
    return out;
  }
  return node;
}

function evaluateExpr(expr, row, ctx) {
  if (expr === null || expr === undefined) return false;
  switch (expr.type) {
    // #80：AND/OR/XOR 必须遵循 SQL 三值逻辑，UNKNOWN(null) 要传播，
    // 不能把 Boolean(null) 塌缩成 false（否则 TRUE XOR UNKNOWN 被误判为真）。
    // 这里复用 sqlTruthy（返回 true/false/null）与 3VL 真值表，结果统一为 true/false/null。
    case 'and': {
      const a = sqlTruthy(evaluateExpr(expr.left, row, ctx));
      const b = sqlTruthy(evaluateExpr(expr.right, row, ctx));
      if (a === false || b === false) return false;
      if (a === null || b === null) return null;
      return true;
    }
    case 'or': {
      const a = sqlTruthy(evaluateExpr(expr.left, row, ctx));
      const b = sqlTruthy(evaluateExpr(expr.right, row, ctx));
      if (a === true || b === true) return true;
      if (a === null || b === null) return null;
      return false;
    }
    case 'xor': {
      const a = sqlTruthy(evaluateExpr(expr.left, row, ctx));
      const b = sqlTruthy(evaluateExpr(expr.right, row, ctx));
      if (a === null || b === null) return null;
      return a !== b;
    }
    case 'not': {
      // 三值逻辑：NOT UNKNOWN = UNKNOWN（返回 null，在 WHERE/ON/HAVING 中视为不选中）
      // 必须用 resolveOperand 取值：evaluateExpr 只认布尔类节点，
      // 对 value/column/arith 会落到 default 返回 false，导致 NOT 恒为真。
      const v = resolveOperand(expr.expr, row, ctx);
      return v === null || v === undefined ? null : !v;
    }
    case 'compare': {
      // 行值构造器：任一侧是元组时按字典序比较（(a,b) > (1,1) / ROW(a,b) …）。
      if (expr.left && expr.left.type === 'tuple' || expr.right && expr.right.type === 'tuple') {
        const L = resolveTupleItems(expr.left, row, ctx);
        const R = resolveTupleItems(expr.right, row, ctx);
        return tupleOpResult(tupleLexCmp(L, R), expr.op);
      }
      const l = resolveOperand(expr.left, row, ctx);
      const r = resolveOperand(expr.right, row, ctx);
      // BINARY 限定符：任一侧是 BINARY 操作数即强制大小写敏感；
      // audit12 C/09：显式 COLLATE *_bin 列同样按字节敏感（默认 CI 不变）。
      const colCs = collationIsCaseSensitive(_colDefFromOperand(expr.left, ctx))
        || collationIsCaseSensitive(_colDefFromOperand(expr.right, ctx));
      const cs = !!(expr.cs || (expr.left && expr.left.type === 'binary') || (expr.right && expr.right.type === 'binary')) || colCs;
      // MySQL NULL 安全相等：NULL <=> NULL 为真；NULL <=> 值 为假
      if (expr.op === '<=>') {
        const ln = l === null || l === undefined;
        const rn = r === null || r === undefined;
        if (ln || rn) return ln && rn;
        return ciEq(l, r, cs);
      }
      // SQL 标准：与 NULL 的比较结果是 UNKNOWN，这里用 null 表示。
      // 不能返回 false —— 否则 NOT (a > 1) 会把 a 为 NULL 的行错误纳入结果。
      if (l === null || l === undefined || r === null || r === undefined) return null;
      // 布尔与数值互通（MySQL: 1 = TRUE、0 = FALSE）
      const nl = normalizeCmpValue(l, r);
      const nr = normalizeCmpValue(r, l);
      // MySQL 类型强转：数字与字符串比较时，字符串按数字上下文转换。
      // 覆盖 0 = '' → 0 = 0 → 1、'a' = 0 → 0 = 0 → 1、'5' = 5 → 5 = 5 → 1（#26）。
      // 此前只对「数字 vs 纯数字字符串」生效，'' / 'a' 这类非纯数字字符串
      // 会退化成字符串比较而错判为不等。
      const isNum = (v) => typeof v === 'number' || typeof v === 'bigint';
      // MySQL 类型强转（#26）：数字 vs 字符串统一走全局 mysqlNum
      // （按数值前缀解析，非数字/空串视为 0，对齐 MySQL 宽松转换）。
      // 覆盖 '5' = 5、0 = ''、'a' = 0、'09' = 9 等，避免退化成字典序比较。
      // #77：大整数与纯整数字符串按 BigInt 精确比较，防止丢精度。
      const isStr = (v) => typeof v === 'string';
      // C/03：epoch 数值列与日期时间串混合比较，先按 epoch 对齐，不走数值前缀强转。
      const tsCmp = epochCompare(nl, nr, expr.op);
      if (tsCmp !== undefined) return tsCmp;
      const numVsStr = (isNum(nl) && isStr(nr)) || (isStr(nl) && isNum(nr));
      if (numVsStr) {
        const toNum = (v) => {
          if (typeof v === 'bigint') return v;
          if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) { try { return BigInt(v.trim()); } catch (_) {} }
          return mysqlNum(v);
        };
        const an = toNum(nl), bn = toNum(nr);
        if (expr.op === '=') return numEq(an, bn);
        if (expr.op === '!=' || expr.op === '<>') return !numEq(an, bn);
        const nc = numCmp(an, bn);
        switch (expr.op) {
          case '<': return nc < 0;
          case '<=': return nc <= 0;
          case '>': return nc > 0;
          case '>=': return nc >= 0;
          default: return nc === 0;
        }
      }
      // #77：BIGINT 列 vs 数值（bigint 或 number）必须走数值比较，不能退化成字典序
      if (isNum(nl) && isNum(nr)) {
        if (expr.op === '=') return numEq(nl, nr);
        if (expr.op === '!=' || expr.op === '<>') return !numEq(nl, nr);
        const nc = numCmp(nl, nr);
        switch (expr.op) {
          case '<': return nc < 0;
          case '<=': return nc <= 0;
          case '>': return nc > 0;
          case '>=': return nc >= 0;
          default: return nc === 0;
        }
      }
      if (expr.op === '=') return ciEq(nl, nr, cs);
      const c = ciCompare(nl, nr, cs);
      switch (expr.op) {
        case '!=': case '<>': return c !== 0;
        case '<': return c < 0;
        case '<=': return c <= 0;
        case '>': return c > 0;
        case '>=': return c >= 0;
        default: return c === 0;
      }
    }
    case 'isDistinct': {
      // IS [NOT] DISTINCT FROM：空值安全比较。两侧都为 NULL → 相等；
      // 仅一侧为 NULL → 不等；否则走普通等值比较。
      const l = resolveOperand(expr.left, row, ctx);
      const r = resolveOperand(expr.right, row, ctx);
      const ln = l === null || l === undefined;
      const rn = r === null || r === undefined;
      let equal;
      if (ln || rn) {
        equal = ln && rn;
      } else {
        const colCs = collationIsCaseSensitive(_colDefFromOperand(expr.left, ctx))
          || collationIsCaseSensitive(_colDefFromOperand(expr.right, ctx));
        const cs = !!(expr.cs || (expr.left && expr.left.type === 'binary') || (expr.right && expr.right.type === 'binary')) || colCs;
        equal = ciEq(l, r, cs);
      }
      return expr.not ? equal : !equal;
    }
    case 'isNull': {
      // 行值（元组）IS NULL：所有分量均为 NULL 时整行才为 NULL；
      // 数组本身不是 null，不能直接判 v===null。
      if (expr.operand && expr.operand.type === 'tuple') {
        const items = resolveTupleItems(expr.operand, row, ctx);
        const isNull = items.every(x => x === null || x === undefined);
        return expr.not ? !isNull : isNull;
      }
      const v = resolveOperand(expr.operand, row, ctx);
      const isNull = v === null || v === undefined;
      return expr.not ? !isNull : isNull;
    }
    case 'in': {
      const v = resolveOperand(expr.operand, row, ctx);
      if (v === null || v === undefined) return null;  // NULL IN (...) → NULL（三值逻辑）
      if (expr.subquery && expr.subquery._values !== undefined) expr.list = expr.subquery._values;
      if (!expr.list) return expr.not ? true : false;
      // audit13 D/04：列声明 COLLATE *_bin 同样按字节敏感，不能只看 BINARY 节点。
      const colCsIn = collationIsCaseSensitive(_colDefFromOperand(expr.operand, ctx));
      const cs = !!(expr.cs || (expr.operand && expr.operand.type === 'binary') ||
        (expr.list && expr.list.some(x => x && x.type === 'binary'))) || colCsIn;

      // 先找匹配：只要有一个非 NULL 元素等于 v，整个 IN 就是 TRUE ——
      // 列表里别的位置有没有 NULL 都不影响。
      //
      // 此前是先判「列表里有 NULL 就返回 NULL」，于是 `v IN (10, NULL)`
      // 连 v=10 的行都匹配不上（实测返回 0 行，应为 2 行）。
      // 三值逻辑里 NULL 只在**没匹配上**的时候才让结果变 UNKNOWN。
      const operandTuple = !!(expr.operand && expr.operand.type === 'tuple');
      const matched = expr.list.some(x => {
        // 行值构造器 IN：左侧是元组时按字典序相等比较；元素也可能是 (x,y) 元组。
        if (operandTuple) {
          const L = resolveTupleItems(expr.operand, row, ctx);
          const R = x && typeof x === 'object' && x.type === 'tuple'
            ? resolveTupleItems(x, row, ctx)
            : Array.isArray(x) ? x
            : [x && typeof x === 'object' ? resolveOperand(x, row, ctx) : x];
          return tupleLexCmp(L, R) === 0;
        }
        // list 元素可能是表达式节点（如 IN (BINARY 'ABC')），需先求值；
        // 原始字面量（'ABC' / 10）直接比较，不能走 resolveOperand（会把字符串当列名）。
        const xv = (x && typeof x === 'object') ? resolveOperand(x, row, ctx) : x;
        return xv !== null && xv !== undefined && (xv === v || ciEq(xv, v, cs));
      });
      if (matched) return expr.not ? false : true;

      // 没匹配上：列表里有 NULL → UNKNOWN，否则是确定的 FALSE
      const hasNull = expr.list.some(x => x === null || x === undefined);
      if (hasNull) return null;
      return expr.not ? true : false;
    }
    case 'like': {
      const v = resolveOperand(expr.operand, row, ctx);
      // MySQL 的 LIKE 默认不区分大小写；只有显式 BINARY / ci=false 才敏感。
      // 此前写成 !!expr.ci，把 likeMatch 的 ci 默认值 true 覆盖成了 false。
      // audit13 D/04：列声明 COLLATE *_bin 同样强制字节敏感。
      const colCsLike = collationIsCaseSensitive(_colDefFromOperand(expr.operand, ctx));
      const binaryCmp = isBinaryNode(expr.operand) || isBinaryNode(expr.pattern) || colCsLike;
      const r = likeMatch(v, expr.pattern, expr.ci !== false && !binaryCmp, expr.escape);
      // #94：NULL LIKE → UNKNOWN(null)；NOT (NULL LIKE) 仍为 UNKNOWN(null)。
      if (r === null) return null;
      return expr.not ? !r : r;
    }
    case 'similarTo': {
      const v = resolveOperand(expr.operand, row, ctx);
      const p = (expr.pattern && typeof expr.pattern === 'object')
        ? resolveOperand(expr.pattern, row, ctx) : expr.pattern;
      const r = similarToMatch(v, p);
      if (r === null) return null;
      return expr.not ? !r : r;
    }
    case 'soundsLike': {
      const nodeA = typeof expr.operand === 'string' ? { type: 'value', value: expr.operand } : expr.operand;
      const nodeB = typeof expr.right === 'string' ? { type: 'value', value: expr.right } : expr.right;
      const va = resolveOperand(nodeA, row, ctx);
      const vb = resolveOperand(nodeB, row, ctx);
      if (va === null || va === undefined || vb === null || vb === undefined) return null;
      const sa = applyScalarFunction({ name: 'SOUNDEX', args: [nodeA] }, row, ctx);
      const sb = applyScalarFunction({ name: 'SOUNDEX', args: [nodeB] }, row, ctx);
      const r = sa === sb;
      return expr.not ? !r : r;
    }
    case 'quantified':
      return !!resolveOperand(expr, row, ctx);
    case 'jsonContains':
      return !!resolveOperand(expr, row, ctx);
    case 'regexp': {
      const v = resolveOperand(expr.operand, row, ctx);
      // #230：任一操作数为 NULL → UNKNOWN(null)，NOT NULL 仍为 NULL
      if (v === null || v === undefined) return null;
      if (expr.pattern === null || expr.pattern === undefined) return null;
      const p = (expr.pattern && typeof expr.pattern === 'object')
        ? resolveOperand(expr.pattern, row, ctx)
        : expr.pattern;
      if (p === null || p === undefined) return null;
      // REGEXP / RLIKE 历史上就是大小写不敏感的；`~` 敏感、`~*` 不敏感
      const binaryCmp = isBinaryNode(expr.operand) || isBinaryNode(expr.pattern);
      // #317：非法正则模式串原来直接抛 V8 的裸 SyntaxError（无 errno/SQLSTATE），
      // 跨协议透传时客户端无法按 MySQL 错误码处理。归一为 ER_REGEXP_ERROR(1139)。
      let re;
      try {
        re = new RegExp(String(p), (expr.ci === false || binaryCmp) ? '' : 'i');
      } catch (e) {
        const err = new Error('Illegal argument to a regular expression');
        err.code = 'ER_REGEXP_ERROR';
        err.errno = 1139;
        err.sqlState = '42000';
        throw err;
      }
      const r = re.test(String(v));
      return expr.not ? !r : r;
    }
    case 'jsonKeyExists':
      return !!resolveOperand(expr, row, ctx);
    case 'isTruth': {
      const v = resolveOperand(expr.operand, row, ctx);
      const isTrue = v === true || v === 1 || v === '1' || v === 'true' || v === 'TRUE' || v === 't' || (typeof v === 'number' && v !== 0);
      const isFalse = !isTrue && v !== null && v !== undefined;
      const result = expr.truth ? isTrue : isFalse;
      return expr.not ? !result : result;
    }
    case 'between': {
      // 行值（元组）BETWEEN：按元组字典序判断区间归属，不能退化成字符串拼接比较。
      if (expr.operand && expr.operand.type === 'tuple' ||
          expr.low && expr.low.type === 'tuple' || expr.high && expr.high.type === 'tuple') {
        const V = resolveTupleItems(expr.operand, row, ctx);
        const Lo = resolveTupleItems(expr.low, row, ctx);
        const Hi = resolveTupleItems(expr.high, row, ctx);
        const ge = tupleLexCmp(V, Lo);
        const le = tupleLexCmp(V, Hi);
        if (ge === null || le === null) return null;
        const inRange = ge >= 0 && le <= 0;
        return expr.not ? !inRange : inRange;
      }
      const v = resolveOperand(expr.operand, row, ctx);
      const lo = resolveOperand(expr.low, row, ctx);
      const hi = resolveOperand(expr.high, row, ctx);
      // 三值逻辑：任一操作数为 NULL 时结果是 UNKNOWN（用 null 表示），
      // 与普通比较运算符一致；不能返回 false，否则 NOT BETWEEN 会被误判为真。
      if (v === null || v === undefined || lo === null || lo === undefined || hi === null || hi === undefined) return null;
      // 类型感知比较：数值列遇到字符串边界（字面量 '5' / 参数化查询传入的 '5'）时，
      // 必须按数值比较。旧实现全部退化成字符串比较，'10' >= '5' 为 false ——
      // 10 BETWEEN '5' AND '9' 得 0（应为 1）。
      // 两边都是字符串时保持字符串比较（日期 '2024-01-02' 这类不能丢字典序）。
      let inRange;
      const vn = strictNumeric(v), ln = strictNumeric(lo), hn = strictNumeric(hi);
      const vIsNum = typeof v === 'number' || typeof v === 'boolean';
      const boundIsNum = typeof lo === 'number' || typeof lo === 'boolean' ||
        typeof hi === 'number' || typeof hi === 'boolean';
      // C/03：epoch 数值列 vs 日期时间串边界，先按 epoch 对齐，避免退化成字典序/数值前缀。
      const ev = epochSec(v), el = epochSec(lo), eh = epochSec(hi);
      const epochRange = (typeof v === 'number' || typeof v === 'bigint') &&
        ev !== null && el !== null && eh !== null;
      // 数值比较的判定与 case 'compare' 的 mixedNum 保持一致：
      //  1) 列值本身就是数值（或布尔），且两个边界都能解析为数值；
      //  2) 列值是可解析为数值的字符串，而任一边界本身就是数值（混合比较）。
      // 其余情况（纯字符串列 + 纯字符串边界，如日期 '2024-01-02'）保持字典序。
      const numericRange = ln !== null && hn !== null && (vIsNum || (boundIsNum && vn !== null));
      if (epochRange) {
        inRange = ev >= el && ev <= eh;
      } else if (numericRange) {
        inRange = vn !== null && vn >= ln && vn <= hn;
      } else {
        inRange = String(v) >= String(lo) && String(v) <= String(hi);
      }
      return expr.not ? !inRange : inRange;
    }
    case 'exists': {
      // 执行层会把子查询物化成 expr._rowCount，这里只做布尔判定
      const n = typeof expr._rowCount === 'number' ? expr._rowCount : (expr._rows ? expr._rows.length : 0);
      const has = n > 0;
      return expr.not ? !has : has;
    }
    case 'case': {
      for (const b of expr.branches) {
        if (evaluateExpr(b.cond, row, ctx)) return resolveOperand(b.val, row, ctx);
      }
      return expr.elseVal ? resolveOperand(expr.elseVal, row, ctx) : null;
    }
    case 'binary': {
      // 算术/位运算表达式（如 ON DUPLICATE KEY UPDATE cnt = cnt + 1）
      // 注意：二进制比较运算符（=, <, > 等）走的是 case 'compare'，不会到这里
      // 复用 resolveOperand 的 case 'binary' 逻辑
      const resolve = (v) => v != null && typeof v === 'object' ? resolveOperand(v, row, ctx) : (typeof v === 'string' ? resolveOperand({ type: 'column', name: v }, row, ctx) : v);
      const l = resolve(expr.left);
      const r = resolve(expr.right);
      if (l === null || r === null || l === undefined || r === undefined) return null;
      switch (expr.op) {
        case '+': {
          const bx = bigintExactArith(l, r, '+');
          if (bx !== undefined) return bx;
          const ln = mysqlNum(l), rn = mysqlNum(r);
          return ln + rn;
        }
        case '-': { const bx = bigintExactArith(l, r, '-'); if (bx !== undefined) return bx; return mysqlNum(l) - mysqlNum(r); }
        case '*': { const bx = bigintExactArith(l, r, '*'); if (bx !== undefined) return bx; return mysqlNum(l) * mysqlNum(r); }
        case '/': { const rn = mysqlNum(r); return rn === 0 ? null : mysqlNum(l) / rn; }
        case '%': { const rn = mysqlNum(r); return rn === 0 ? null : mysqlNum(l) % rn; }
        case 'DIV': return mysqlNum(r) === 0 ? null : Math.trunc(mysqlNum(l) / mysqlNum(r));
        // #290：位运算按 64 位无符号整数语义（与 MySQL 和 doc/sql-reference.md 一致）
        case '&': return fromUint64(toUint64(l) & toUint64(r));
        case '|': return fromUint64(toUint64(l) | toUint64(r));
        case '^': return fromUint64(toUint64(l) ^ toUint64(r));
        // Issue #109：移位量截断 + BigInt 精确计算
        case '<<': case '>>': return sqlBitShift(l, r, expr.op);
        default: return null;
      }
    }
    default: {
      // 裸布尔谓词（WHERE 1 / WHERE col / WHERE NULL / WHERE 'abc'，#21）：
      // 解析层把左侧表达式直接作为布尔条件返回，这里按 MySQL 真值规则
      // 归一化为 true / false / UNKNOWN(null)：NULL → null；0/''/false → false；
      // 其余（含非空字符串）→ true。此前一律返回 false 导致谓词被静默算错。
      const v = resolveOperand(expr, row, ctx);
      return sqlTruthy(v);
    }
  }
}

function evaluateCaseVal(caseExpr, row, ctx) {
  if (!caseExpr || caseExpr.type !== 'case') return undefined;
  for (const b of caseExpr.branches) {
    if (evaluateExpr(b.cond, row, ctx)) return resolveOperand(b.val, row, ctx);
  }
  return caseExpr.elseVal ? resolveOperand(caseExpr.elseVal, row, ctx) : null;
}

/**
 * 聚合参数的可读列名（#54）：c.column 通常是 AST 节点（{type:'column',name:'b'}），
 * 直接字符串拼理会得到 "SUM([object Object])"。
 */
function columnLabel(col) {
  if (col === undefined || col === null) return '*';
  if (typeof col === 'string') return col;
  if (typeof col === 'number' || typeof col === 'bigint') return String(col);
  if (typeof col === 'object') {
    if (col.type === 'column' && col.name !== undefined) return String(col.name);
    if (col.type === 'star' || col.type === '*') return '*';
    if (col.type === 'value' || col.type === 'literal') return String(col.value);
    if (col.type === 'tuple' && Array.isArray(col.items)) return col.items.map(columnLabel).join(', ');
    try { return scalarName(col); } catch (e) { return 'expr'; }
  }
  return String(col);
}

function scalarName(node) {
  if (!node) return 'expr';
  switch (node.type) {
    case 'column': {
      const dot = node.name.indexOf('.');
      return dot !== -1 ? node.name.slice(dot + 1) : node.name;
    }
    case 'func': return node.name + '()';
    case 'sysvar': return '@@' + node.name;
    case 'value':
    case 'literal': return String(node.value);
    case 'arith': return scalarName(node.left) + ' ' + node.op + ' ' + scalarName(node.right);
    case 'concat': return scalarName(node.left) + ' || ' + scalarName(node.right);
    case 'case': return 'CASE';
    case 'aggregate': return node.fn + '(' + columnLabel(node.column) + ')';
    default: return 'expr';
  }
}

function scalarColumnName(c) {
  // 未起别名的窗口函数列给一个可读的名字（仅影响新增语法，不动既有命名规则）
  if ((c.over || (c.scalar && c.scalar.over)) && !c.alias) {
    const fn = String(c.aggregate || (c.scalar && c.scalar.name) || 'WINDOW').toUpperCase();
    return fn + '() OVER ()';
  }
  if (c.alias) return c.alias;
  if (c.scalar) return scalarName(c.scalar);
  if (c.aggregate) return c.alias || c.aggregate + '(' + columnLabel(c.column) + ')';
  if (c.literal !== undefined) return String(c.literal);
  if (c.caseExpr) return 'CASE';
  if (c.expr === '*') return '*';
  const dot = (c.expr || '').indexOf('.');
  return dot !== -1 ? c.expr.slice(dot + 1) : c.expr;
}

// 窗口函数列：值由 _computeWindows 预先写回行对象，投影时直接取用
function windowColumnValue(c, r) {
  const key = c._windowKey || c.alias || scalarColumnName(c);
  const v = r ? r[key] : undefined;
  return v === undefined ? null : v;
}

// 表达式树里是否含 aggregate 节点（用于识别 ROUND(AVG(x),1) 这类嵌套聚合）
function containsAggregateNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsAggregateNode);
  // #515：带 OVER 的聚合是窗口函数，其值已由 _computeWindows 写回 __winKey，
  // 不能当普通嵌套聚合处理（否则 _replaceAggregates 会整表聚合）。
  if (node.over || node.__winKey) return false;
  if (node.type === 'aggregate') return true;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (v && typeof v === 'object' && containsAggregateNode(v)) return true;
  }
  return false;
}

// JSON 路径提取出的标量布尔必须保留原生 true/false，不能被投影折叠成 1/0；
// 用轻量包装标记来源，projectScalar 物化时拆包还原。SQL 谓词/字面量布尔不经此包装。
class JsonScalar {
  constructor(value) { this.__jsqlJsonScalar = true; this.value = value; }
  valueOf() { return this.value; }
  toString() { return String(this.value); }
}
function boxJsonScalar(v) {
  return typeof v === 'boolean' ? new JsonScalar(v) : v;
}

// audit17 U8-03 / U4-13：MySQL `->` / JSON_EXTRACT 返回原始 JSON 值。
// 字符串标量重新包成 JSON 文本（带双引号，如 "b"）；对象/数组原样透传；
// 数字 / null 保持原生；布尔仍打 JsonScalar 标记。`->>` 才脱引号返回裸文本。
function jsonRawValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return boxJsonScalar(v);
  return v;
}

// audit14 D-06：普通列投影时，JSON/JSONB 列里的顶层标量布尔同样要打上 JsonScalar 标记，
// 否则 projectScalar 会按普通 SQL 布尔折叠成 1/0（嵌套布尔随对象整体透传不受影响）。
function boxJsonColumnScalar(expr, v, ctx) {
  if (typeof v !== 'boolean' || !ctx) return v;
  const def = _colDefFromOperand({ type: 'column', name: expr }, ctx);
  if (!def) return v;
  const t = String(def.type || '').toLowerCase();
  const rt = String(def.rawType || '').toLowerCase();
  if (def.jsonType || t === 'json' || t === 'jsonb' || rt === 'json' || rt === 'jsonb') {
    return boxJsonScalar(v);
  }
  return v;
}

// 结果集中的 SQL 布尔值按 MySQL 语义呈现为 1/0（如 SELECT 'a' LIKE 'b' → 0）
function projectScalar(v) {
  if (v && v.__jsqlJsonScalar) return v.value;
  if (v === true) return 1;
  if (v === false) return 0;
  return v;
}

function scalarColumnValue(c, r, ctx) {
  if (c.over || (c.scalar && c.scalar.over)) return windowColumnValue(c, r);
  // 聚合列优先：GROUP_CONCAT / STDDEV 等同时带 scalar 与 aggregate
  if (c.aggregate) {
    // audit20 S2-07：GROUPING(col) 在 ROLLUP/CUBE 小计或汇总行返回 1，明细行返回 0。
    // 小计行由 _rollupRows/_rollupRow 打 _rollup 标记；被汇总置空的分组列即层级位。
    if (String(c.aggregate).toUpperCase() === 'GROUPING') {
      const rep = ctx && ctx.groupRep;
      if (rep && rep._rollup) {
        let val = null;
        if (c.column) val = resolveOperand(c.column, rep, ctx);
        return val === null || val === undefined ? 1 : 0;
      }
      return 0;
    }
    return ctx._aggValue(ctx.group, c.aggregate || 'COUNT', c.column,
      c.distinct, c.separator !== undefined ? c.separator : (c.scalar && c.scalar.separator),
      c.orderBy || (c.scalar && c.scalar.orderBy),
      c.filter !== undefined ? c.filter : (c.scalar && c.scalar.filter));
  }
  if (c.scalar) {
    const s = c.scalar;
    if (s && s.type === 'func' && ctx && ctx.ctxAggregates && Object.prototype.hasOwnProperty.call(ctx.ctxAggregates, String(s.name).toUpperCase())) {
      const fn = String(s.name).toUpperCase();
      const col = s.args && s.args[0];
      return ctx._aggValue(ctx.group, fn, col, c.aggregate ? c.distinct : (c.scalar && c.scalar.distinct), undefined, undefined, c.scalar && c.scalar.filter);
    }
    // 嵌套聚合：ROUND(AVG(x),1)、UPPER(MIN(s)) 等 —— 顶层不是聚合函数，
    // 但参数里可能夹着 aggregate 节点。resolveOperand 不认识这种节点会返回 null，
    // 所以先把整棵 scalar 树里的聚合按当前分组求值替换成字面值（每行都要替换，故用深拷贝）。
    if (ctx && ctx._aggValue && s && containsAggregateNode(s)) {
      const copy = JSON.parse(JSON.stringify(s));
      ctx._replaceAggregates(copy, ctx.group || [r]);
      return projectScalar(resolveOperand(copy, r, ctx));
    }
    return projectScalar(resolveOperand(c.scalar, r, ctx));
  }
  
  if (c.literal !== undefined) return c.literal;
  if (c.caseExpr) {
    // CASE WHEN 内嵌聚合（#52）：先把聚合按当前分组替换成字面值，
    // 否则 resolveOperand 不认识 aggregate 节点，条件恒为假 → 恒走 ELSE。
    if (ctx && ctx._replaceAggregates && containsAggregateNode(c.caseExpr)) {
      const copy = JSON.parse(JSON.stringify(c.caseExpr));
      ctx._replaceAggregates(copy, ctx.group || [r]);
      return projectScalar(evaluateCaseVal(copy, r, ctx));
    }
    return projectScalar(evaluateCaseVal(c.caseExpr, r, ctx));
  }
  if (c.expr === '*') return r[Object.keys(r).find(k => !k.startsWith('_'))];
  const plainCol = resolveOperand({ type: 'column', name: c.expr }, r, ctx);
  return projectScalar(boxJsonColumnScalar(c.expr, plainCol, ctx));
}

function sqlTypeName(type) {
  const t = String(type || 'string').toLowerCase();
  if (t === 'string' || t === 'text') return 'varchar(255)';
  if (t === 'integer') return 'int';
  if (t === 'float' || t === 'double') return 'float';
  if (t === 'boolean') return 'tinyint(1)';
  if (t === 'date' || t === 'datetime' || t === 'timestamp') return 'datetime';
  if (t === 'object' || t === 'array') return 'json';
  return t;
}

// 标量宽松相等：用于 UPDATE 变更行数判定（NULL/undefined 互等，数值按值比较，其余按字符串）。
function scalarEqual(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  return String(a) === String(b);
}

// 按列定义拼回贴近 MySQL 8 的显示类型串：保留原始类型名与 VARCHAR 长度、
// DECIMAL(p,s) 精度/标度。此前 DESC / SHOW COLUMNS 直接回显映射后的内部类型
// （integer/string/number），长度与精度全部丢失。
function mysqlDisplayType(def) {
  if (!def || typeof def !== 'object') return sqlTypeName(def);
  // audit15 D-01：ENUM 列回显 enum('x','y')，而非兜底 varchar(255)
  if (Array.isArray(def.enumValues) && def.enumValues.length) {
    return 'enum(' + def.enumValues.map(v => "'" + String(v).replace(/'/g, "''") + "'").join(',') + ')';
  }
  const t = String(def.type || '').toLowerCase();
  const raw = String(def.rawType || '').toLowerCase();
  if (t === 'integer') {
    if (def.intType === 'bigint' || raw === 'bigint' || raw === 'bigserial') return 'bigint';
    if (raw === 'smallint') return 'smallint';
    if (raw === 'tinyint') return 'tinyint';
    if (raw === 'serial') return 'int';
    return 'int';
  }
  if (t === 'string') {
    if (raw === 'text') return 'text';
    if (raw === 'char') return def.length != null ? `char(${def.length})` : 'char(255)';
    if (raw === 'uuid') return 'varchar(36)';
    if (raw === 'bytea') return 'blob';
    return def.length != null ? `varchar(${def.length})` : 'varchar(255)';
  }
  if (t === 'number') {
    if (raw === 'float' || raw === 'real') return 'float';
    if (raw === 'double') return 'double';
    if (raw === 'decimal' || raw === 'numeric') {
      if (def.decimalPrecision != null) {
        return `decimal(${def.decimalPrecision},${def.decimalScale != null ? def.decimalScale : 0})`;
      }
      if (def.length != null) {
        return def.scale != null ? `decimal(${def.length},${def.scale})` : `decimal(${def.length})`;
      }
      return 'decimal';
    }
    return 'decimal';
  }
  if (t === 'boolean') return 'tinyint(1)';
  if (t === 'date') return 'date';
  if (t === 'datetime') return 'datetime';
  if (t === 'timestamp') return 'timestamp';
  if (t === 'object' || t === 'array') return 'json';
  if (t === 'vector') return def.vectorDim != null ? `vector(${def.vectorDim})` : 'vector';
  if (t === 'blob') {
    if (raw === 'varbinary') return def.length != null ? `varbinary(${def.length})` : 'varbinary(255)';
    if (raw === 'binary') return def.length != null ? `binary(${def.length})` : 'binary(1)';
    return 'blob';
  }
  return sqlTypeName(def.type);
}

// 汇总一张表的全部索引：PRIMARY / 列级 UNIQUE / 复合唯一组 / 显式 CREATE INDEX 注册表。
// 供 SHOW INDEX、information_schema.statistics、SHOW CREATE TABLE 三处共用同一份口径。
// U3-02：无主键表在解析期被补了一个内部自增主键 `id`（供行定位/UPDATE/DELETE 使用），
// 带 __implicit 标记。它不是用户 DDL 声明的列，不得出现在 SELECT *、SHOW COLUMNS /
// DESCRIBE / SHOW CREATE TABLE 与 information_schema 里（MySQL 不会给无主键表注主键）。
function isImplicitHiddenCol(col, def) {
  return !!(def && def.__implicit === true);
}

function collectTableIndexes(engine, table, schema) {
  const out = [];
  const byCols = new Map();
  const add = (entry) => {
    if (!entry.columns || !entry.columns.length) return;
    const colsKey = entry.columns.join(',');
    const existing = byCols.get(colsKey);
    if (existing) {
      // A23-S1-11：主键条目同样进 byCols 去重；后续 _uniqueIndexes 里与主键同列同名的
      // 镜像组（建表器推送的 {name:'PRIMARY', columns:[a,b]}）不再重复成行；
      // 同列但具名的唯一索引（如 UNIQUE KEY uab(a,b)）仍是独立约束，保留。
      if (existing.primary && (!entry.name || String(entry.name).toUpperCase() === 'PRIMARY')) return;
      const sameName = existing.name === entry.name;
      const existingAuto = existing.name === existing.columns[0];
      const newAuto = entry.name === entry.columns[0];
      // 同名列清单 + 同名登记视为同一约束；或在「自动单列唯一条目 ↔ 命名唯一索引」间去重。
      // 非唯一显式索引、外键索引不参与合并，避免把 PK 列上的独立索引吞掉。
      if (sameName || (existing.unique && entry.unique && (existingAuto || newAuto))) {
        if (existingAuto && !newAuto) existing.name = entry.name;
        return;
      }
      out.push(entry);
      return;
    }
    byCols.set(colsKey, entry);
    out.push(entry);
  };
  const pkCols = Object.keys(schema).filter(k => !k.startsWith('__') && schema[k].primaryKey && !isImplicitHiddenCol(k, schema[k]));
  if (pkCols.length) add({ name: 'PRIMARY', primary: true, unique: true, columns: pkCols });
  for (const col of Object.keys(schema)) {
    const def = schema[col];
    if (col.startsWith('__')) continue;
    if (def.unique && !def.primaryKey) add({ name: col, unique: true, columns: [col] });
  }
  for (const g of (schema.__uniqueGroups__ || [])) add({ name: g[0], unique: true, columns: g.slice() });
  // 表对象上注册的唯一组：建表后 __uniqueGroups__ 已从 schema 删除，
  // 回退读 Table._uniqueIndexes，否则复合 UNIQUE 组不在 SHOW INDEX / statistics 披露。
  let tbl = null;
  if (engine && engine._tables) {
    const tblKey = Object.keys(engine._tables).find(k => k.toLowerCase() === String(table).toLowerCase());
    tbl = tblKey ? engine._tables[tblKey] : null;
  }
  if (tbl && Array.isArray(tbl._uniqueIndexes)) {
    for (const u of tbl._uniqueIndexes) {
      if (u && Array.isArray(u.columns) && u.columns.length) {
        add({ name: u.name || u.columns[0], unique: true, columns: u.columns.slice() });
      }
    }
  }
  const reg = engine && engine._indexRegistry;
  if (reg && typeof reg.forEach === 'function') {
    reg.forEach((info, idxName) => {
      if (info && String(info.table).toLowerCase() === String(table).toLowerCase()) {
        add({ name: info.name || idxName, unique: !!info.unique, columns: (info.columns || []).slice(), prefixes: info.prefixes || {} });
      }
    });
  }
  // 外键列的自动索引（非唯一）：披露到 statistics，供自省识别外键索引。
  if (tbl && Array.isArray(tbl._foreignKeys)) {
    for (const fk of tbl._foreignKeys) {
      if (fk && fk.field) add({ name: 'FK_' + fk.field, unique: false, columns: [fk.field] });
    }
  }
  return out;
}

function buildCreateTableSql(name, schema, indexes, foreignKeys) {
  const parts = Object.entries(schema)
    .filter(([col, def]) => !col.startsWith('__') && !isImplicitHiddenCol(col, def))
    .map(([col, def]) => {
      const seg = ['`' + col + '`', mysqlDisplayType(def)];
      if (def.required || def.autoIncrement || def.primaryKey) seg.push('NOT NULL');
      if (def.autoIncrement) seg.push('AUTO_INCREMENT');
      if (def.default !== undefined) {
        // audit21 S1-15：null 默认值回声必须是大写裸 token NULL，不得拼成小写 null。
        let defTok;
        if (def.default === null) defTok = 'NULL';
        else if (typeof def.default === 'string' && !def.defaultExpr) defTok = "'" + def.default + "'";
        else defTok = def.default;
        seg.push('DEFAULT ' + defTok);
      }
      return seg.join(' ');
    });
  const pks = Object.keys(schema).filter(k => !k.startsWith('__') && schema[k].primaryKey && !isImplicitHiddenCol(k, schema[k]));
  if (pks.length > 0) parts.push('PRIMARY KEY (' + pks.map(k => '`' + k + '`').join(', ') + ')');
  for (const idx of (indexes || [])) {
    if (idx.primary) continue; // 主键已由上面的 PRIMARY KEY 子句渲染
    const cols = idx.columns.map(c => '`' + c + '`').join(', ');
    parts.push((idx.unique ? 'UNIQUE KEY ' : 'KEY ') + '`' + idx.name + '` (' + cols + ')');
  }
  // audit16 A-11：CHECK 约束必须随 DDL 回显（列级 checkSql / 表级 checks，含命名约束），
  // 此前两段 CHECK 都从 SHOW CREATE TABLE 丢失，重建表即丢约束。
  for (const [col, def] of Object.entries(schema).filter(([c]) => !c.startsWith('__'))) {
    if (!def) continue;
    if (def.checkSql) parts.push('CHECK (' + def.checkSql + ')');
    for (const chk of (def.checks || [])) {
      parts.push((chk.name ? 'CONSTRAINT `' + chk.name + '` ' : '') + 'CHECK (' + chk.sql + ')');
    }
  }
  // audit21 S1-04：FOREIGN KEY 约束随 DDL 回显；此前只留自动索引，重建表会丢外键。
  for (const fk of (foreignKeys || [])) {
    if (!fk) continue;
    const namePart = fk.name ? 'CONSTRAINT `' + fk.name + '` ' : '';
    let clause = `${namePart}FOREIGN KEY (\`${fk.field}\`) REFERENCES \`${fk.table}\` (\`${fk.refField}\`)`;
    if (fk.onDelete && fk.onDelete !== 'restrict') clause += ` ON DELETE ${String(fk.onDelete).toUpperCase()}`;
    if (fk.onUpdate && fk.onUpdate !== 'restrict') clause += ` ON UPDATE ${String(fk.onUpdate).toUpperCase()}`;
    parts.push(clause);
  }
  return 'CREATE TABLE `' + name + '` (\n  ' + parts.join(',\n  ') + '\n) ENGINE=JSQL DEFAULT CHARSET=utf8mb4';
}

function normalizeRow(row, schema) {  if (row && typeof row === 'object' && row.fields && typeof row.fields === 'object') {
    const flat = { ...row.fields };
    if (schema) {
      const pkCols = Object.keys(schema).filter(k => schema[k].primaryKey);
      for (const c of pkCols) {
        if ((flat[c] === undefined || flat[c] === null) && row.id !== undefined) flat[c] = row.id;
      }
    } else if (row.id !== undefined && flat.id === undefined) {
      flat.id = row.id;
    }
    flat._rid = row.id;
    return flat;
  }
  return row;
}

class SQLExecutor {
  constructor(engine, ctx) {
    this.engine = engine;
    this.ctx = ctx || null;
  }

  _txActive() {
    const e = this.engine;
    if (e._txId !== undefined) return true;
    if (typeof e.hasActiveTx === 'function') return e.hasActiveTx();
    return false;
  }

  // audit16 D-02/D-07：READ ONLY 守卫统一走引擎侧 _assertWritableTx（与写行方法、
  // 引擎 truncate/renameTable 同一套判断）；其他引擎未提供时不阻断，交由其自身守卫。
  _assertWritableTx() {
    if (typeof this.engine._assertWritableTx === 'function') this.engine._assertWritableTx();
  }

  // A22-S15-09：判断目标库是否存在。优先引擎自有方法；内嵌 Database 只持有当前库与
  // 已附加库（getAttached）；都不暴露时按单库引擎处理，不把未知库名当空转放行。
  _dbExists(name) {
    const e = this.engine;
    if (typeof e.hasDatabase === 'function') return !!e.hasDatabase(name);
    if (typeof e.getAttached === 'function') {
      const attached = e.getAttached();
      return Array.isArray(attached) && attached.includes(name);
    }
    if (typeof e.listDatabases === 'function') {
      const list = e.listDatabases();
      return Array.isArray(list) && list.includes(name);
    }
    return false;
  }

  _currentUserIdentity() {
    const session = this.ctx && this.ctx.session;
    const user = session && session.user ? String(session.user) : 'root';
    const host = session && session.host ? String(session.host) : '%';
    return { user, host, identity: `${user}@${host}` };
  }

  // 引擎侧可见账号清单；引擎不暴露账号体系时返回 null（只能识别当前会话用户）。
  _engineUserList() {
    const e = this.engine;
    if (typeof e.getUsers === 'function') {
      const users = e.getUsers();
      return Array.isArray(users) ? users.map(u => (typeof u === 'string' ? u : (u.user || u.name || ''))) : [];
    }
    if (e.auth && typeof e.auth === 'object') return Object.keys(e.auth);
    if (e._users && typeof e._users === 'object') return Object.keys(e._users);
    return null;
  }

  async _commitActive() {
    const e = this.engine;
    if (e._txId !== undefined && e.commitTx) { await e.commitTx(e._txId); e._txId = undefined; }
    else if (e.commit) await e.commit();
  }

  async _beginImplicitTx() {
    if (this._txActive()) return;
    // 走 begin() 路径：与引擎直接 commit()/rollback() 及 SQL COMMIT/ROLLBACK 两套状态都对齐。
    if (this.engine.begin) await this.engine.begin();
    else if (this.engine.beginTx) this.engine._txId = await this.engine.beginTx();
  }

  async execute(statement) {
    // audit15 C-01：SET autocommit=0 后写语句进入隐式事务，需显式 COMMIT 落盘；
    // autocommit 默认开启，既有事务路径不受影响。
    const WRITE_TYPES = new Set(['insert', 'update', 'delete', 'createTable', 'dropTable', 'truncate', 'alterTable', 'createIndex', 'dropIndex', 'createDatabase', 'dropDatabase', 'renameTable']);
    if (WRITE_TYPES.has(statement.type) && this.engine._autocommit === 0 && !this._txActive()) {
      await this._beginImplicitTx();
    }
    switch (statement.type) {
      case 'createTable': {
        // audit21 S1-03：表与视图共用命名空间；同名视图已存在时不得再建表遮蔽它。
        const existingView = this.engine._views && this.engine._views[String(statement.name).toLowerCase()];
        if (existingView) {
          if (statement.ifNotExists) {
            return { ok: true, type: 'createTable', table: statement.name, affectedRows: 0, skipped: true,
              warnings: [{ code: 1050, errno: 1050, message: `Table '${statement.name}' already exists` }] };
          }
          throw createError('ER_TABLE_EXISTS_ERROR', statement.name);
        }
        // CTAS：CREATE TABLE t AS SELECT ... —— 先跑 SELECT，按结果推导列类型并复制行
        if (statement.select) {
          if (statement.ifNotExists && this.engine.hasTable && await this.engine.hasTable(statement.name)) {
            return { ok: true, type: 'createTable', table: statement.name, affectedRows: 0, skipped: true,
              warnings: [{ code: 1050, errno: 1050, message: `Table '${statement.name}' already exists` }] };
          }
          const res = await this.executeSelect(statement.select);
          const cols = res.columns || [];
          const objRows = (res.rows || []).map(arr => {
            const row = {};
            cols.forEach((c, i) => { row[c] = Array.isArray(arr) ? arr[i] : arr[c]; });
            return row;
          });
          let schema = typeof this.engine._inferWalSchema === 'function'
            ? this.engine._inferWalSchema(objRows)
            : this._inferSchemaFromRows(objRows);
          schema = await this._schemaOverlayFromSource(statement.select, schema);
          // 空结果集（WHERE 1=0 等）无法从行推断列类型：按 SELECT 输出列清单
          // 建出带列的表（通用 string 类型），避免落成 0 列退化表。
          if (Object.keys(schema).length === 0) {
            for (const c of cols) schema[c] = { type: 'string' };
          }
          await this.engine.createTable(statement.name, schema);
          if (objRows.length) await this.engine.insert(statement.name, objRows);
          if (typeof this.engine.flush === 'function') await this.engine.flush();
          return { ok: true, type: 'createTable', table: statement.name, affectedRows: objRows.length };
        }
        if (statement.ifNotExists && this.engine.hasTable && await this.engine.hasTable(statement.name)) {
          return { ok: true, type: 'createTable', table: statement.name, affectedRows: 0, skipped: true,
            warnings: [{ code: 1050, errno: 1050, message: `Table '${statement.name}' already exists` }] };
        }
        this._validateForeignKeys(statement.name, statement.schema);
        const r = await this.engine.createTable(statement.name, statement.schema);
        // 表级命名 KEY/INDEX/UNIQUE KEY：建表后登记进 _indexRegistry，
        // 供 SHOW INDEX 显示原始索引名、DROP INDEX 按名反查。
        if (Array.isArray(statement.indexes) && statement.indexes.length > 0 && this.engine) {
            if (!this.engine._indexRegistry) this.engine._indexRegistry = new Map();
            for (const entry of statement.indexes) {
                if (!entry || !entry.name || !Array.isArray(entry.columns) || entry.columns.length === 0) continue;
                this.engine._indexRegistry.set(String(entry.name).toLowerCase(), {
                    name: entry.name,
                    table: statement.name,
                    columns: entry.columns.slice(),
                    unique: !!entry.unique,
                    ...(entry.addedColumnUnique ? { addedColumnUnique: true } : {})
                });
            }
            this._persistMetadata();
        }
        return { ok: true, type: 'createTable', table: statement.name, affectedRows: 0, result: r };
      }
      case 'dropTable': {
        const targets = Array.isArray(statement.tables) && statement.tables.length
          ? statement.tables : [statement.table];
        const dropped = [];
        for (const target of targets) {
          if (statement.ifExists && !(await this.engine.hasTable(target))) {
            continue;
          }
          await this.engine.dropTable(target);
          dropped.push(target);
        }
        return { ok: true, type: 'dropTable', table: statement.table, dropped, affectedRows: 0 };
      }
      case 'truncate': {
        this._assertWritableTx();
        if (!(await this.engine.hasTable(statement.name))) {
          throw createError('ER_NO_SUCH_TABLE', statement.name);
        }
        await this.engine.truncate(statement.name);
        return { ok: true, type: 'truncate', table: statement.name, affectedRows: 0 };
      }
      case 'renameTable': {
        this._assertWritableTx();
        if (typeof this.engine.renameTable !== 'function') {
          throw new Error('RENAME TABLE is not supported by this engine (no renameTable method)');
        }
        for (const r of statement.renames || []) {
          await this.engine.renameTable(r.from, r.to);
        }
        this._persistMetadata();
        return { ok: true, type: 'renameTable', affectedRows: 0 };
      }
      case 'alterTable': {
        this._assertWritableTx();
        // let 而非 const：RENAME 会把表挪到新名字下，需要重新取
        let table = this.engine._tables ? this.engine._tables[statement.name] : null;
        if (!table) throw createError('ER_NO_SUCH_TABLE', statement.name);
        // A23-S1-02：多子句 ALTER TABLE 必须语句级原子——任一子句失败，回滚前面已生效的
        // 列/约束/行变更，不留部分写入。
        const alterSnapshot = this._alterTableSnapshot(table);
        let alterError = null;
        try {
        for (const op of statement.ops) {
          switch (op.op) {
            case 'addColumn': {
              const dv = op.def && op.def.default;
              // #252：NOT NULL 且无 DEFAULT 时，存量行必须填该类型的隐式默认值，
              // 绝不能写 NULL —— 否则表刚建成就违反自身的 NOT NULL 约束
              // （新行插入会报 1048，旧行却是 NULL，两种状态并存）。
              // MySQL 8.0 的 ALTER TABLE ... ADD COLUMN x INT NOT NULL 就是填 0。
              const required = !!(op.def && op.def.required);
              const implicit = implicitDefaultForType(op.def && op.def.type);
              // audit11 B/05：带 UNIQUE 的加列在登记/回填之前，先按回填投影值查重，
              // 重复默认值不能与唯一约束静默共存；抛错时列定义尚未落表。
              if (op.def && op.def.unique && typeof table._assertProjectionUnique === 'function') {
                const projected = table._rows.map(row => {
                  if (op.column in row) return row[op.column];
                  if (dv !== undefined) return typeof dv === 'function' ? dv() : dv;
                  if (required) return implicit;
                  return null;
                });
                table._assertProjectionUnique(op.def, projected, op.column);
              }
              // #197：走表层 addColumn，统一注册默认值/约束并回填存量行
              if (typeof table.addColumn === 'function') {
                table.addColumn(op.column, op.def, op.position);
              } else {
                table._schema[op.column] = op.def;
              }
              for (const row of table._rows) {
                if (!(op.column in row)) {
                    if (dv !== undefined) {
                        row[op.column] = typeof dv === 'function' ? dv() : dv;
                    } else if (required) {
                        row[op.column] = implicit;
                    } else {
                        row[op.column] = null;
                    }
                }
              }
              break;
            }
            case 'dropColumn': {
              // audit11 B/03：走表层 dropColumn，统一清理默认值/二级索引/CHECK/外键/
              // 日期字段等登记；绕过它会残留幽灵索引、幽灵默认值并给新行灌幽灵字段。
              if (typeof table.dropColumn === 'function') {
                table.dropColumn(op.column);
              } else {
                delete table._schema[op.column];
                for (const row of table._rows) delete row[op.column];
                // 与 Table.dropColumn 口径一致：清退引用被删列的唯一组登记。
                table._uniqueIndexes = (table._uniqueIndexes || []).filter(u => !(u.columns || []).includes(op.column));
              }
              break;
            }
            case 'changeColumn':
            case 'modifyColumn': {
              const def = { ...op.def };
              const prev = table._schema[op.column];
              if (prev && op.column === op.newColumn) {
                if (prev.autoIncrement && !def.autoIncrement) def.autoIncrement = true;
                if (prev.primaryKey && !def.primaryKey) { def.primaryKey = true; def.unique = true; }
              }
              // audit11 B/01、B/02：先按新定义转换/校验存量行，通过后再替换 schema；
              // 收紧 NOT NULL 遇存量 NULL、类型无法归一都在此拒绝，不留半变更状态。
              if (typeof table._migrateExistingRowsForColumn === 'function') {
                table._migrateExistingRowsForColumn(op.column, def);
              }
              table._schema[op.column] = def;
              // #359：MODIFY COLUMN 直接改 _schema，绕过了 Table 的默认值登记。
              // 去掉 DEFAULT 时 _defaults 仍留着旧值，后续 INSERT 继续写入已删除的默认值。
              if (def && def.default !== undefined) table._defaults[op.column] = def.default;
              else delete table._defaults[op.column];
              // #359：MODIFY/CHANGE COLUMN 用新定义整体替换旧定义，旧 CHECK 登记必须
              // 先清掉再按新定义重建；否则已撤销的约束继续拦截新写入（如去掉
              // CHECK age >= 0 后插入 -5 仍被拒）。
              table._checkConstraints = (table._checkConstraints || []).filter(c => c.field !== op.column);
              const checkTarget = op.newColumn !== op.column ? op.newColumn : op.column;
              if (typeof table._registerChecks === 'function') table._registerChecks(checkTarget, def);
              if (op.newColumn !== op.column) {
                // A23-S1-01：改名目标列已存在时必须报 1060，不能静默覆盖原列定义与原行数据
                // （与 Table.renameColumn 守卫口径一致）。
                if (table._schema[op.newColumn]) {
                  throw createError('ER_DUP_FIELDNAME', op.newColumn);
                }
                table._schema[op.newColumn] = def;
                delete table._schema[op.column];
                if (table._defaults[op.column] !== undefined) {
                  table._defaults[op.newColumn] = table._defaults[op.column];
                  delete table._defaults[op.column];
                }
                for (const row of table._rows) {
                  if (op.column in row) { row[op.newColumn] = row[op.column]; delete row[op.column]; }
                }
                // #357：CHANGE COLUMN 改名同样要改写 CHECK 表达式
                if (typeof table._rewriteColumnRefs === 'function') table._rewriteColumnRefs(op.column, op.newColumn);
              }
              break;
            }
            case 'addPrimary': {
              // 约束引用列必须真实存在：此前对 undefined 赋值裸抛 TypeError（S1-11）。
              for (const c of op.columns) {
                if (!table._schema[c]) throw createError('ER_BAD_FIELD_ERROR', c, statement.name);
              }
              // audit11 B/04：加主键前先复核存量行：主键列不允许 NULL，也不允许重复键。
              if (typeof table._assertExistingRowsUnique === 'function') {
                table._assertExistingRowsUnique(op.columns, 'PRIMARY', { primary: true });
              }
              for (const c of op.columns) { table._schema[c].primaryKey = true; table._schema[c].unique = true; }
              break;
            }
            case 'dropPrimary': {
              // 表上没有声明的主键时 DROP PRIMARY KEY 必须报 1091（S1-16），不得静默成功。
              // 内部隐式行定位主键（__implicit）不算用户声明的主键，不参与判定。
              const declaredPkCols = Object.entries(table._schema || {})
                .filter(([ , def]) => def && typeof def === 'object' && def.primaryKey && !def.__implicit)
                .map(([c]) => c);
              if (declaredPkCols.length === 0) throw createError('ER_CANT_DROP_FIELD', 'PRIMARY');
              const formerPk = [];
              for (const [colName, def] of Object.entries(table._schema)) {
                if (def && typeof def === 'object' && def.primaryKey && !def.__implicit) {
                  formerPk.push(colName);
                  def.primaryKey = false;
                  // P1-23: 同时清除 unique 标记，否则后续 INSERT 仍会拒绝重复值
                  def.unique = false;
                  // audit21 S1-13：随主键一并摘除 AUTO_INCREMENT / NOT NULL 残留，
                  // 否则该列不再受任何唯一索引约束，却仍按自增非空列回声与校验。
                  if (def.autoIncrement) def.autoIncrement = false;
                  if (def.required) def.required = false;
                }
              }
              // 清除主键缓存
              table._primaryKey = null;
              table._pkIndex = null;
              if (Array.isArray(table._primaryKeys)) table._primaryKeys = table._primaryKeys.filter(c => !declaredPkCols.includes(c));
              // 同步摘除自增列登记与计数器（与 dropColumn 口径一致）。
              for (const f of formerPk) {
                if (table._autoIncrementFields && table._autoIncrementFields.includes(f)) {
                  table._autoIncrementFields = table._autoIncrementFields.filter(x => x !== f);
                  delete table._autoIncrementCounters[f];
                  if (table._autoIncrementField === f) {
                    table._autoIncrementField = table._autoIncrementFields[0] || null;
                  }
                }
              }
              break;
            }
            case 'addIndex': {
              // audit16 A-09：非唯一 ADD INDEX 此前因 `if (!op.unique) break;` 静默不建，
              // 索引目录只剩 PRIMARY，随后 DROP INDEX 反查不到条目报错。
              // 列不存在时此前直接对 undefined 赋值裸抛 TypeError；
              // 归一为带错误码的未知列错误（ER_BAD_FIELD_ERROR / 1054）。
              for (const c of op.columns) {
                if (!table._schema[c]) throw createError('ER_BAD_FIELD_ERROR', c, statement.name);
              }
              // 与 CREATE INDEX 同一口径：唯一索引先对存量行查重，重复键抛 ER_DUP_ENTRY；
              // 同时登记复合唯一组、置单列 unique 标记。
              if (typeof table.createIndex === 'function') {
                table.createIndex(op.columns.slice(), { unique: !!op.unique, name: op.name || null });
              } else if (op.unique) {
                for (const c of op.columns) table._schema[c].unique = true;
              }
              // 登记 索引名 → 表 + 列，供 DROP INDEX 按名反查（与 CREATE INDEX 同口径）
              if (op.name && this.engine) {
                // 同名索引名必须拒绝（1061），与 CREATE INDEX 路径同口径：
                // 此前 Map.set 直接覆盖旧登记，旧物理索引残留为无人登记的孤儿。
                const dupKey = String(op.name).toLowerCase();
                if (!this.engine._indexRegistry) this.engine._indexRegistry = new Map();
                if (this.engine._indexRegistry.has(dupKey)) {
                  throw createError('ER_DUP_KEYNAME', op.name);
                }
                this.engine._indexRegistry.set(dupKey, {
                  name: op.name, table: statement.name, columns: op.columns.slice(),
                  unique: !!op.unique,
                });
              }
              break;
            }
            case 'rename': {
              // 真正改表名。此前落到 default 直接 break ——
              // 返回 ok:true 但表名没变，调用方以为改成功了。
              if (typeof this.engine.renameTable !== 'function') {
                throw new Error(`ALTER TABLE ... RENAME is not supported by this engine (no renameTable method)`);
              }
              // renameTable 是 async 的（它要 await _runHooks），漏了 await 会让
              // 它抛出的错变成未处理的 Promise 拒绝：SQL 这边照常返回 ok:true，
              // 调用方以为改名成功，而进程随后被 rejection 打崩。
              await this.engine.renameTable(statement.name, op.newName);
              table = this.engine._tables[op.newName] || table;
              statement.name = op.newName;
              break;
            }
            case 'renameColumn': {
              const oldCol = op.column;
              const newCol = op.newColumn;
              if (oldCol === newCol) break;
              // 统一走 Table.renameColumn：同步 schema 列序、行键、索引/唯一组/
              // 命名索引登记、自增列清单与计数器、DEFAULT/CHECK/FK/缓存，避免
              // SQL 层手写重建遗漏自增列导致后续 INSERT 写回旧列名。
              if (typeof table.renameColumn === 'function') {
                table.renameColumn(oldCol, newCol);
              } else {
                if (!(oldCol in table._schema)) {
                  throw new Error(`Unknown column '${oldCol}' in '${statement.name}'`);
                }
                if (newCol in table._schema) {
                  throw new Error(`Duplicate column name '${newCol}'`);
                }
                table._schema[newCol] = table._schema[oldCol];
                delete table._schema[oldCol];
                for (const row of table._rows) {
                  if (oldCol in row) { row[newCol] = row[oldCol]; delete row[oldCol]; }
                }
              }
              break;
            }
            case 'dropIndex': {
              // ALTER TABLE t DROP INDEX idx / DROP KEY idx
              const idxName = op.name;
              if (!idxName) throw new Error(`ALTER TABLE ... DROP INDEX requires an index name`);
              // 索引名 → 列：优先查登记表（复合索引登记了多列），
              // 查不到就把名字当列名（兼容单列同名的老用法）。
              const reg = this.engine._indexRegistry
                && this.engine._indexRegistry.get(String(idxName).toLowerCase());
              const fields = (reg && reg.columns && reg.columns.length) ? reg.columns.slice() : [idxName];
              const present = fields.filter(f => table._indexes[f] || table._btrees[f]);
              if (!present.length) {
                throw new Error(`Index '${idxName}' does not exist on '${statement.name}'`);
              }
              // 复合索引是逐列建的，必须全部清掉，只删首列会留残余索引
              for (const f of present) table.dropIndex(f);
              if (this.engine._indexRegistry) {
                this.engine._indexRegistry.delete(String(idxName).toLowerCase());
              }
              break;
            }
            case 'addCheck': {
              // ALTER TABLE ADD CONSTRAINT ... CHECK：把命名 CHECK 挂到引用列上。
              const refs = collectCheckColumns(op.ast);
              for (const r of refs) {
                if (!table._schema[r]) throw createError('ER_BAD_FIELD_ERROR', r, statement.name);
              }
              const target = refs.find(r => table._schema[r])
                || Object.keys(table._schema).find(k => k !== '_softDelete');
              if (!target) throw createError('ER_BAD_FIELD_ERROR', '?', statement.name);
              const d = table._schema[target];
              if (!Array.isArray(d.checks)) d.checks = [];
              const entry = { sql: op.sql, fn: makeCheckFn(op.ast), ast: op.ast, name: op.name || null };
              d.checks.push(entry);
              if (!Array.isArray(table._checkConstraints)) table._checkConstraints = [];
              table._checkConstraints.push({ field: target, fn: entry.fn });
              // 存量行必须满足新约束（与 addPrimary 的存量复核同口径）。
              for (const row of table._rows || []) entry.fn(row[target], row);
              break;
            }
            case 'addForeign': {
              // ALTER TABLE ADD CONSTRAINT ... FOREIGN KEY：对存量表补登外键约束。
              const childCols = op.columns || [];
              for (const c of childCols) {
                if (!table._schema[c]) throw createError('ER_BAD_FIELD_ERROR', c, statement.name);
              }
              // A23-S1-08：复合外键与建表路径（_parseTableConstraint）口径一致——
              // 数据模型只支持单列外键，多列必须显式拒绝，不能静默塌缩为首列半约束。
              if (childCols.length > 1 || (op.refCols && op.refCols.length > 1)) {
                throw new Error('Composite foreign key constraints are not supported (FOREIGN KEY with multiple columns)');
              }
              const refTable = this.engine._tables ? this.engine._tables[op.refTable] : null;
              if (!refTable) throw createError('ER_FOREIGN_KEY_NO_TABLE', op.refTable);
              const refSchema = refTable._schema || (this.engine._schemas && this.engine._schemas[op.refTable]) || {};
              const refCol = (op.refCols && op.refCols[0]) || 'id';
              if (!(refCol in refSchema)) {
                throw createError('ER_BAD_FIELD_ERROR', refCol, `referenced table '${op.refTable}'`);
              }
              // audit21 S1-08：被引用列须为父表主键/唯一索引成员，非唯一普通列拒绝。
              {
                const refDef = refSchema[refCol];
                const refLow = refCol.toLowerCase();
                const pk = !!(refDef && (refDef.primaryKey || refDef.primary));
                const uniq = !!(refDef && refDef.unique);
                let inGroup = false;
                const groups = refTable._uniqueIndexes || refSchema.__uniqueGroups__ || [];
                for (const g of groups || []) {
                  const cols = (g && g.columns) || g;
                  if (Array.isArray(cols) && cols.map(c => String(c).toLowerCase()).includes(refLow)) { inGroup = true; break; }
                }
                if (!pk && !uniq && !inGroup) throw createError('ER_FOREIGN_KEY_NO_TABLE', op.refTable);
              }
              const field = childCols[0];
              // A23-S1-09：登记前全量校验存量子行——任一子行引用在父表无匹配，
              // 拒绝加约束（1452），不能让违规旧行与新约束共存、约束空转。
              for (const row of table._rows || []) {
                const val = row[field];
                if (val === undefined || val === null) continue;
                const exists = typeof refTable.findOne === 'function'
                  ? refTable.findOne({ [refCol]: val })
                  : true;
                if (!exists) throw createError('ER_NO_REFERENCED_ROW',
                  `${statement.name}.${field} -> ${op.refTable}.${refCol}`);
              }
              const fk = {
                field,
                table: op.refTable,
                refField: refCol,
                onDelete: op.onDelete || 'restrict',
                onUpdate: op.onUpdate || 'restrict',
                name: op.name || null,
              };
              const def = table._schema[field];
              if (!Array.isArray(def.foreignKeys)) def.foreignKeys = [];
              // 同一子列允许挂多个外键：按 (父表, 被引用列) 去重，不覆盖先登记的。
              const dup = def.foreignKeys.some(x => x.table === fk.table && x.field === fk.refField);
              if (!dup) {
                def.foreignKeys.push({ table: fk.table, field: fk.refField, onDelete: fk.onDelete, onUpdate: fk.onUpdate, name: fk.name });
                table._foreignKeys.push(fk);
              }
              if (!def.foreignKey) def.foreignKey = def.foreignKeys[0];
              break;
            }
            case 'dropForeign': {
              // ALTER TABLE DROP FOREIGN KEY：按约束名（或子表列名）摘除外键登记。
              const idx = table._foreignKeys.findIndex(f =>
                (f.name && op.name && String(f.name) === String(op.name)) ||
                (!f.name && f.field === op.name));
              if (idx < 0) {
                throw new Error(`Foreign key '${op.name}' does not exist on '${statement.name}'`);
              }
              const [fk] = table._foreignKeys.splice(idx, 1);
              const def = table._schema[fk.field];
              if (def) {
                if (Array.isArray(def.foreignKeys)) {
                  def.foreignKeys = def.foreignKeys.filter(x =>
                    !(x.table === fk.table && x.field === fk.refField && (x.name || null) === (fk.name || null)));
                }
                const rest = table._foreignKeys.filter(x => x.field === fk.field);
                if (rest.length === 0) {
                  delete def.foreignKey;
                  delete def.foreignKeys;
                } else {
                  def.foreignKey = { table: rest[0].table, field: rest[0].refField, onDelete: rest[0].onDelete, onUpdate: rest[0].onUpdate, name: rest[0].name };
                }
              }
              break;
            }
            case 'setDefault': {
              // ALTER TABLE t ALTER COLUMN col SET DEFAULT expr：改写列默认值。
              if (!table._schema[op.column]) throw createError('ER_BAD_FIELD_ERROR', op.column, statement.name);
              table._defaults[op.column] = op.default;
              table._schema[op.column].default = op.default;
              break;
            }
            case 'dropDefault': {
              // ALTER TABLE t ALTER COLUMN col DROP DEFAULT：撤销列默认值。
              if (!table._schema[op.column]) throw createError('ER_BAD_FIELD_ERROR', op.column, statement.name);
              delete table._defaults[op.column];
              delete table._schema[op.column].default;
              break;
            }
            case 'setAutoIncrement': {
              // ALTER TABLE t AUTO_INCREMENT=N：重置自增序列到 N。
              table._autoIncrement = op.value;
              const fields = table._autoIncrementFields || (table._autoIncrementField ? [table._autoIncrementField] : []);
              for (const f of fields) {
                if (table._autoIncrementCounters) table._autoIncrementCounters[f] = op.value;
              }
              break;
            }
            case 'dropCheck': {
              // ALTER TABLE t DROP CHECK / DROP CONSTRAINT <name>：按名摘除命名 CHECK 约束。
              const target = String(op.name || '').toLowerCase();
              let found = false;
              for (const [, def] of Object.entries(table._schema || {})) {
                if (!Array.isArray(def.checks)) continue;
                def.checks = def.checks.filter((entry) => {
                  if (entry && entry.name && String(entry.name).toLowerCase() === target) {
                    found = true;
                    return false;
                  }
                  return true;
                });
              }
              if (!found) {
                throw new Error(`Check constraint '${op.name}' does not exist on '${statement.name}'`);
              }
              // 按剩余定义重建编译后的校验函数清单，保持 _checkConstraints 与 schema 一致。
              table._checkConstraints = [];
              for (const [field, def] of Object.entries(table._schema || {})) {
                if (typeof table._registerChecks === 'function') table._registerChecks(field, def);
              }
              break;
            }
            default:
              // 绝不能静默 break —— 那会返回 ok:true 却什么都没做
              throw new Error(`ALTER TABLE: unsupported operation '${op.op}'`);
          }
        }
        } catch (e) {
          alterError = e;
          this._restoreAlterTableSnapshot(table, alterSnapshot);
        }
        if (alterError) throw alterError;
        await this._rebuildTableCache(table);
        await this.engine.flush();
        return { ok: true, type: 'alterTable', table: statement.name, affectedRows: 0 };
      }
      case 'insert': {
        let dataRows = statement.dataRows;
        // audit21 S1-01：INSERT 经可更新视图先把目标名/列名映射回基表，与 UPDATE/DELETE
        // 路径同口径；不可更新视图在此抛 ER_NON_UPDATABLE_VIEW。
        {
          const viewRegistry = this.engine && this.engine._views;
          if (viewRegistry && viewRegistry[String(statement.name).toLowerCase()]) {
            const viewRes = this._resolveUpdatableView(statement.name);
            statement.name = viewRes.baseTable;
            if (Array.isArray(statement.columns) && statement.columns.length) {
              statement.columns = statement.columns.map(c => this._rewriteViewAssignmentCol(c, viewRes.colMap));
            }
            if (Array.isArray(statement.dataRows)) {
              for (const row of statement.dataRows) {
                const renamed = {};
                for (const [k, v] of Object.entries(row)) {
                  renamed[this._rewriteViewAssignmentCol(k, viewRes.colMap)] = v;
                }
                for (const k of Object.keys(row)) delete row[k];
                Object.assign(row, renamed);
              }
            }
            if (Array.isArray(statement.values)) {
              for (const vals of statement.values) {
                for (const v of vals || []) this._rewriteViewColumns(v, viewRes.colMap);
              }
            }
          }
        }
        let schema = this.engine.getTableSchema
          ? await this.engine.getTableSchema(statement.name)
          : (this.engine._schemas ? this.engine._schemas[statement.name] : null);
        if (!schema) throw createError('ER_NO_SUCH_TABLE', statement.name);
        // P2: INSERT 未知列静默接受 → 应报 Unknown column
        // 检查 statement.columns（INSERT INTO t (col1, col2) VALUES ...）
        if (statement.columns && statement.columns.length > 0) {
          for (const col of statement.columns) {
            if (!Object.prototype.hasOwnProperty.call(schema, col)) {
              throw createError('ER_BAD_FIELD_ERROR', col, statement.name);
            }
          }
        }
        // 检查 dataRows 的键（INSERT INTO t SET col1=... 或 INSERT INTO t (col1) VALUES ...）
        if (dataRows) {
          for (const row of dataRows) {
            for (const col of Object.keys(row)) {
              if (!Object.prototype.hasOwnProperty.call(schema, col)) {
                throw createError('ER_BAD_FIELD_ERROR', col, statement.name);
              }
            }
          }
        }
        // audit16 F-09：VALUES / SET 表达式里引用的列必须属于目标表；未知标识符此前被
        // 静默解析成 NULL 入库，与 SELECT 路径（1054 ER_BAD_FIELD_ERROR）口径不一致。
        const insertKnownCols = new Set(Object.keys(schema).map(c => c.toLowerCase()));
        const badInsertField = (name) => {
          const tbl = statement.name || '?';
          const e = createError('ER_BAD_FIELD_ERROR', name, tbl);
          e.message = `Unknown column '${name}' in '${tbl}' (no such column: ${name})`;
          return e;
        };
        const checkInsertExpr = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) { for (const n of node) checkInsertExpr(n); return; }
          if (node.type === 'select' || node.type === 'subquery') return;
          if (node._default || node._valuesOf || node._excludedOf) return;
          if (node.type === 'column' && typeof node.name === 'string') {
            const n = node.name.toLowerCase();
            const dot = n.indexOf('.');
            const base = dot >= 0 ? n.slice(dot + 1) : n;
            if (!insertKnownCols.has(n) && !insertKnownCols.has(base)) throw badInsertField(node.name);
          }
          for (const k of Object.keys(node)) {
            if (k === 'select' || k === 'subquery') continue;
            checkInsertExpr(node[k]);
          }
        };
        if (statement.values) {
          for (const vals of statement.values) for (const v of vals) checkInsertExpr(v);
        }
        if (dataRows) {
          for (const row of dataRows) for (const v of Object.values(row)) checkInsertExpr(v);
        }
        const stripDefault = (row) => {
          const out = {};
          for (const [k, v] of Object.entries(row)) {
            if (v && typeof v === 'object' && v._default) continue;
            out[k] = v;
          }
          return out;
        };
        // audit15 pr02 B-01：值位置解析出的函数调用 / 算术 / 标量表达式节点，先于
        // 自增列 / 默认值判定求值成纯标量，与 UPDATE 赋值走同一套 resolveOperand
        // 口径；默认值标记与 VALUES(col)/EXCLUDED(col) 占位节点原样保留。
        const evalInsertValue = async (v) => {
          if (v && typeof v === 'object' && !v._default && !v._valuesOf && !v._excludedOf) {
            await this._materialize(v);
            return resolveOperand(v, {}, this.ctx);
          }
          return v;
        };
        if (statement.dataRows) {
          for (const row of statement.dataRows) {
            for (const [c, v] of Object.entries(row)) row[c] = await evalInsertValue(v);
          }
        }
        if (statement.values) {
          for (const vals of statement.values) {
            for (let i = 0; i < vals.length; i++) vals[i] = await evalInsertValue(vals[i]);
          }
        }
        if (statement.dataRows) {
            statement.dataRows = statement.dataRows.map(row => {
                for (const [c, def] of Object.entries(schema)) {
                    // #268：自增列显式写 0 与 NULL 一样表示「由引擎分配」
                    if (def.autoIncrement && (row[c] === null || row[c] === undefined || row[c] === 0)) {
                        delete row[c];
                    }
                }
                return stripDefault(row);
            });
            dataRows = statement.dataRows;
        }
        // audit16 F-01：dataRows 路径（显式列清单 / SET 子句）省略的无默认值 NOT NULL 列
        // 回 1364 ER_NO_DEFAULT_FOR_FIELD；显式写 NULL 仍由 NOT NULL 检查回 1048。
        if (dataRows) {
          for (const row of dataRows) {
            for (const [c, def] of Object.entries(schema)) {
              if (def.required && def.default === undefined && !def.autoIncrement
                && !(def.primaryKey || def.primary === true) && row[c] === undefined) {
                throw createError('ER_NO_DEFAULT_FOR_FIELD', c);
              }
            }
          }
        }
        // INSERT ... SELECT：先跑 SELECT，再把结果行映射成待插入行
        if (statement.select) {
          const res = await this.executeSelect(statement.select);
          // #202：目标列数与 SELECT 输出列数必须一致，多余的源列不能静默丢弃
          // 无显式列清单时按目标表全部列做位置映射：SELECT * 源输出含自增主键列，
          // 不能把自增列剔出目标清单导致列数误判 1136（MySQL 允许向自增列显式插值）。
          // 无显式列清单时按用户可见的目标列做位置映射；内部 __implicit 隐藏主键不计入
          // （它是引擎行定位用的，不属于 DDL 声明列），用户声明的自增主键照常参与映射。
          const targetCols = (statement.columns && statement.columns.length)
            ? statement.columns
            : Object.keys(schema).filter(c => !isImplicitHiddenCol(c, schema[c]));
          if (res.columns.length !== targetCols.length) {
            throw createError('ER_WRONG_VALUE_COUNT_ON_ROW', 1);
          }
          // #390：无显式目标列清单时，SELECT 输出按**位置**依次赋给目标表列，
          // 而不是按 SELECT 别名/表达式名键控（表达式投影列在目标 schema 中
          // 不存在，此前被静默写成 NULL）。
          const cols = statement.columns && statement.columns.length ? statement.columns : targetCols;
          dataRows = res.rows.map(arr => {
            const row = {};
            cols.forEach((c, i) => { row[c] = arr[i]; });
            return row;
          });
        }
        if (dataRows === null && statement.values) {
          const colNames = Object.keys(schema);
          // P2: INSERT 未知列静默接受 → 应报 Unknown column
          // 检查 VALUES 数量是否超过列数（无列清单时）
          if (!statement.columns || statement.columns.length === 0) {
            const autoCols = colNames.filter(c => schema[c].autoIncrement);
            for (const vals of statement.values) {
              if (vals.length > colNames.length) {
                throw new Error(`Unknown column in '${statement.name}': VALUES has ${vals.length} values but table has ${colNames.length} columns`);
              }
              // #203：值少于列数同样报 1136；唯一例外是 legacy 的「恰好跳过全部自增列」。
              // 空值元组（VALUES ()）整行取默认值，不参与列数比较。
              if (vals.length > 0 && vals.length < colNames.length && (colNames.length - vals.length) !== autoCols.length) {
                throw createError('ER_WRONG_VALUE_COUNT_ON_ROW', 1);
              }
            }
          } else {
            // #203：带列清单时值数必须等于清单列数
            for (const vals of statement.values) {
              if (vals.length !== statement.columns.length) {
                throw createError('ER_WRONG_VALUE_COUNT_ON_ROW', 1);
              }
            }
          }
          const skipAuto = statement.values[0].length < colNames.length;
          dataRows = statement.values.map(vals => {
            const row = {};
            let vi = 0;
            colNames.forEach(c => {
              const def = schema[c];
              const isDefault = vals[vi] && typeof vals[vi] === 'object' && vals[vi]._default;
              // #268：AUTO_INCREMENT 列显式写 0 与 NULL 一样表示「由引擎分配」
              // （MySQL 8.0 默认 sql_mode）。此前 0 被当显式主键值，
              // 于是批内多行 0 互相冲突（Duplicate entry for primary key）。
              const isAutoZero = def.autoIncrement && vals[vi] === 0;
              if (def.autoIncrement
                && (skipAuto || vals[vi] === undefined || vals[vi] === null || isDefault || isAutoZero)) {
                if (!skipAuto && vi < vals.length) vi++;
                return;
              }
              const provided = vi < vals.length;
              // audit16 F-01：省略的无默认值 NOT NULL 列回 1364 ER_NO_DEFAULT_FOR_FIELD；
              // 显式写 NULL 仍由下方 NOT NULL 检查回 1048，两条口径不串。
              if (!provided && def.required && def.default === undefined && !def.autoIncrement
                && !(def.primaryKey || def.primary === true)) {
                throw createError('ER_NO_DEFAULT_FOR_FIELD', c);
              }
              // 未提供的列不写空键，留给引擎 _applyDefaults 填列默认值（空值元组 INSERT () VALUES ()）。
              if (provided) row[c] = vals[vi] !== undefined ? vals[vi] : null;
              vi++;
            });
            return row;
          });
          dataRows = dataRows.map(stripDefault);
        }
        const pkCols = schema ? Object.keys(schema).filter(k => schema[k].primaryKey) : [];
        // H5：主键列不接受显式 NULL。
        // MySQL 严格模式下 PRIMARY KEY 隐式为 NOT NULL；旧实现把 NULL 原样交给存储层，
        // wasm 侧把它当成「没给主键」并分配一个自增行号 —— INSERT ... (NULL) 悄悄变成 (1)，
        // 主键唯一性等于被绕过（同一行主键可以反复插）。自增主键例外（本来就会分配）。
        for (const row of dataRows || []) {
          for (const c of pkCols) {
            if (row && row[c] === null && !(schema[c] && schema[c].autoIncrement)) {
              throw createError('ER_BAD_NULL_ERROR', c);
            }
          }
        }
        const uniqueCols = schema ? Object.keys(schema).filter(k => schema[k].unique && !schema[k].primaryKey) : [];
        let toInsert = dataRows;
        let updated = 0;
        let skipped = 0;
        const dupWarnings = [];
        // #579/#580：按 MySQL affectedRows 口径分别累计「更新 2 / 替换删除 1」
        let updatedAffected = 0;
        let replaced = 0;
        // audit12 D/08：ODKU 路径实际发生值变更的行数（供 OK 包 Changed 计数）
        let duplicateChanged = 0;
        // 非主键 UNIQUE 约束：默认动作（无 ON CONFLICT / IGNORE / REPLACE）下违反即 ER_DUP_ENTRY。
        // 主键冲突由下面的冲突逻辑处理；这里补唯一列（含批内重复）。
        if (uniqueCols.length > 0 && this._conflictAction(statement) === 'throw') {
          const existing = (await this.engine.find(statement.name, {}, { limit: 1e9, offset: 0 }))
            .map(r => normalizeRow(r, schema));
          for (const col of uniqueCols) {
            const used = new Set();
            for (const r of existing) {
              const v = r[col];
              if (v !== undefined && v !== null) used.add(String(v));
            }
            for (const d of dataRows) {
              const v = d[col];
              if (v === undefined || v === null) continue;   // UNIQUE 允许多个 NULL
              const s = String(v);
              if (used.has(s)) {
                // #305：与其它 ER_DUP_ENTRY 调用统一用模板拼装，
                // 消息形态与 MySQL 一致：Duplicate entry 'x' for key 'col'
                const dupErr = createError('ER_DUP_ENTRY', s, col);
                // audit12 D/03：附带定位元数据，供 PG 路径改写 23505 的
                // detail/constraint/table/column；MySQL 路径不读取这些字段。
                dupErr.table = statement.name;
                dupErr.column = col;
                dupErr.value = s;
                throw dupErr;
              }
              used.add(s);
            }
          }
        }
        if (pkCols.length > 0) {
          const keyOf = (row) => pkCols.map(c => (row[c] !== undefined && row[c] !== null ? String(row[c]) : '')).join('|');
          const hasExplicitPk = (row) => pkCols.some(c => row[c] !== undefined && row[c] !== null);
          // 冲突判定的额外列组：
          //   ON CONFLICT (col) DO UPDATE → 指定列（PG）
          //   ON DUPLICATE KEY UPDATE     → 各唯一列（MySQL：任一唯一键冲突都触发）
          // 此前只认主键，导致这两者在唯一列冲突时会插入重复行而不是更新。
          const ocTarget = (statement.onConflict && Array.isArray(statement.onConflict.target))
            ? statement.onConflict.target.map(c => (c && c.name !== undefined ? c.name : c)).filter(Boolean)
            : null;
          const extraIdx = [];
          if (ocTarget && ocTarget.length) extraIdx.push(ocTarget);
          // 唯一列始终参与冲突判定（PG 的 ON CONFLICT 与 MySQL 的 ON DUPLICATE 都包含唯一键）
          for (const c of uniqueCols) extraIdx.push([c]);
          const hasAllOf = (cols) => (row) => cols.every(c => row[c] !== undefined && row[c] !== null);

          const explicit = dataRows.filter((row) => hasExplicitPk(row) || extraIdx.some((cols) => hasAllOf(cols)(row)));
          if (explicit.length > 0) {
            const all = (await this.engine.find(statement.name, {}, { limit: 1e9, offset: 0 })).map(r => normalizeRow(r, schema));
            const pkMap = new Map();
            for (const row of all) {
              const keys = pkCols.map(c => row[c]).filter(v => v !== undefined && v !== null);
              if (keys.length === pkCols.length) pkMap.set(keyOf(row), keys);
            }
            const pkValsOf = (row) => pkCols.map(c => row[c]).filter(v => v !== undefined && v !== null);
            const extraMaps = extraIdx.map((cols) => {
              const m = new Map();
              const pick = hasAllOf(cols);
              const key = (row) => cols.map(c => String(row[c])).join('|');
              for (const row of all) {
                if (!pick(row)) continue;
                m.set(key(row), pkValsOf(row));
              }
              return { pick, key, m };
            });
            const conflicts = [];
            const fresh = [];
            // #248：同一批次内同键多行时，每行都必须看到**前一行刚写入的新值**。
            // 此前 all 是语句开始前的一次性快照：第二行读到的仍是旧值，
            // 于是 n = n + VALUES(n) 的累加被折叠成一次（1+3=4，正确是 6）。
            // 这里维护一个可变的「当前行」映射，每行更新后写回。
            const liveRows = new Map();
            for (const row of all) liveRows.set(keyOf(row), row);
            for (const d of dataRows) {
                let existingId = null;
                if (hasExplicitPk(d) && pkMap.has(keyOf(d))) existingId = pkMap.get(keyOf(d));
                if (!existingId) {
                    for (const { pick, key, m } of extraMaps) {
                        if (!pick(d)) continue;
                        const k = key(d);
                        if (m.has(k)) { existingId = m.get(k); break; }
                    }
                }
                if (existingId) conflicts.push({ d, existingId });
                else fresh.push(d);
            }
            const conflictAction = this._conflictAction(statement);
            const conflictSets = this._conflictSets(statement);
            if (conflicts.length > 0 && conflictAction === 'throw') {
              // #305/#579 等价写法：主键冲突也走 createError 挂 1062，与唯一列冲突路径同口径。
              const dupErr = createError('ER_DUP_ENTRY', keyOf(conflicts[0].d), 'PRIMARY');
              // audit12 D/03：附带定位元数据，供 PG 路径改写 23505 的错误形状。
              dupErr.table = statement.name;
              dupErr.column = pkCols[0];
              dupErr.value = keyOf(conflicts[0].d);
              throw dupErr;
            }
            if (conflicts.length > 0 && conflictAction === 'ignore') {
              // INSERT IGNORE / ON CONFLICT DO NOTHING：跳过冲突行，并按 MySQL 口径
              // 为每个被跳过的唯一键冲突补一条 1062 警告（Level/Code/Message）。
              skipped = conflicts.length;
              for (const { d } of conflicts) {
                const keyLabel = 'PRIMARY';
                dupWarnings.push({
                  Level: 'Warning', Code: 1062,
                  Message: `Duplicate entry '${keyOf(d)}' for key '${keyLabel}'`,
                });
              }
            }
            if (conflicts.length > 0 && conflictAction === 'replace') {
              // REPLACE INTO：删除旧行后按新行插入
              const oldIds = [];
              for (const { existingId } of conflicts) {
                if (existingId.length === 1) oldIds.push(existingId[0]);
              }
              if (oldIds.length > 0) {
                if (this.engine.removeByIds) await this.engine.removeByIds(statement.name, oldIds);
                else for (const id of oldIds) await this.engine.removeById(statement.name, id);
              }
              // #580：REPLACE 是「先删后插」，每个被删的旧行也要计入 affectedRows
              replaced = oldIds.length;
              toInsert = dataRows;
              await this._deferredFlush();
            } else if (conflicts.length > 0 && conflictAction === 'update') {
              for (const { d, existingId } of conflicts) {
                const data = {};
                // 查找冲突行的「旧版本」—— 用于 ON DUPLICATE KEY UPDATE 表达式
                // 如 cnt = cnt + 1，需要用旧行的 cnt 值（0），不是新行的 cnt（10）
                // #248：从 liveRows 取「当前值」（含本批次前序行已写入的新值），
                // 而不是语句开始前的快照。
                const liveKey = pkCols.map((c, i) => (
                    existingId[i] !== undefined && existingId[i] !== null ? String(existingId[i]) : ''
                )).join('|');
                const existingRow = liveRows.has(liveKey)
                    ? liveRows.get(liveKey)
                    : all.find(r => {
                        const keys = pkCols.map(c => r[c]).filter(v => v !== undefined && v !== null);
                        return keys.length === pkCols.length && keys.every((v, i) => String(v) === String(existingId[i]));
                    });
                if (conflictSets) {
                  for (const [col, val] of conflictSets) {
                    // VALUES(col) 引用本次本应插入的值；EXCLUDED.col 为 PG 同义写法
                    if (val && typeof val === 'object' && val._valuesOf !== undefined) {
                      data[col] = d[val._valuesOf] !== undefined ? d[val._valuesOf] : null;
                    } else if (val && typeof val === 'object' && val._excludedOf !== undefined) {
                      data[col] = d[val._excludedOf] !== undefined ? d[val._excludedOf] : null;
                    } else if (val && typeof val === 'object' && val.type === 'binary') {
                      // P1-19: ON DUPLICATE KEY UPDATE 支持表达式赋值，如 count = count + 1
                      // 算术/位运算表达式需要从旧行取值：用 existingRow 替换 d 中的同名键
                      const evalRow = existingRow
                        ? Object.fromEntries([...Object.entries(d), ...Object.entries(existingRow)])
                        : d;
                      // #86：把表达式里的 VALUES(col)/EXCLUDED.col 解析成"本次本应插入的值"（d），
                      // 否则 evaluateExpr 不认识 _valuesOf 节点 → undefined + 1 → NULL（数据损坏）。
                      data[col] = evaluateExpr(substituteValuesOf(val, d), evalRow, this.ctx);
                    } else if (val && typeof val === 'object' && val.type === 'column') {
                      // #99：裸列名（other=other）按旧行值求值（合法 no-op），不当字符串字面量。
                      // 此前解析成 'other' 赋给 INT 列 → 1292 崩溃。
                      const evalRow = existingRow
                        ? Object.fromEntries([...Object.entries(d), ...Object.entries(existingRow)])
                        : d;
                      data[col] = evalRow[val.name] !== undefined ? evalRow[val.name] : d[val.name];
                    } else {
                      data[col] = val;
                    }
                  }
                } else {
                  for (const k of Object.keys(d)) if (!pkCols.includes(k)) data[k] = d[k];
                }
                // #579：写回当前值（未实际改动）按 MySQL 计 0；真正更新计 2
                const changed = !existingRow || Object.keys(data).some(k => {
                  const a = existingRow[k], b = data[k];
                  return (a == null) !== (b == null) || (a != null && b != null && a !== b);
                });
                if (changed) { updatedAffected += 2; duplicateChanged++; }
                if (this.engine.updateById && existingId.length === 1) {
                    await this.engine.updateById(statement.name, existingId[0], data);
                } else if (this.engine.update) {
                    const filter = {};
                    pkCols.forEach((c, i) => { filter[c] = existingId[i]; });
                    await this.engine.update(statement.name, filter, data);
                }
                // #248：把本行的写入结果并回 liveRows，
                // 让批次内后续同键行看到更新后的当前值（累加才能正确叠加）。
                if (existingRow && liveRows.has(liveKey)) {
                    Object.assign(existingRow, data);
                } else if (existingRow) {
                    liveRows.set(liveKey, Object.assign(existingRow || {}, data));
                }
                updated++;
              }
              await this._deferredFlush();
              toInsert = fresh;
            } else if (conflictAction !== 'replace') {
              toInsert = fresh;
            }
          }
          const seen = new Map();
          let kept = [];
          for (const d of toInsert) {
            if (!hasExplicitPk(d)) { kept.push(d); continue; }
            const key = keyOf(d);
            if (seen.has(key)) {
              const act = this._conflictAction(statement);
              if (act === 'throw') {
                const dupErr = createError('ER_DUP_ENTRY', key, 'PRIMARY');
                // audit12 D/03：附带定位元数据，供 PG 路径改写 23505 的错误形状。
                dupErr.table = statement.name;
                dupErr.column = pkCols[0];
                dupErr.value = key;
                throw dupErr;
              }
              if (act === 'ignore') {
                skipped++;
                dupWarnings.push({
                  Level: 'Warning', Code: 1062,
                  Message: `Duplicate entry '${key}' for key '${pkCols.join(',') || 'PRIMARY'}'`,
                });
                continue;
              }
              seen.get(key).row = d;   // update / replace：后出现的行覆盖先出现的行
            } else {
              seen.set(key, { row: d });
            }
          }
          if (seen.size > 0) kept = kept.concat(Array.from(seen.values()).map(v => v.row));
          toInsert = kept;
        }
        let ids = [];
        let insertWarnings = [];
        // 记录自增列是否由客户端显式赋值（必须在引擎回填自增 id 之前判断，
        // 否则回填后所有行都带自增值，无法区分服务端生成/显式赋值）。
        const autoFieldForId = schema ? Object.keys(schema).find((k) => schema[k] && schema[k].autoIncrement) : null;
        const firstRowExplicitAuto = !!(autoFieldForId && toInsert[0]
          && toInsert[0][autoFieldForId] !== undefined && toInsert[0][autoFieldForId] !== null);
        if (toInsert.length > 0) {
            // audit12 D/05：Mongo 托管集合经 SQL 路径落库的行，补服务端兜底 `_id`，
            // 与 Mongo 直写 #430 口径一致；普通 SQL 表不加该字段。
            const _mtbl = typeof this.engine._ensureTable === 'function' ? this.engine._ensureTable(statement.name) : null;
            if (_mtbl && _mtbl._mongoManaged) {
              for (const _row of toInsert) {
                if (_row && _row._id === undefined) _row._id = ObjectId.generate();
              }
            }
            // #269：INSERT IGNORE 把可忽略的错误降级为 warning（只跳过该行），
            // 需要把 ignore 标记传给存储层；普通 INSERT 保持原子失败。
            const ignoreMode = this._conflictAction(statement) === 'ignore';
            ids = await this.engine.insert(statement.name, toInsert, { ignore: ignoreMode });
            if (ignoreMode && ids && ids.warnings) {
                insertWarnings = ids.warnings;
                delete ids.warnings;
            }
            await this._deferredFlush();
        }
        // 冲突被 IGNORE 跳过的行不进存储层，其 1062 警告也要一并带出。
        insertWarnings = insertWarnings.concat(dupWarnings);
        // #164：自增主键在存储层生成，插入前构造的行快照没有该值；
        // RETURNING 之前把最终 id 回填，避免返回 null。
        if (Array.isArray(ids) && ids.length === toInsert.length && schema) {
          const autoField = Object.keys(schema).find((k) => schema[k] && schema[k].autoIncrement);
          if (autoField) {
            for (let i = 0; i < toInsert.length; i++) {
              if (toInsert[i] && (toInsert[i][autoField] === undefined || toInsert[i][autoField] === null)) {
                toInsert[i][autoField] = ids[i];
              }
            }
          }
        }
        // U4-10：PG 口径 INSERT ... ON CONFLICT DO UPDATE 的 CommandComplete rowCount
        // 是实际处理行数（插入 1 + 更新 1 + 替换 1），不是 MySQL 的「更新计 2」口径。
        const isPgDialect = !!(this.ctx && this.ctx.dialect === 'pg');
        // MySQL OK 包 insertId 只承载服务端 AUTO_INCREMENT 自动分配的序号；
        // 首行显式给自增列赋值时，lastInsertId 不刷新（输出方向归零由调用方处理）。
        const out = {
          ok: true, type: 'insert', table: statement.name,
          affectedRows: isPgDialect
            ? toInsert.length + updated + replaced
            : toInsert.length + updatedAffected + replaced,
          insertId: Array.isArray(ids) && ids.length > 0 ? ids[0] : null,
          autoIncrementGenerated: !!autoFieldForId && !firstRowExplicitAuto,
          ids,
          duplicateUpdated: updated,
          duplicateChanged,
        };
        if (skipped > 0) out.duplicateSkipped = skipped;
        // #269：INSERT IGNORE 跳过的行以 warnings 形式暴露
        if (insertWarnings.length > 0) {
            out.warnings = insertWarnings;
            out.ignoredRows = insertWarnings.length;
        }
        if (statement.returning) this._attachReturning(out, statement, toInsert, schema);
        return out;
      }
      case 'values': {
        // audit20 S2-16：独立 VALUES 行构造器物化为列名 column1..columnN 的行集。
        const width = statement.width || Math.max(0, ...statement.rows.map(r => r.length));
        const cols = Array.from({ length: width }, (_, i) => 'column' + (i + 1));
        const outRows = [];
        for (const r of statement.rows) {
          const out = [];
          for (let i = 0; i < width; i++) {
            const node = r[i];
            if (node == null) { out.push(null); continue; }
            if (node.type === 'subquery') await this._evalCorrelated(node, {});
            else await this._materialize(node);
            out.push(resolveOperand(node, {}, this.ctx));
          }
          outRows.push(out);
        }
        return makeSelectResult({ columns: cols }, outRows, row => cols.map((_, i) => row[i]));
      }
      case 'select': {
        const res = await this.executeSelect(statement);
        // audit20 S2-14：SELECT ... INTO <table> —— 按结果列推断 schema 建表并写入行集。
        if (statement.intoTable) {
          const cols = res.columns || [];
          const objRows = (res.rows || []).map(arr => {
            const row = {};
            cols.forEach((c, i) => { row[c] = Array.isArray(arr) ? arr[i] : arr[c]; });
            return row;
          });
          let schema = typeof this.engine._inferWalSchema === 'function'
            ? this.engine._inferWalSchema(objRows)
            : this._inferSchemaFromRows(objRows);
          schema = await this._schemaOverlayFromSource(statement, schema);
          await this.engine.createTable(statement.intoTable, schema);
          if (objRows.length) await this.engine.insert(statement.intoTable, objRows);
          if (typeof this.engine.flush === 'function') await this.engine.flush();
        }
        return res;
      }
      case 'with': {
        // CTE：按声明顺序把已展开的 CTE 内联进引用它的 FROM（含嵌套 CTE 引用）
        const map = new Map();
        // 递归 CTE：自身引用不能内联成子查询（会无限展开 / 找不到列），
        // 改由 _execRecursiveCte 迭代求解，这里先把名字登记进 map 供其识别。
        const recursiveNames = new Set();
        for (const cte of statement.ctes) {
          const key = String(cte.name).toLowerCase();
          // 不要求显式写 RECURSIVE：只要 CTE 引用自身就按递归求解。
          // 否则 `WITH c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c ...)`
          // 这种省略 RECURSIVE 的写法会走普通内联路径 → 找不到表 c。
          // 必须有 UNION：自引用但无 UNION 的 CTE 无法终止，不是递归 CTE。
          const hasUnion = !!cte.select.union;
          if (hasUnion && this._cteIsRecursive(cte, key)) {
            recursiveNames.add(key);
            map.set(key, cte.select);   // 占位，实际不参与内联
            continue;
          }
          const sel = JSON.parse(JSON.stringify(cte.select));
          // CTE 显式列名清单 `name (a, b) AS (...)`：按顺序重命名输出列
          if (cte.columns && cte.columns.length) {
            // #577：清单长度不等必须报错；#576：清单名无条件覆盖内层 SELECT 别名
            if (cte.columns.length !== sel.columns.length) throw wrongColumnListError();
            sel.columns.forEach((c, i) => { c.alias = cte.columns[i]; });
          }
          this._inlineCteRefs(sel, map);
          map.set(key, sel);
        }
        if (recursiveNames.size) {
          return await this._execWithRecursiveCtes(statement, map, recursiveNames);
        }
        const stmt = JSON.parse(JSON.stringify(statement.statement));
        this._inlineCteRefs(stmt, map);
        return await this.execute(stmt);
      }
      case 'explain': {
        if (statement.analyze) {
          // audit20 S4-16：EXPLAIN ANALYZE 不在内嵌引擎支持范围内；此前 ANALYZE
          // 标记被静默吞掉，输出与普通 EXPLAIN 完全相同。这里明确报错，避免静默退化。
          const err = new Error('EXPLAIN ANALYZE is not supported by this engine');
          err.sqlState = '0A000';
          err.code = '0A000';
          throw err;
        }
        const lines = [];
        // #348：收集可用于 seek 的索引（列 → 索引名）。来源：显式 CREATE INDEX
        // 登记、表内 hash/btree 索引、schema 上的 unique / primary key。
        const seekableIndexes = (tableName) => {
          const out = new Map();
          if (!tableName) return out;
          const key = String(tableName).toLowerCase();
          const add = (col, name) => {
            if (typeof col !== 'string') return;
            const c = col.toLowerCase();
            if (!out.has(c)) out.set(c, name || c);
          };
          const reg = this.engine && this.engine._indexRegistry;
          if (reg && typeof reg.forEach === 'function') {
            reg.forEach((info, name) => {
              if (info && String(info.table).toLowerCase() === key) {
                for (const c of (info.columns || [])) add(c, name);
              }
            });
          }
          const tbl = this.engine && this.engine._tables && this.engine._tables[tableName];
          if (tbl) {
            for (const c of Object.keys(tbl._indexes || {})) add(c);
            for (const c of Object.keys(tbl._btrees || {})) add(c);
            const schema = tbl._schema || {};
            for (const c of Object.keys(schema)) {
              const def = schema[c];
              if (def && (def.unique || def.primaryKey || def.primary)) add(c);
            }
          }
          return out;
        };
        // 在 WHERE 表达式树里找出能与索引列做等值/范围比较的列。
        const whereIndexCols = (node, found) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) { for (const n of node) whereIndexCols(n, found); return; }
          // 比较运算符：=, <, >, <=, >=, IN, BETWEEN 等可用索引 seek
          if (/^(=|==|<|>|<=|>=|in|between)$/i.test(String(node.op || ''))) {
            const collectCol = (side) => {
              if (!side) return;
              if (side.type === 'column' && typeof side.name === 'string') found.add(side.name.toLowerCase().split('.').pop());
              if (side.type === 'compare' || side.op) whereIndexCols(side, found);
            };
            collectCol(node.left); collectCol(node.right);
            if (node.args) for (const a of node.args) whereIndexCols(a, found);
          }
          for (const k of Object.keys(node)) {
            if (k === 'op' || k === 'left' || k === 'right') continue;
            const v = node[k];
            if (v && typeof v === 'object') whereIndexCols(v, found);
          }
        };
        const describe = async (s, indent) => {
          if (!s) return;
          const pad = indent || '';
          if (s.type === 'select') {
            lines.push([pad + 'SELECT', s.from ? '' : '(no FROM)']);
            if (s.from) {
              for (const t of (s.from.tables || [])) {
                const tname = t.table || '(subquery)';
                lines.push([pad + '  SCAN', tname]);
                // 若 WHERE 命中该表索引，标注 INDEX seek
                if (t.table && s.where) {
                  const idx = seekableIndexes(t.table);
                  const used = new Set();
                  whereIndexCols(s.where, used);
                  for (const c of used) {
                    if (idx.has(c)) { lines.push([pad + '  INDEX seek', `${idx.get(c)} (${c})`]); break; }
                  }
                }
              }
              for (const j of (s.from.joins || [])) lines.push([pad + '  ' + String(j.type).toUpperCase() + ' JOIN', (j.item && (j.item.table || '(subquery)')) || '']);
            }
            if (s.where) lines.push([pad + '  FILTER', 'WHERE']);
            if (s.groupBy) lines.push([pad + '  AGGREGATE', 'GROUP BY ' + s.groupBy.join(', ') + (s.rollup ? ' WITH ROLLUP' : '')]);
            if (s.having) lines.push([pad + '  FILTER', 'HAVING']);
            if (s.orderBy) lines.push([pad + '  SORT', 'ORDER BY ' + s.orderBy.map(o => (typeof o.column === 'string' ? o.column : 'expr') + ' ' + o.dir).join(', ')]);
            if (s.limit !== null && s.limit !== undefined) lines.push([pad + '  LIMIT', String(s.limit)]);
            if (s.union) await describe(s.union.select, pad + '  ');
          } else if (s.type === 'with') {
            for (const c of s.ctes) { lines.push([pad + 'CTE ' + c.name, '']); await describe(c.select, pad + '  '); }
            await describe(s.statement, indent);
          } else {
            lines.push([String(s.type).toUpperCase(), s.table || s.name || '']);
          }
        };
        await describe(statement.statement, '');
        return {
          ok: true, type: 'explain', columns: ['step', 'detail'], rows: lines,
          rowCount: lines.length, affectedRows: 0, message: `${lines.length} step(s) — 无代价模型，仅展示计划结构`,
          command: 'EXPLAIN', warnings: [],
        };
      }
      case 'createView': {
        // #578：视图列名清单数量必须与 SELECT 列数一致
        if (statement.columns && statement.columns.length &&
            statement.select.columns && statement.columns.length !== statement.select.columns.length) {
          throw wrongColumnListError();
        }
        // audit21 S1-03：表与视图共用命名空间；同名基表已存在时不得再建视图遮蔽它。
        const tableHit = this.engine.hasTable
          ? await this.engine.hasTable(statement.name)
          : !!(this.engine._tables && this.engine._tables[statement.name]);
        if (tableHit) throw createError('ER_VIEW_EXISTS', statement.name);
        // audit21 S1-14：DDL 阶段展开视图 SELECT，校验基表/列存在；缺失即按 1146/1054 拒绝。
        await this._validateViewSource(statement.select);
        if (!this.engine._views) this.engine._views = Object.create(null);
        const key = String(statement.name).toLowerCase();
        if (this.engine._views[key] && !statement.orReplace) {
          throw new Error(`View '${statement.name}' already exists (use CREATE OR REPLACE VIEW)`);
        }
        this.engine._views[key] = {
          name: statement.name,
          columns: statement.columns || null,
          select: statement.select,
          source: (statement.select && statement.select.source) || null,
          checkOption: statement.checkOption || null,
        };
        this._persistMetadata();
        return { ok: true, type: 'createView', message: `View '${statement.name}' created`, affectedRows: 0, warnings: [] };
      }
      case 'dropView': {
        if (!this.engine._views) this.engine._views = Object.create(null);
        const key = String(statement.name).toLowerCase();
        if (!this.engine._views[key]) {
          if (statement.ifExists) return { ok: true, type: 'dropView', message: `View '${statement.name}' did not exist`, affectedRows: 0, skipped: true, warnings: [] };
          throw new Error(`View '${statement.name}' does not exist`);
        }
        delete this.engine._views[key];
        this._persistMetadata();
        return { ok: true, type: 'dropView', message: `View '${statement.name}' dropped`, affectedRows: 0, warnings: [] };
      }
      case 'createIndex': {
        this._assertWritableTx();
        const tName = statement.table;
        const dupKey = String(statement.name).toLowerCase();
        // CREATE INDEX IF NOT EXISTS：索引已存在时静默跳过（与 DROP INDEX IF EXISTS 同口径）。
        const alreadyExists = !!(this.engine._indexRegistry && this.engine._indexRegistry.has(dupKey));
        if (alreadyExists && statement.ifNotExists) {
          return { ok: true, type: 'createIndex', table: tName, name: statement.name, affectedRows: 0, skipped: true, warnings: [], message: `Index '${statement.name}' already exists, skipped` };
        }
        if (typeof this.engine.hasTable === 'function' && !(await this.engine.hasTable(tName))) {
          throw createError('ER_NO_SUCH_TABLE', tName);
        }
        // audit17 U8-01：索引目标列必须真实存在。MySQL 对不存在的索引列报
        // 1072 Key column 'x' doesn't exist in table；此前直接建出幻影列，
        // SHOW INDEX 回显不存在的列。列名按 MySQL 口径大小写不敏感匹配。
        const idxTable = typeof this.engine._ensureTable === 'function'
          ? (this.engine._ensureTable(tName) || (this.engine._tables && this.engine._tables[tName]))
          : (this.engine._tables && this.engine._tables[tName]);
        // 同名索引名必须拒绝（MySQL 1061）：此前 Map.set 直接覆盖旧登记，
        // 先建列上的物理索引残留为无人登记、不可按名删除的孤儿。
        if (this.engine._indexRegistry && this.engine._indexRegistry.has(dupKey)) {
          throw createError('ER_DUP_KEYNAME', statement.name);
        }
        if (idxTable && idxTable._schema && typeof idxTable._schema === 'object') {
          const schemaKeys = Object.keys(idxTable._schema);
          const schemaLower = new Set(schemaKeys.map(k => k.toLowerCase()));
          for (const col of statement.columns) {
            const raw = String(col == null ? '' : col);
            const base = raw.indexOf('.') >= 0 ? raw.slice(raw.lastIndexOf('.') + 1) : raw;
            const exists = schemaKeys.includes(raw) || schemaLower.has(base.toLowerCase())
              || schemaLower.has(raw.toLowerCase());
            if (!exists) throw createError('ER_KEY_COLUMN_DOES_NOT_EXIST', raw);
          }
        }
        // 记录本索引是否把单列的 schema.unique 从 false 翻成 true；
        // DROP INDEX 时仅在这种情况下才清除列级唯一约束，不误伤原有 UNIQUE 列。
        let addedColumnUnique = false;
        if (statement.unique && statement.columns.length === 1 && idxTable && idxTable._schema) {
          const col = statement.columns[0];
          addedColumnUnique = !(idxTable._schema[col] && idxTable._schema[col].unique);
        }
        let handled = false;
        if (typeof this.engine.createIndex === 'function') {
          await this.engine.createIndex(tName, statement.columns, { unique: statement.unique, name: statement.name });
          handled = true;
        } else if (idxTable && typeof idxTable.createIndex === 'function') {
          // 把 UNIQUE 与复合列一起传给 Table，使其注册唯一约束（不只是加速索引）
          idxTable.createIndex(statement.columns.slice(), { unique: !!statement.unique, name: statement.name });
          handled = true;
        }
        if (!handled) {
          throw new Error(
            `CREATE INDEX is not supported by this engine (no createIndex/_ensureTable on the engine object)`
          );
        }
        // 登记 索引名 → 表 + 列，供 DROP INDEX 按索引名反查
        // （标准 SQL 的 DROP INDEX 不带表名，而存储层 dropIndex 收的是列名）
        if (this.engine) {
          if (!this.engine._indexRegistry) this.engine._indexRegistry = new Map();
          this.engine._indexRegistry.set(String(statement.name).toLowerCase(), {
            name: statement.name, table: tName, columns: statement.columns.slice(),
            prefixes: statement.prefixes || {},
            unique: !!statement.unique,
            ...(addedColumnUnique ? { addedColumnUnique: true } : {})
          });
        }
        // 索引定义/登记表变化立即落盘（目录模式更新 meta schema，文件模式写快照）。
        this._persistMetadata();
        return {
          ok: true, type: 'createIndex', table: tName, name: statement.name,
          affectedRows: 0, warnings: [],
          message: `Index '${statement.name}' created on ${tName}(${statement.columns.join(', ')})`,
        };
      }
      case 'dropIndex': {
        this._assertWritableTx();
        // DROP INDEX 只给索引名（标准 SQL 不要求写表名），而存储层的
        // Table.dropIndex(field) 收的是**列名**。此前这里直接把索引名当列名传，
        // 又因 table=null 拿不到表对象 → 一律报「not supported」。
        // 现在：CREATE INDEX 时登记 索引名 → 表 + 列，删除时据此反查。
        let tName2 = statement.table;
        const rawName = String(statement.name || '');
        // 支持 `DROP INDEX t.idx_a` 形式
        if (!tName2 && rawName.includes('.')) {
          const parts = rawName.split('.');
          tName2 = parts[0];
          statement.name = parts[parts.length - 1];
        }
        if (!tName2 && this.engine && this.engine._indexRegistry) {
          const hit = this.engine._indexRegistry.get(String(statement.name || '').toLowerCase());
          if (hit) tName2 = hit.table;
        }
        // audit11 B/07：登记里反查不到归属表（含删表后残留已清的情形）时，
        // 明确报「索引不存在」，不再落到笼统的 not supported。
        if (!tName2) {
          if (statement.ifExists) {
            return { ok: true, type: 'dropIndex', affectedRows: 0, skipped: true, warnings: [], message: `Index '${statement.name}' did not exist` };
          }
          throw new Error(`Index '${statement.name}' does not exist`);
        }
        let handled = false;
        let droppedField = null;
        let droppedTable = null;
        const findTable = () => (typeof this.engine._ensureTable === 'function')
          ? (this.engine._ensureTable(tName2) || (this.engine._tables && this.engine._tables[tName2]))
          : null;
        const regBefore = this.engine && this.engine._indexRegistry
          ? this.engine._indexRegistry.get(String(statement.name || '').toLowerCase())
          : null;
        if (typeof this.engine.dropIndex === 'function') {
          await this.engine.dropIndex(tName2, statement.name);
          droppedTable = tName2 ? findTable() : null;
          handled = true;
        } else {
          const tbl = tName2 ? findTable() : null;
          if (tbl && typeof tbl.dropIndex === 'function') {
            // 索引名 → 列名：优先用登记信息，否则当列名直接删（兼容单列同名的老用法）
            const reg = regBefore;
            // 复合索引是逐列建的（a,b 各建一个），删除时必须全部清掉，
            // 否则只删首列会留下残余索引，白占内存还让查询走错路径。
            const fields = (reg && reg.columns && reg.columns.length) ? reg.columns.slice() : [statement.name];
            const present = fields.filter(f => tbl._indexes[f] || tbl._btrees[f]);
            // 表级复合 UNIQUE KEY 只有 _uniqueIndexes 注册组，没有按列的物理 _indexes 条目；
            // 只要有登记信息就应按名删除（并撤销唯一约束），不能误报不存在。
            if (present.length === 0 && !(reg && reg.unique)) {
              if (statement.ifExists) {
                return { ok: true, type: 'dropIndex', affectedRows: 0, skipped: true, warnings: [], message: `Index '${statement.name}' did not exist` };
              }
              throw new Error(`Index '${statement.name}' does not exist`);
            }
            for (const f of present) tbl.dropIndex(f);
            // UNIQUE INDEX 不只是加速结构：同步撤销唯一约束（单列 schema.unique / 复合组），
            // 否则报「已删除」但后续插入仍撞 1062，约束永不消失。
            this._dropNamedUniqueConstraint(tbl, reg);
            droppedTable = tbl;
            droppedField = present.length === 0 ? fields.join(',') : (present.length === 1 ? present[0] : present.join(','));
            handled = true;
          }
        }
        if (!handled) {
          if (statement.ifExists) {
            return { ok: true, type: 'dropIndex', affectedRows: 0, skipped: true, warnings: [], message: `Index '${statement.name}' did not exist` };
          }
          throw new Error(`DROP INDEX is not supported by this engine (no dropIndex on the engine/table object)`);
        }
        if (this.engine && this.engine._indexRegistry) this.engine._indexRegistry.delete(String(statement.name || '').toLowerCase());
        if (droppedTable && typeof droppedTable._markDirty === 'function') droppedTable._markDirty();
        this._persistMetadata();
        return {
          ok: true, type: 'dropIndex', table: tName2, name: statement.name,
          affectedRows: 0, warnings: [],
          message: `Index '${statement.name}' dropped` + (droppedField ? ` (column '${droppedField}')` : ''),
        };
      }
      case 'savepoint': {
        requireSavepointEngine(this.engine, 'SAVEPOINT');
        this.engine.savepoint(statement.name);
        return {
          ok: true, type: 'savepoint', name: statement.name,
          message: `Savepoint '${statement.name}' created`,
          affectedRows: 0, warnings: []
        };
      }
      case 'releaseSavepoint': {
        requireSavepointEngine(this.engine, 'RELEASE SAVEPOINT');
        this.engine.releaseSavepoint(statement.name);
        return {
          ok: true, type: 'releaseSavepoint', name: statement.name,
          message: `Savepoint '${statement.name}' released`,
          affectedRows: 0, warnings: []
        };
      }
      case 'rollbackTo': {
        requireSavepointEngine(this.engine, 'ROLLBACK TO SAVEPOINT');
        this.engine.rollbackTo(statement.name);
        return {
          ok: true, type: 'rollbackTo', name: statement.name,
          message: `Rolled back to savepoint '${statement.name}'`,
          affectedRows: 0, warnings: []
        };
      }
      case 'update': {
        // audit14 D-03：多表 UPDATE 的真实目标由 SET 限定符（别名.列）定位，
        // MySQL 8 语义：UPDATE t1 JOIN t2 SET t2.col=... 写右表 t2，不是左表。
        const tableMap = this._mutationTableMap(statement);
        let targetPhys = statement.table;
        // audit15 A-03：简单可更新视图把目标名/列名映射回基表后再执行；
        // 不可更新视图在此抛 ER_NON_UPDATABLE_VIEW。
        let viewRes = null;
        const origViewName = statement.table;
        const viewRegistry = this.engine && this.engine._views;
        if (viewRegistry && viewRegistry[String(statement.table).toLowerCase()]) {
          viewRes = this._resolveUpdatableView(statement.table);
          statement.table = viewRes.baseTable;
          targetPhys = viewRes.baseTable;
          for (let i = 0; i < statement.assignments.length; i++) {
            statement.assignments[i][0] = this._rewriteViewAssignmentCol(statement.assignments[i][0], viewRes.colMap);
          }
          if (statement.where) this._rewriteViewColumns(statement.where, viewRes.colMap);
        }
        for (const [col] of statement.assignments) {
          const dot = String(col).split('.');
          if (dot.length === 2) {
            const phys = tableMap[dot[0].toLowerCase()];
            if (phys) { targetPhys = phys; break; }
          }
        }
        const schema = this.engine.getTableSchema
          ? await this.engine.getTableSchema(targetPhys)
          : (this.engine._schemas ? this.engine._schemas[targetPhys] : null);
        const pkCols = schema ? Object.keys(schema).filter(k => schema[k].primaryKey) : [];
        // #675：无主键表也允许 UPDATE（与 DELETE 口径一致）。没有稳定行标识时，
        // 按行对象深相等定位（与复合主键、DELETE 无主键路径同口径），不再用
        // 语法错误码拒绝；仅当 SET 把主键改成 NULL 时仍按既有约束拦截。
        const all = (await this.engine.find(statement.table, {}, { limit: 1e9, offset: 0 })).map(r => normalizeRow(r, schema));
        // UPDATE ... JOIN ... ON：先按连接条件拼出两侧行，再用 WHERE 过滤
        const joinMatched = (statement.joins && statement.joins.length)
          ? await this._buildMutationJoinRows(statement, all)
          : null;
        const matches = joinMatched
          ? await this._filterMutationJoinMatches(statement, joinMatched)
          : null;
        // 非连接路径：按 WHERE 过滤左表行；连接路径把匹配行映射成候选对象，
        // 与 DELETE 路径（10318-10320）同构，保证 ORDER BY/LIMIT 有候选集可排序/截取。
        let candidates = matches
          ? matches.map(m => ({ targetRow: (m.tableRows && m.tableRows[targetPhys]) || m.base, match: m }))
          : (await this._filterMutationRows(statement, all)).map(row => ({ targetRow: row, match: null }));
        if (statement.orderBy) {
          const cmp = (a, b) => {
            for (const o of statement.orderBy) {
              const av = resolveOperand({ type: 'column', name: o.column }, a.targetRow, this.ctx);
              const bv = resolveOperand({ type: 'column', name: o.column }, b.targetRow, this.ctx);
              if (av === bv) continue;
              if (av === undefined || av === null) return o.dir === 'asc' ? -1 : 1;
              if (bv === undefined || bv === null) return o.dir === 'asc' ? 1 : -1;
              const d = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
              if (d !== 0) return o.dir === 'asc' ? d : -d;
            }
            return 0;
          };
          candidates = candidates.slice().sort(cmp);
        }
        if (typeof statement.limit === 'number') candidates = candidates.slice(0, statement.limit);
        let count = 0;
        let changedRows = 0;
        const updatedIds = new Set();
        const visitRow = async (row, exprRow, match) => {
          // audit14 D-03：目标表可能是 JOIN 右表，取该侧匹配行定位，而非一律写左表行。
          const targetRow = match && match.tableRows && match.tableRows[targetPhys]
            ? match.tableRows[targetPhys] : row;
          // audit20 S4-15：快照赋值列旧值，用于统计实际变更行数（changedRows）。
          const oldVals = {};
          for (const [col] of statement.assignments) {
            const plainCol = String(col).split('.').pop();
            oldVals[plainCol] = targetRow[plainCol] !== undefined ? targetRow[plainCol] : (exprRow ? exprRow[plainCol] : undefined);
          }
          // #198：复合主键 / 无主键表没有单一 id 值，按行对象定位（表层深相等匹配）
          const id = pkCols.length === 0 || pkCols.length > 1 ? targetRow : this._rowPkId(targetRow, pkCols);
          if (id === undefined) return;
          // 多对多连接会重复命中同一目标行，按目标行身份去重计数（对齐 MySQL affectedRows 口径）。
          const idKey = typeof id === 'object' ? JSON.stringify(id) : id;
          if (updatedIds.has(idKey)) return;
          // 表达式求值用的行要带「表.列」前缀：相关子查询里的 x.id 依赖前缀键解析，
          // find() 返回的是无前缀行，直接用会让 x.id → undefined，SET 结果全变 NULL。
          const evalRow = exprRow || this._prefixRow(targetRow, targetPhys);
          const data = {};
          for (const [col, val] of statement.assignments) {
            const plainCol = String(col).split('.').pop();
            if (val && typeof val === 'object' && val._default) {
              // #249：SET col = DEFAULT —— 取该列的默认值。
              // 此前解析层产出 { _default: true }，但执行层没有分支处理，
              // 直接把这个对象写进了列（落库成 NULL / 被类型校验拒掉）。
              // MySQL 8.0 支持这个写法：UPDATE t SET n = DEFAULT 把 n 重置为默认值。
              const colDef = schema && schema[plainCol];
              const dv = colDef && colDef.default;
              let dvValue;
              if (dv !== undefined) {
                  dvValue = typeof dv === 'function' ? dv() : dv;
              } else {
                  // 无显式默认值 → 按列类型的隐式默认值（integer→0、string→''）
                  dvValue = implicitDefaultForType(colDef && colDef.type);
              }
              data[plainCol] = dvValue;
            } else if (val && typeof val === 'object' && val.type) {
              // SET col = (SELECT ...) 必须按行真实执行子查询。
              // resolveOperand 只读节点上的 _value 缓存，而 UPDATE 路径从不物化 SET 表达式，
              // 于是无论子查询返回什么值，写进列里的都是 null（连 MATCHED 行也一样）。
              // 相关子查询（引用外层列）还需逐行重算，所以走 _evalCorrelated。
              if (val.type === 'rowSubquery') {
                // 行值子查询：返回一行多列，按位置取第 index 列写入目标列。
                const res = await this._runSubquery(val.select, val.with);
                if (res.rows.length > 1) throw createError('ER_SUBSELECT_NO_1_ROW');
                const arr = res.rows[0] || [];
                data[plainCol] = arr[val.index] !== undefined ? arr[val.index] : null;
              } else {
                if (val.type === 'subquery') await this._evalCorrelated(val, evalRow);
                else await this._materialize(val);
                data[plainCol] = resolveOperand(val, evalRow, this.ctx);
              }
            } else {
              data[plainCol] = val;
            }
            // #208：MySQL 赋值从左到右求值，后续赋值要看到前面的新值
            evalRow[col] = data[plainCol];
            evalRow[targetPhys + '.' + col] = data[plainCol];
            // H5：UPDATE 也不能把主键改成 NULL，否则这一行丢失身份：
            // 主键索引里查不到，后续 updateById/remove 全部失效。
            // 与 INSERT 不同，自增列在 UPDATE 里也不开绿灯（MySQL 同样报 1048）。
            if (data[plainCol] === null && pkCols.includes(plainCol)) {
              throw createError('ER_BAD_NULL_ERROR', plainCol);
            }
          }
          let rowChanged = false;
          for (const [col] of statement.assignments) {
            const plainCol = String(col).split('.').pop();
            if (!scalarEqual(oldVals[plainCol], data[plainCol])) { rowChanged = true; break; }
          }
          // S1-02：WITH CHECK OPTION —— 写回前按视图谓词校验合并后的新行，违反即 1369。
          if (viewRes) {
            this._checkViewCheckOption(viewRes, origViewName, { ...targetRow, ...data });
          }
          // 必须 await：wasm / native client 的 updateById 是异步的，
          // 不等就会把「主键/唯一约束冲突」的异常变成未处理的 Promise 拒绝 ——
          // 表现为 UPDATE 静默成功、产生两行同主键，而调用方拿不到任何错误。
          // lib/database.js 的实现是同步的，await 同步值同样安全。
          await this.engine.updateById(targetPhys, id, data);
          updatedIds.add(idKey);
          count++;
          if (rowChanged) changedRows++;
        };
        if (matches) {
          for (const { targetRow: row, match } of candidates) await visitRow(row, match.exprRow, match);
        } else {
          for (const { targetRow: row, match } of candidates) await visitRow(row, match ? match.exprRow : null, match);
        }
        await this._deferredFlush();
        const updOut = { ok: true, type: 'update', table: targetPhys, affectedRows: count, changed: changedRows };
        if (statement.returning) {
          const after = (await this.engine.find(targetPhys, {}, { limit: 1e9, offset: 0 })).map(r => normalizeRow(r, schema));
          const changed = [];
          for (const row of after) {
            if (!statement.where || evaluateExpr(statement.where, row, this.ctx)) changed.push(row);
          }
          this._attachReturning(updOut, statement, changed, schema);
        }
        return updOut;
      }
      case 'delete': {
        // audit14 D-03：DELETE t1 FROM t1 JOIN t2 ... 的真实目标由目标别名定位，
        // MySQL 8 语义：别名指向 JOIN 右表时删右表，不能一律删左表。
        const tableMap = this._mutationTableMap(statement);
        let targetPhys = statement.table;
        // audit15 A-03：简单可更新视图把目标名/列名映射回基表后再执行；
        // 不可更新视图在此抛 ER_NON_UPDATABLE_VIEW。
        const viewRegistry = this.engine && this.engine._views;
        if (viewRegistry && viewRegistry[String(statement.table).toLowerCase()]) {
          const viewRes = this._resolveUpdatableView(statement.table);
          statement.table = viewRes.baseTable;
          targetPhys = viewRes.baseTable;
          if (statement.where) this._rewriteViewColumns(statement.where, viewRes.colMap);
        }
        if (statement.targetAlias) {
          const phys = tableMap[String(statement.targetAlias).toLowerCase()];
          if (phys) targetPhys = phys;
        }
        const schema = this.engine.getTableSchema
          ? await this.engine.getTableSchema(targetPhys)
          : (this.engine._schemas ? this.engine._schemas[targetPhys] : null);
        const pkCols = schema ? Object.keys(schema).filter(k => schema[k].primaryKey) : [];
        const all = (await this.engine.find(statement.table, {}, { limit: 1e9, offset: 0 })).map(r => normalizeRow(r, schema));
        const ids = [];
        const removedRows = [];
        // DELETE ... JOIN ... ON：先按连接条件拼行，再用 WHERE 过滤目标行
        const joinMatched = (statement.joins && statement.joins.length)
          ? await this._buildMutationJoinRows(statement, all)
          : null;
        const matches = joinMatched
          ? await this._filterMutationJoinMatches(statement, joinMatched)
          : null;
        let candidates = matches
          ? matches.map(m => ({ targetRow: (m.tableRows && m.tableRows[targetPhys]) || m.base, match: m }))
          : (await this._filterMutationRows(statement, all)).map(row => ({ targetRow: row, match: null }));
        // DELETE ... ORDER BY ... LIMIT n
        if (statement.orderBy) {
          const cmp = (a, b) => {
            for (const o of statement.orderBy) {
              const av = resolveOperand({ type: 'column', name: o.column }, a.targetRow, this.ctx);
              const bv = resolveOperand({ type: 'column', name: o.column }, b.targetRow, this.ctx);
              if (av === bv) continue;
              if (av === undefined || av === null) return o.dir === 'asc' ? -1 : 1;
              if (bv === undefined || bv === null) return o.dir === 'asc' ? 1 : -1;
              const d = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
              if (d !== 0) return o.dir === 'asc' ? d : -d;
            }
            return 0;
          };
          candidates = candidates.slice().sort(cmp);
        }
        if (typeof statement.limit === 'number') candidates = candidates.slice(0, statement.limit);
        const deletedIds = new Set();
        for (const { targetRow: row, match } of candidates) {
          // 无主键表没有稳定行标识：_rowPkId 会回退到 row.id（业务列名），
          // 而存储层的 _resolveId 把 id 当 1-based 行号 —— 两者语义不一致，
          // DELETE ... WHERE id IN (3,5) 会删错行。此时直接传行对象，存储层按引用删。
          const id = pkCols.length === 1 ? this._rowPkId(row, pkCols) : row;
          if (id === undefined) continue;
          const idKey = typeof id === 'object' ? JSON.stringify(id) : id;
          if (deletedIds.has(idKey)) continue;
          deletedIds.add(idKey);
          ids.push(id);
          removedRows.push(row);
        }
        if (ids.length > 0) {
          if (this.engine.removeByIds) await this.engine.removeByIds(targetPhys, ids);
          else for (const id of ids) await this.engine.removeById(targetPhys, id);
        }
        await this._deferredFlush();
        const delOut = { ok: true, type: 'delete', table: targetPhys, affectedRows: ids.length };
        // DELETE ... RETURNING 返回被删除的行
        if (statement.returning) this._attachReturning(delOut, statement, removedRows, schema);
        return delOut;
      }
      case 'begin': {
        // audit14 D-05：SET TRANSACTION 暂存的访问模式只对下一个事务生效，BEGIN 读取后即清除。
        const pendingAccessMode = this.engine._pendingAccessMode;
        if (pendingAccessMode !== undefined) delete this.engine._pendingAccessMode;
        const accessMode = statement.accessMode || pendingAccessMode;
        if (this.engine.beginTx) this.engine._txId = await this.engine.beginTx(statement.isolationLevel, { accessMode });
        else if (this.engine.begin) await this.engine.begin(statement.isolationLevel, { accessMode });
        return { ok: true, type: 'begin' };
      }
      case 'commit':
        if (this.engine._txId !== undefined && this.engine.commitTx) {
          await this.engine.commitTx(this.engine._txId);
          this.engine._txId = undefined;
        } else if (this.engine.commit) await this.engine.commit();
        return { ok: true, type: 'commit' };
      case 'rollback':
        if (this.engine._txId !== undefined && this.engine.rollbackTx) {
          await this.engine.rollbackTx(this.engine._txId);
          this.engine._txId = undefined;
        } else if (this.engine.rollback) await this.engine.rollback();
        return { ok: true, type: 'rollback' };
      case 'showTables': {
        const tables = this.engine.getTables ? this.engine.getTables() : (this.engine.tables ? this.engine.tables() : []);
        // MySQL 口径：SHOW TABLES 同时枚举基表与视图（SHOW FULL TABLES 才附 Table_type 列）。
        const viewNames = this.engine && this.engine._views ? Object.keys(this.engine._views) : [];
        const list = tables.slice();
        for (const v of viewNames) if (!list.includes(v)) list.push(v);
        let rows = list.map(t => [t]);
        if (statement.like) {
          const re = new RegExp('^' + statement.like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
          rows = rows.filter(r => re.test(r[0]));
        }
        const sessionDb = this.ctx && this.ctx.session && this.ctx.session.currentDb;
        const labelDb = statement.database || sessionDb;
        // 未选库时不把内部存储默认标识（'default'）拼进列名；列名退化为通用占位。
        const label = labelDb ? `Tables_in_${labelDb}` : 'Tables_in';
        return { ok: true, type: 'showTables', columns: [label], rows };
      }
      case 'showDatabases': {
        const list = this.engine.listDatabases
          ? await this.engine.listDatabases()
          : ['jsql'];
        return { ok: true, type: 'showDatabases', columns: ['Database'], rows: list.map(d => [d]) };
      }
      case 'showColumns': {
        const schema = await this._schemaOf(statement.table);
        if (!schema) throw createError('ER_NO_SUCH_TABLE', statement.table);
        const full = !!statement.full;
        const rows = Object.entries(schema)
          .filter(([col, def]) => !col.startsWith('__') && !isImplicitHiddenCol(col, def))
          .map(([col, def]) => {
            const nullability = def.required || def.autoIncrement || def.primaryKey ? 'NO' : 'YES';
            const key = def.primaryKey ? 'PRI' : (def.unique ? 'UNI' : '');
            const deflt = def.default !== undefined && def.default !== null ? String(def.default) : null;
            const extra = def.autoIncrement ? 'auto_increment' : '';
            const collation = /char|text|string/.test(String(def.type || ''))
              ? (def.collation || 'utf8mb4_general_ci') : null;
            if (full) {
              return [col, mysqlDisplayType(def), collation, nullability, key, deflt, extra, def.comment || '', 'select,insert,update,references'];
            }
            return [col, mysqlDisplayType(def), nullability, key, deflt, extra];
          });
        if (statement.like) {
          const re = new RegExp('^' + statement.like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
          rows = rows.filter(r => re.test(r[0]));
        }
        const columns = full
          ? ['Field', 'Type', 'Collation', 'Null', 'Key', 'Default', 'Extra', 'Comment', 'Privileges']
          : ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'];
        return { ok: true, type: 'showColumns', table: statement.table, columns, rows };
      }
      case 'showIndex': {
        const schema = await this._schemaOf(statement.table);
        if (!schema) throw createError('ER_NO_SUCH_TABLE', statement.table);
        let likeRe = null;
        if (statement.like) {
          likeRe = new RegExp('^' + statement.like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
        }
        const rows = [];
        for (const idx of collectTableIndexes(this.engine, statement.table, schema)) {
          // U3-14：Seq_in_index 是「索引内」的列序号，必须在每个索引开始时归零，
          // 不能复用跨索引累加的全表列序号（否则第二个唯一索引的序号会变成 2）。
          let seq = 0;
          const prefixes = idx.prefixes || {};
          for (const col of idx.columns) {
            if (likeRe && !likeRe.test(col)) continue;
            const def = schema[col] || {};
            rows.push([
              statement.table,
              idx.unique ? 0 : 1,
              idx.name,
              ++seq,
              col,
              'A', 0, prefixes[col] != null ? prefixes[col] : null, null,
              def.required || def.autoIncrement || def.primaryKey ? '' : 'YES',
              'BTREE', '',
            ]);
          }
        }
        return { ok: true, type: 'showIndex', table: statement.table, columns: ['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name', 'Collation', 'Cardinality', 'Sub_part', 'Packed', 'Null', 'Index_type', 'Comment'], rows };
      }
      case 'showCreateTable': {
        const schema = await this._schemaOf(statement.table);
        if (!schema) throw createError('ER_NO_SUCH_TABLE', statement.table);
        const indexes = collectTableIndexes(this.engine, statement.table, schema);
        const tbl = this.engine._tables ? this.engine._tables[statement.table] : null;
        const foreignKeys = (tbl && tbl._foreignKeys) || [];
        const ddl = buildCreateTableSql(statement.table, schema, indexes, foreignKeys);
        return { ok: true, type: 'showCreateTable', table: statement.table, columns: ['Table', 'Create Table'], rows: [[statement.table, ddl]] };
      }
      case 'showCreateDatabase': {
        // A22-S15-13：SHOW CREATE DATABASE 识别为库对象；库不存在时按 1049 报错。
        if (!this._dbExists(statement.database)) throw createError('ER_BAD_DB_ERROR', statement.database);
        const ddl = `CREATE DATABASE \`${statement.database}\``;
        return { ok: true, type: 'showCreateDatabase', database: statement.database, columns: ['Database', 'Create Database'], rows: [[statement.database, ddl]] };
      }
      case 'showCreateUser': {
        // A22-S15-13：SHOW CREATE USER 识别为账号对象；引擎无账号体系时仅当前会话用户可回定义。
        const cur = this._currentUserIdentity();
        const [targetUser] = statement.user.split('@');
        const known = this._engineUserList();
        const exists = statement.user === cur.identity || targetUser === cur.user
          || (Array.isArray(known) && known.some(u => String(u).split('@')[0] === targetUser));
        if (!exists) throw createError('ER_NONEXISTING_GRANT', statement.user);
        return { ok: true, type: 'showCreateUser', user: statement.user, columns: ['User', 'Create User'], rows: [[statement.user, `CREATE USER '${targetUser}'@'%'`]] };
      }
      case 'flush': {
        // A22-S15-15：FLUSH 族命令被识别并按空操作成功返回；内嵌引擎无独立刷新例程。
        return { ok: true, type: 'flush', options: statement.options || [] };
      }
      case 'analyzeTable':
      case 'optimizeTable':
      case 'repairTable':
      case 'checkTable':
      case 'checksumTable': {
        // A22-S15-16：维护类 TABLE 命令返回标准 Table/Op/Msg_type/Msg_text 结果集；
        // 内嵌引擎无物理维护例程，状态标记 OK，不再以通用语法错误拒绝。
        const opLabel = {
          analyzeTable: 'analyze',
          optimizeTable: 'optimize',
          repairTable: 'repair',
          checkTable: 'check',
          checksumTable: 'checksum',
        }[statement.type];
        return {
          ok: true, type: statement.type, table: statement.table,
          columns: ['Table', 'Op', 'Msg_type', 'Msg_text'],
          rows: [[statement.table, opLabel, 'status', 'OK']],
        };
      }
      case 'showVariables': {
        const sessionVars = (this.ctx && this.ctx.session && this.ctx.session.sysvars) || {};
        const vars = Object.assign({}, DEFAULT_SYSVARS, sessionVars);
        let entries = Object.entries(vars).map(([k, v]) => [k, String(v)]);
        if (statement.like) {
          const re = new RegExp('^' + statement.like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
          entries = entries.filter(([k]) => re.test(k));
        }
        if (statement.where) {
          entries = entries.filter(([k, v]) => {
            try { return evalShowVarWhere(statement.where, k, v); }
            catch (_) { return true; }
          });
        }
        return { ok: true, type: 'showVariables', columns: ['Variable_name', 'Value'], rows: entries };
      }
      case 'showStatus': {
        let entries = [
          ['Uptime', String(Math.floor(process.uptime()))],
          ['Threads_connected', '1'],
          ['Threads_running', '1'],
          ['Connections', '1'],
          ['Questions', '1'],
          ['Queries', '1'],
          ['Slow_queries', '0'],
          ['Open_tables', '0'],
          ['Table_locks_immediate', '0'],
        ];
        if (statement.like) {
          const re = new RegExp('^' + statement.like.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
          entries = entries.filter(([k]) => re.test(k));
        }
        return { ok: true, type: 'showStatus', columns: ['Variable_name', 'Value'], rows: entries };
      }
      case 'showGrants': {
        // A22-S15-08：为不存在/无授权记录的用户 SHOW GRANTS 不得伪造 GRANT ALL 行；
        // MySQL 口径 1141 There is no such grant defined for user。
        const explicit = statement.user && statement.user !== 'CURRENT_USER';
        const cur = this._currentUserIdentity();
        if (explicit) {
          const known = this._engineUserList();
          const [targetUser, targetHostRaw] = statement.user.split('@');
          const targetHost = targetHostRaw || '%';
          const matchesCurrent = statement.user === cur.identity || targetUser === cur.user;
          const exists = matchesCurrent || (Array.isArray(known) && known.some(u => {
            const [ku, kh] = String(u).split('@');
            return ku === targetUser && (kh === undefined || kh === '%' || kh === targetHost);
          }));
          if (!exists) throw createError('ER_NONEXISTING_GRANT', statement.user);
        }
        const who = explicit ? statement.user : cur.identity;
        return { ok: true, type: 'showGrants', columns: [`Grants for ${who}`], rows: [`GRANT ALL PRIVILEGES ON *.* TO \`${who.split('@')[0]}\`@\`${who.split('@')[1] || '%'}\``].map(g => [g]) };
      }
      case 'showWarnings': {
        const sess = this.ctx && this.ctx.session;
        const warns = (sess && Array.isArray(sess.warnings)) ? sess.warnings : [];
        return { ok: true, type: 'showWarnings', columns: ['Level', 'Code', 'Message'], rows: warns.map(w => [w.Level, w.Code, w.Message]) };
      }
      case 'showEngineStatus': {
        // A23-S1-12：SHOW ENGINES / SHOW ENGINE STATUS 自省接线。
        // 内嵌引擎只披露当前 JSQL 存储引擎；SHOW ENGINE <name> STATUS 回退为引擎状态行。
        const engineRows = [
          ['JSQL', 'DEFAULT', 'JSQL built-in storage engine', 'NO', 'NO', 'NO'],
        ];
        if (statement.engineName && String(statement.engineName).toUpperCase() !== 'STATUS') {
          return { ok: true, type: 'showEngineStatus', engine: statement.engineName, columns: ['Engine', 'Status', 'Comment'], rows: [['JSQL', 'active', 'JSQL built-in storage engine']] };
        }
        return { ok: true, type: 'showEngineStatus', columns: ['Engine', 'Support', 'Comment', 'Transactions', 'XA', 'Savepoints'], rows: engineRows };
      }
      case 'showTableStatus': {
        // A23-S1-13：SHOW TABLE STATUS 聚合各表引擎/行数/长度等状态。
        const engines = await this._infoSchemaEngines();
        const rows = [];
        for (const { engine } of engines) {
          for (const name of this._infoSchemaTableNames(engine)) {
            const tbl = engine._tables ? Object.keys(engine._tables).find(k => k.toLowerCase() === String(name).toLowerCase()) : null;
            const tableObj = tbl ? engine._tables[tbl] : null;
            const rowCount = tableObj && Array.isArray(tableObj._rows) ? tableObj._rows.length : 0;
            rows.push([
              name, 'JSQL', 10, 'Dynamic', rowCount, 0, 0, 0, 0, 0,
              tableObj && tableObj._autoIncrement ? tableObj._autoIncrement : null,
              null, null, null, 'utf8mb4_general_ci', null, '', '',
            ]);
          }
        }
        return { ok: true, type: 'showTableStatus', columns: ['Name', 'Engine', 'Version', 'Row_format', 'Rows', 'Avg_row_length', 'Data_length', 'Max_data_length', 'Index_length', 'Data_free', 'Auto_increment', 'Create_time', 'Update_time', 'Check_time', 'Collation', 'Checksum', 'Create_options', 'Comment'], rows };
      }
      case 'privileges': {
        // A23-S1-13：SHOW PRIVILEGES 披露内置权限清单。
        const privs = [
          ['SELECT', 'Tables', 'Retrieve rows from tables'],
          ['INSERT', 'Tables', 'Insert rows into tables'],
          ['UPDATE', 'Tables', 'Update existing rows'],
          ['DELETE', 'Tables', 'Delete rows from tables'],
          ['CREATE', 'Databases/Tables', 'Create databases and tables'],
          ['DROP', 'Databases/Tables', 'Drop databases and tables'],
          ['REFERENCES', 'Tables', 'Create foreign key relationships'],
          ['INDEX', 'Tables', 'Create and drop indexes'],
          ['ALTER', 'Tables', 'Alter table structure'],
          ['ALL', 'Server', 'All privileges'],
        ];
        return { ok: true, type: 'privileges', columns: ['Privilege', 'Context', 'Comment'], rows: privs };
      }
      case 'set': {
        const session = this.ctx && this.ctx.session;
        const raw = String(statement.raw || '');
        // audit13 F/02：SET TRANSACTION ISOLATION LEVEL <级别> 接到引擎隔离级别
        // 设置；不支持的级别由引擎明确报错，不再只写 sysvars 静默回落默认值。
        const txIso = raw.match(/^\s*TRANSACTION\s+ISOLATION\s+LEVEL\s+(.+?)\s*$/i);
        if (txIso) {
          const level = normalizeIsolationLevel(txIso[1]);
          if (typeof this.engine.setIsolationLevel === 'function') {
            this.engine.setIsolationLevel(level || txIso[1].trim().toUpperCase());
          }
          return { ok: true, type: 'set', raw: statement.raw };
        }
        // audit14 D-05：SET TRANSACTION READ ONLY / READ WRITE 作用于【下一个】事务
        // （PG 16 / MySQL 8 语义：不影响当前事务）。暂存到引擎，BEGIN/START TRANSACTION 读取后清除。
        const txMode = raw.match(/^\s*TRANSACTION\s+(READ\s+ONLY|READ\s+WRITE)\s*$/i);
        if (txMode) {
          const mode = txMode[1].toUpperCase().replace(/\s+/g, ' ');
          this.engine._pendingAccessMode = mode === 'READ ONLY' ? 'READ ONLY' : 'READ WRITE';
          return { ok: true, type: 'set', raw: statement.raw };
        }
        // audit15 C-01：SET autocommit=0/1 —— 关闭自动提交后写进隐式事务；
        // 恢复自动提交时结算挂起事务。
        const acMatch = raw.match(/^\s*autocommit\s*=\s*(.+)$/i);
        if (acMatch) {
          const rawVal = acMatch[1].trim().replace(/^'|'$/g, '').replace(/^"|"$/g, '');
          const on = !(/^(0|off|false)$/i.test(rawVal));
          this.engine._autocommit = on ? 1 : 0;
          if (on && this._txActive()) await this._commitActive();
          if (session) session.sysvars.autocommit = on ? 1 : 0;
          return { ok: true, type: 'set', raw: statement.raw };
        }
        if (session) {
          const m = raw.match(/^\s*([A-Za-z0-9_]+)(?:\.[A-Za-z0-9_]+)?\s*=\s*(.+)$/);
          if (m) {
            let val = m[2].trim().replace(/^'|'$/g, '').replace(/^"|"$/g, '');
            if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
            session.sysvars[m[1].toLowerCase()] = val;
          }
        }
        return { ok: true, type: 'set', raw: statement.raw };
      }
      case 'createDatabase': {
        if (!this.engine.createDatabase) {
          const err = new Error('CREATE DATABASE is not supported by this engine (feature_not_supported); use a multi-database server (serve/data-dir) or MySQL/PG createDatabase at the protocol layer');
          err.sqlState = '0A000'; err.code = '0A000';
          throw err;
        }
        await this.engine.createDatabase(statement.database, { ifNotExists: statement.ifNotExists });
        return { ok: true, type: 'createDatabase', database: statement.database };
      }
      case 'dropDatabase': {
        if (!this.engine.dropDatabase) {
          const err = new Error('DROP DATABASE is not supported by this engine (feature_not_supported); use a multi-database server (serve/data-dir) or MySQL/PG dropDatabase at the protocol layer');
          err.sqlState = '0A000'; err.code = '0A000';
          throw err;
        }
        await this.engine.dropDatabase(statement.database, { ifExists: statement.ifExists });
        return { ok: true, type: 'dropDatabase', database: statement.database };
      }
      case 'use':
        if (typeof this.engine.useDatabase === 'function') {
          await this.engine.useDatabase(statement.database);
        } else if (!this._dbExists(statement.database)) {
          // A22-S15-09：单库内嵌引擎无 useDatabase 实现时，不得把未知库名当空转放行；
          // MySQL 口径 1049 Unknown database。
          throw createError('ER_BAD_DB_ERROR', statement.database);
        }
        return { ok: true, type: 'use', database: statement.database };
      case 'pragma': {
        const rows = this._runPragma(statement.name, statement.arg);
        const isSelect = ['table_info', 'table_list', 'index_list', 'index_info', 'collation_list', 'database_list', 'module_list', 'function_list', 'pragma_list'].includes(statement.name.toLowerCase());
        if (isSelect) {
          const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
          return makeSelectResult({ columns: cols }, rows, r => cols.map(c => r[c]));
        }
        const simple = rows.length > 0 && Object.keys(rows[0]).length === 1 ? rows[0][Object.keys(rows[0])[0]] : rows;
        return { ok: true, type: 'pragma', name: statement.name, value: simple };
      }
      case 'describe': {
        const schema = await this._schemaOf(statement.table);
        if (!schema) throw createError('ER_NO_SUCH_TABLE', statement.table);
        // 与 SHOW COLUMNS 对齐：DESCRIBE 等价 SHOW COLUMNS，同为
        // Field / Type / Null / Key / Default / Extra 六列。
        const rows = Object.entries(schema)
          .filter(([col, def]) => !col.startsWith('__') && !isImplicitHiddenCol(col, def))
          .map(([col, def]) => [
            col,
            mysqlDisplayType(def),
            def.required || def.autoIncrement || def.primaryKey ? 'NO' : 'YES',
            def.primaryKey ? 'PRI' : (def.unique ? 'UNI' : ''),
            def.default !== undefined && def.default !== null ? String(def.default) : null,
            def.autoIncrement ? 'auto_increment' : '',
          ]);
        return { ok: true, type: 'describe', table: statement.table, columns: ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'], rows };
      }
      default:
        throw new Error(`Unsupported statement type: ${statement.type}`);
    }
  }

  _runPragma(name, arg) {
    const engine = this.engine;
    const lname = String(name).toLowerCase().replace(/^.*\./, '');
    const rows = [];
    switch (lname) {
      case 'table_info': {
        const schema = engine.getTableSchema ? engine.getTableSchema(arg) : (engine._schemas ? engine._schemas[arg] : null);
        if (!schema) throw new Error(`table ${arg} may not be queried: no such table`);
        let cid = 0;
        for (const [col, def] of Object.entries(schema)) {
          let typeName = String(def.type || 'text').toUpperCase();
          if (typeName === 'NUMBER') typeName = 'REAL';
          if (typeName === 'OBJECT' || typeName === 'ARRAY') typeName = 'TEXT';
          rows.push({
            cid,
            name: col,
            type: typeName,
            notnull: def.required ? 1 : 0,
            dflt_value: def.default !== undefined ? def.default : null,
            pk: def.primaryKey ? 1 : 0,
          });
          cid++;
        }
        break;
      }
      case 'table_list': {
        const tables = (engine.listTables ? engine.listTables() : Array.from(engine._tableNames || []))
          .filter(t => t !== '__meta__');
        for (const t of tables) {
          rows.push({ schema: 'main', name: t, type: 'table', ncol: 0, wr: 1, strict: 0 });
        }
        break;
      }
      case 'index_list': {
        const schema = engine.getTableSchema ? engine.getTableSchema(arg) : (engine._schemas ? engine._schemas[arg] : null);
        if (!schema) throw new Error(`table ${arg} may not be queried: no such table`);
        let seq = 0;
        for (const [col, def] of Object.entries(schema)) {
          if (def.primaryKey || def.unique) {
            rows.push({ seq, name: 'sqlite_autoindex_' + arg + '_' + (seq + 1), unique: def.unique ? 1 : 0, origin: def.primaryKey ? 'pk' : 'u', partial: 0 });
            seq++;
          }
        }
        break;
      }
      case 'index_info': {
        const schema = engine.getTableSchema ? engine.getTableSchema(arg) : (engine._schemas ? engine._schemas[arg] : null);
        if (!schema) throw new Error(`no such index: ${arg}`);
        let seqno = 0;
        for (const [col, def] of Object.entries(schema)) {
          if (def.primaryKey || def.unique) {
            rows.push({ seqno, cid: seqno, name: col });
            seqno++;
          }
        }
        break;
      }
      case 'database_list': {
        rows.push({ seq: 0, name: 'main', file: '' });
        break;
      }
      case 'user_version': {
        const val = arg !== undefined && arg !== null ? arg : ((engine._pragmaValues && engine._pragmaValues.user_version) || 0);
        if (arg !== undefined && arg !== null) {
          engine._pragmaValues = engine._pragmaValues || {};
          engine._pragmaValues.user_version = Number(arg);
        }
        rows.push({ user_version: val });
        break;
      }
      case 'journal_mode': {
        rows.push({ journal_mode: arg !== undefined && arg !== null ? arg : 'memory' });
        break;
      }
      case 'foreign_keys': {
        rows.push({ foreign_keys: arg !== undefined && arg !== null ? arg : 0 });
        break;
      }
      case 'synchronous': {
        rows.push({ synchronous: arg !== undefined && arg !== null ? arg : 0 });
        break;
      }
      case 'cache_size': {
        rows.push({ cache_size: arg !== undefined && arg !== null ? arg : 0 });
        break;
      }
      case 'page_size':
      case 'encoding':
      case 'auto_vacuum':
      case 'temp_store':
      case 'locking_mode':
      case 'application_id':
      case 'integrity_check':
      case 'quick_check': {
        rows.push({ [lname]: lname === 'encoding' ? 'UTF-8' : (arg !== undefined && arg !== null ? arg : 0) });
        break;
      }
      default: {
        rows.push({ [lname]: arg !== undefined && arg !== null ? arg : 0 });
        break;
      }
    }
    return rows;
  }

  async _getSchema(name) {
    // MySQL 虚拟表 DUAL：单行空源，不查引擎、不报错。
    if (String(name).toUpperCase() === 'DUAL') return {};
    if (this.engine.hasTable && !(await this.engine.hasTable(name))) {
      throw createError('ER_NO_SUCH_TABLE', name);
    }
    const schema = this.engine.getTableSchema
      ? await this.engine.getTableSchema(name)
      : (this.engine._schemas ? this.engine._schemas[name] : null);
    if (!schema) throw createError('ER_NO_SUCH_TABLE', name);
    return schema;
  }

  /**
   * 取行的行 ID：优先内部 _rid，否则用实际主键字段值（不再硬编码 id）。
   */
  _rowPkId(row, pkCols) {
    if (row && row._rid !== undefined) return row._rid;
    if (pkCols.length > 0) {
      for (const c of pkCols) {
        if (row[c] !== undefined && row[c] !== null) return row[c];
      }
    }
    return row ? row.id : undefined;
  }

  /**
   * 从 WHERE 表达式里提取「可直接下推给存储层」的等值条件。
   *
   * 此前 _readTable 一律 `find(table, {}, ...)` 拉全表回内存再逐行 evaluateExpr，
   * WHERE 完全没有下推 —— 2 万行表上 `WHERE id = ?` 也要扫 2 万行（约 88ms/次），
   * 而主键索引本可以做到微秒级。
   *
   * 只认最安全的一类：column = <字面量>（含 AND 连接）。
   * 其它条件（范围、OR、函数、IN、子查询）一律不下推，交回内存过滤，
   * 避免为了快而改错结果。
   */
  /**
   * 将查询值转换为与列类型匹配的类型，避免隐式类型转换不一致。
   * 例如：WHERE int_col='1' 中 '1' 应转为整数 1。
   */
  _coerceValue(val, colDef) {
    if (val === null || val === undefined) return val;
    const type = colDef && colDef.type;
    if (!type) return val;
    if (type === 'integer' || type === 'int' || type === 'bigint' || type === 'smallint' || type === 'tinyint') {
      // BigInt 必须原样保留：Number(val) 会在 >2^53 时丢精度，
      // 下推成索引后与行里的 BigInt 严格比较永远不相等（Issue #38）。
      if (typeof val === 'bigint') return val;
      // 十进制字符串（参数内联后常见）同样要精确解析，不能用 Number()
      if (typeof val === 'string' && /^[+-]?\d+$/.test(val.trim())) {
        const b = BigInt(val.trim());
        return (b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)) ? Number(b) : b;
      }
      const n = Number(val);
      return Number.isNaN(n) ? val : n;
    }
    if (type === 'float' || type === 'double' || type === 'decimal' || type === 'real' || type === 'number') {
      const n = Number(val);
      return Number.isNaN(n) ? val : n;
    }
    if (type === 'boolean' || type === 'bool') {
      if (typeof val === 'string') {
        const lower = val.toLowerCase();
        if (lower === 'true' || lower === '1') return true;
        if (lower === 'false' || lower === '0') return false;
      }
      return val;
    }
    return val;
  }

  _pushdownEqualities(statement) {
    const out = {};
    if (!statement || !statement.where || typeof statement.where !== 'object') return out;
    const RANGE = { '>': '$gt', '>=': '$gte', '<': '$lt', '<=': '$lte' };
    const FLIP = { '>': '<', '>=': '<=', '<': '>', '<=': '>=', '=': '=' };
    const isCol = n => n && n.type === 'column' && typeof n.name === 'string';
    const isVal = n => n && n.type === 'value' && n.value !== null && n.value !== undefined;
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'and') { visit(node.left); visit(node.right); return; }
      // #715：BETWEEN 下推成 $between（闭区间），服务层 B-Tree range 可只取区间行，
      // keyset / 范围分页不再全表扫描。NOT BETWEEN 不下推（交给内存求值）。
      if (node.type === 'between' && !node.not) {
        if (isCol(node.operand) && isVal(node.low) && isVal(node.high)) {
          const key = node.operand.name;
          if (Object.prototype.hasOwnProperty.call(out, key)) delete out[key];
          else out[key] = { $between: [node.low.value, node.high.value] };
        }
        return;
      }
      if (node.type !== 'compare') return;
      let col = null, val = null, op = node.op || '=';
      if (isCol(node.left) && isVal(node.right)) { col = node.left.name; val = node.right.value; }
      else if (isCol(node.right) && isVal(node.left)) {
        col = node.right.name; val = node.left.value;
        // 字面量在左侧（5 < v）时翻转比较方向
        op = FLIP[op] || null;
      }
      if (col === null || !op) return;
      if (op === '=') {
        // 同一列出现多个等值条件（如 id=1 AND id=2）时不推，交给内存求值
        if (Object.prototype.hasOwnProperty.call(out, col)) delete out[col];
        else out[col] = val;
        return;
      }
      const prop = RANGE[op];
      if (!prop) return;                        // != 等不下推
      const existing = out[col];
      if (existing === undefined) {
        out[col] = { [prop]: val };
        return;
      }
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        // 同列多个范围条件合并（v > 1 AND v < 10）；同操作符重复则放弃该列
        if (Object.prototype.hasOwnProperty.call(existing, prop)) delete out[col];
        else existing[prop] = val;
        return;
      }
      // 已有等值条件，范围条件冲突 → 放弃该列，交给内存求值
      delete out[col];
    };
    visit(statement.where);
    return out;
  }

  /**
   * 能否把 SQL 的 LIMIT/OFFSET 下推给存储层？
   *
   * 只有「单表、无 WHERE / JOIN / GROUP BY / HAVING / ORDER BY / DISTINCT、
   * 投影里没有聚合或窗口函数」时，前 (offset + limit) 行正好就是最终要的前几行，
   * 可以只让存储层返回这些行，而不是把全表读回内存再切。
   *
   * 任一条不满足就返回 null，退回原来的「全表读回再加工」路径 —— 保守优先，
   * 下推错误是静默错行，比慢几十毫秒严重得多。
   */
  /**
   * #716 / #715：单表 + 单列 ORDER BY + 排序列存在有序 B-Tree 时，
   * 直接沿索引顺序产出结果行，避免对全量行做 O(n log n) 排序。
   *
   * 适用条件保守（任一不满足返回 null，调用方走通用排序）：
   *  - 单表、无 JOIN / WHERE / GROUP BY / HAVING / DISTINCT
   *  - ORDER BY 恰好一个裸列引用（不是别名 / 位置序号 / 表达式）
   *  - 投影不含聚合 / 窗口 / CASE（行集不变，仅决定顺序）
   *  - rows 与表 _rows 一一对应（无过滤，保证 B-Tree 行号可直接索引）
   *
   * NULL 行不在 B-Tree 中，按 compareSqlValues 口径（ASC 在前、DESC 在后）
   * 单独拼接。带 LIMIT 时只物化 offset..offset+limit 区间并返回 sliced=true，
   * 调用方不得再次切片。
   */
  _btreeOrderRows(statement, rows) {
    const from = statement && statement.from;
    if (!from || !Array.isArray(from.tables) || from.tables.length !== 1) return null;
    if (Array.isArray(from.joins) && from.joins.length) return null;
    const item = from.tables[0];
    if (!item || item.subquery || item._virtualRows) return null;
    if (statement.where || statement.groupBy || statement.having || statement.distinct) return null;
    if (!Array.isArray(statement.orderBy) || statement.orderBy.length !== 1) return null;
    const cols = statement.columns || [];
    if (cols.some(c => c && (c.aggregate || c.over || (c.scalar && c.scalar.over) || c.caseExpr))) return null;
    const ord = statement.orderBy[0];
    let colName = null;
    if (typeof ord.column === 'string') colName = ord.column;
    else if (ord.column && ord.column.type === 'column' && !ord.column.table) colName = ord.column.name;
    if (!colName) return null;
    const tbl = this.engine && this.engine._tables ? this.engine._tables[item.table] : null;
    if (!tbl || !tbl._btrees || !tbl._btrees[colName] || !Array.isArray(tbl._rows)) return null;
    // 行集必须与表行一一对应（WHERE 已在上面排除，这里再兜一层防御；
    // 软删除过滤同样会让长度不等，直接回退通用路径）
    if (rows.length !== tbl._rows.length) return null;
    const def = tbl._schema && tbl._schema[colName];
    if (!def) return null;
    const ty = String(def.type || '').toLowerCase();
    const comparable = ty === '' || [
      'integer', 'int', 'number', 'real', 'float', 'double', 'decimal',
      'text', 'varchar', 'char', 'string', 'date', 'datetime', 'timestamp', 'time',
      'boolean', 'bool',
    ].includes(ty);
    if (!comparable) return null;
    const tree = tbl._btrees[colName];
    if (!tree || typeof tree.entries !== 'function') return null;

    const n = rows.length;
    const seen = new Uint8Array(n);
    const indexed = [];
    for (const e of tree.entries()) {          // 升序
      const vals = e.value;
      // 同值内按行号升序，与稳定排序（Array#sort 对同值保留输入序）一致。
      // 绝大多数情况下 _addToIndexes 的追加顺序已是升序，仅乱序时才复制排序。
      let sorted = true;
      for (let k = 1; k < vals.length; k++) { if (vals[k - 1] > vals[k]) { sorted = false; break; } }
      const vv = sorted ? vals : vals.slice().sort((a, b) => a - b);
      for (const idx of vv) {
        if (idx >= 0 && idx < n && !seen[idx]) { seen[idx] = 1; indexed.push(idx); }
      }
    }
    const nullRows = [];
    for (let i = 0; i < n; i++) if (!seen[i]) nullRows.push(i);

    const desc = String(ord.dir || 'asc').toLowerCase() === 'desc';
    const order = [];
    if (!desc) {
      for (const i of nullRows) order.push(i);          // ASC：NULL 在前
      for (const i of indexed) order.push(i);
    } else {
      for (let k = indexed.length - 1; k >= 0; k--) order.push(indexed[k]); // DESC：NULL 在后
      for (const i of nullRows) order.push(i);
    }

    if (typeof statement.limit === 'number' && statement.limit >= 0) {
      const start = Number(statement.offset) || 0;
      const end = Math.min(order.length, start + statement.limit);
      const out = [];
      for (let j = start; j < end; j++) out.push(rows[order[j]]);
      return { rows: out, sliced: true };
    }
    return { rows: order.map(i => rows[i]), sliced: false };
  }

  _pushdownLimitCap(statement) {
    if (!statement || typeof statement.limit !== 'number') return null;
    if (statement.limit <= 0) return null;      // find(limit:0) 会返回全表，不能这么传
    if (statement.where || statement.groupBy || statement.having || statement.orderBy) return null;
    if (statement.distinct) return null;
    const from = statement.from;
    if (!from || !Array.isArray(from.tables) || from.tables.length !== 1) return null;
    if (Array.isArray(from.joins) && from.joins.length) return null;
    const t = from.tables[0];
    if (!t || t.subquery || t._virtualRows) return null;
    const cols = statement.columns || [];
    if (cols.some(c => c && (c.aggregate || c.over || (c.scalar && c.scalar.over)))) return null;
    const cap = statement.limit + (Number(statement.offset) || 0);
    return Number.isFinite(cap) && cap > 0 ? cap : null;
  }

  /**
   * 纯聚合的列存向量化快路径（JS 版「按列扫」）。
   *
   * 适用：单表、已转列存、无 WHERE / JOIN / GROUP BY / HAVING / DISTINCT /
   * LIMIT，投影全部是 COUNT / SUM / AVG / MIN / MAX。命中时**完全不构造行对象**，
   * 直接遍历列数组 —— 10 万行 SUM 从 ~27ms 降到扫一个数字数组。
   *
   * 返回 null 表示不适用（调用方走通用路径）。遇到 BigInt 值也返回 null，
   * 避免与 number 混算丢精度。
   */
  _columnarAggregate(statement) {
    const from = statement.from;
    if (!from || !Array.isArray(from.tables) || from.tables.length !== 1) return null;
    if (Array.isArray(from.joins) && from.joins.length) return null;
    // FILTER (WHERE …) 列存快路径不支持条件过滤，退回通用行路径。
    if ((statement.columns || []).some(c => c && c.filter)) return null;
    const t = from.tables[0];
    if (!t || !t.table) return null;
    const tbl = this.engine && this.engine._tables ? this.engine._tables[t.table] : null;
    if (!tbl || typeof tbl.isColumnar !== 'function' || !tbl.isColumnar()) return null;
    // 扫描逻辑在 lib/columnar_fast.js（纯函数、可单测）。返回 null 表示不适用
    // （含 BigInt / 非简单列 / OR、LIKE 等），由调用方走通用行路径。
    const r = require('./columnar_fast').aggregate(statement, tbl._columnar);
    return r ? { ok: true, columns: r.columns, rows: r.rows, raw: r.rows } : null;
  }

  /** 单列 GROUP BY 的列存快路径（委派给 lib/columnar_fast.js）。 */
  _columnarGroupBy(statement) {
    if (!statement.groupBy) return null;
    const from = statement.from;
    if (!from || !Array.isArray(from.tables) || from.tables.length !== 1) return null;
    if (Array.isArray(from.joins) && from.joins.length) return null;
    const t = from.tables[0];
    if (!t || !t.table) return null;
    const tbl = this.engine && this.engine._tables ? this.engine._tables[t.table] : null;
    if (!tbl || typeof tbl.isColumnar !== 'function' || !tbl.isColumnar()) return null;
    const r = require('./columnar_fast').groupBy(statement, tbl._columnar);
    return r ? { ok: true, columns: r.columns, rows: r.rows, raw: r.rows } : null;
  }

  /**
   * 从投影列表里提取「简单列引用」的列名。
   * 含任何表达式 / 聚合 / 窗口 / 字面量就返回 null（走通用路径）；`SELECT *` 返回 '*'。
   */
  _columnarColumns(statement) {
    const cols = statement.columns || [];
    if (cols.length === 1 && cols[0] && cols[0].expr === '*') return '*';
    const names = [];
    for (const c of cols) {
      if (!c || c.aggregate || c.over || c.caseExpr || c.literal !== undefined) return null;
      if (!c.scalar || c.scalar.type !== 'column' || !c.scalar.name) return null;
      names.push(c.scalar.name);
    }
    return names.length ? names : null;
  }

  async _readTable(table, statement, alias) {
    // DUAL 为单行虚拟表：返回一条空行，列解析正常进行，不触达存储引擎。
    if (String(table).toUpperCase() === 'DUAL') {
      return { schema: {}, rows: [{}] };
    }
    const schema = await this._getSchema(table);

    // ---- 列存快路径 ----
    // 表已转列存、且本次读取不需要过滤 / 排序 / 分组 / 去重时，直接按列取值：
    // 跳过未选中的列，也避开 find() 对整行对象的全量克隆（10 万行就是 10 万个
    // `{...r}`）。若注册了 find hooks 则不启用 —— 否则 beforeFind / afterFind
    // 会静默不触发，属于行为不一致。
    const tblObj = this.engine && this.engine._tables ? this.engine._tables[table] : null;
    if (tblObj && typeof tblObj.isColumnar === 'function' && tblObj.isColumnar()
      && statement && !statement.where && !statement.groupBy
      && !statement.having && !statement.distinct
      // ORDER BY 只放行「单键 + 带 LIMIT」：这时只需排索引数组取前 K 行，
      // 不必把 10 万行都物化成对象。无 LIMIT 的全量排序仍走通用路径。
      && (!statement.orderBy || (statement.orderBy.length === 1 && statement.limit != null))) {
      const hooks = this.engine._hooks;
      const hasFindHooks = !!(hooks && (
        (Array.isArray(hooks.beforeFind) && hooks.beforeFind.length) ||
        (Array.isArray(hooks.afterFind) && hooks.afterFind.length)));
      const wanted = hasFindHooks ? null : this._columnarColumns(statement);
      if (wanted) {
        const data = tblObj._columnar;
        let names = wanted === '*' ? data.names : wanted;
        // ORDER BY 的列可能不在投影里（SELECT id FROM t ORDER BY age）。
        // 行里必须带上它，否则后续 _validateColumnRefs 报 no such column，
        // 排序也无从取值。多带的这一列在最终投影时会被忽略。
        const ordStmt = statement.orderBy && statement.orderBy[0];
        if (ordStmt) {
          const kn = typeof ordStmt.column === 'string'
            ? ordStmt.column
            : (ordStmt.column && ordStmt.column.type === 'column' ? ordStmt.column.name : null);
          if (kn && !names.includes(kn)) names = names.concat(kn);
        }
        const arrays = names.map(c => data.cols.get(c));
        if (arrays.every(Array.isArray)) {
          // ORDER BY + LIMIT：只排索引数组、物化前 K 行，避免把 10 万行都建成
          // 对象再排序。同值用原始下标决胜，等价于 Array.prototype.sort 的稳定
          // 语义，所以结果与「全排序后切前 K 行」完全一致（后续 executeSelect
          // 仍会再排一次并切片，得到的就是正确的那几行）。
          const ord = statement.orderBy && statement.orderBy[0];
          if (ord) {
            const keyName = typeof ord.column === 'string'
              ? ord.column
              : (ord.column && ord.column.type === 'column' ? ord.column.name : null);
            const keyArr = keyName ? data.cols.get(keyName) : null;
            if (keyArr) {
              const total = data.rowCount;
              const idx = new Array(total);
              for (let i = 0; i < total; i++) idx[i] = i;
              const dir = ord.dir === 'desc' ? -1 : 1;
              idx.sort((a, b) => {
                const av = keyArr[a], bv = keyArr[b];
                if (av === bv) return a - b;
                if (av === null || av === undefined) return -1 * dir;
                if (bv === null || bv === undefined) return 1 * dir;
                const d = (typeof av === 'number' && typeof bv === 'number')
                  ? (av < bv ? -1 : 1)
                  : (String(av) < String(bv) ? -1 : 1);
                return d * dir;
              });
              const off = Number(statement.offset) || 0;
              const k = Math.min(total, off + Number(statement.limit));
              const out = new Array(k);
              for (let j = 0; j < k; j++) {
                const i = idx[j];
                const o = {};
                for (let t = 0; t < names.length; t++) o[names[t]] = arrays[t][i];
                out[j] = o;
              }
              if (typeof this.engine._touchTable === 'function') this.engine._touchTable(table);
              return { schema, rows: out };
            }
          }
          const capC = this._pushdownLimitCap(statement);
          const n = capC == null ? data.rowCount : Math.min(capC, data.rowCount);
          const out = new Array(n);
          for (let i = 0; i < n; i++) {
            const o = {};
            for (let j = 0; j < names.length; j++) o[names[j]] = arrays[j][i];
            out[i] = o;
          }
          if (typeof this.engine._touchTable === 'function') this.engine._touchTable(table);
          return { schema, rows: out };
        }
      }
    }
    // 有可下推的等值条件时交给存储层走索引；没有则维持原来的全表读取
    const allFilters = statement ? this._pushdownEqualities(statement) : {};
    // 只保留属于当前表的条件：
    // - 带表限定的条件（如 "o.amount"）：检查表名/别名是否匹配
    // - 不带表限定的条件（如 "amount"）：检查当前表的 schema 是否包含该列
    const filter = {};
    // 字符串列默认 collation 为 CI（大小写不敏感），而存储层 find 的等值
    // 过滤是严格比较（CS）。字符串等值若下推会被 CS 预筛，绕过 evaluateExpr 的
    // ciEq，导致 `code = 'abc'` 匹配不到 'ABC'。所以：
    // - blob/clob/json/object/array 永远不下推；
    // - 字符串/文本列仅在引擎声明 `_supportsCiIndex`（JS Table 哈希索引按 CI 收集
    //   候选桶，见 table.js `_ciIndexLookup`）时下推；WASM 绑定为 CS 预筛，仍留在
    //   evaluateExpr 按 CI 求值；数值/布尔始终下推走索引。
    // - #731 C/03：日期/时间列（TIMESTAMP 存 epoch 秒、DATE/DATETIME 存墙上串）与
    //   日期字面量比较需先做日期→epoch 对齐，存储层严格比较无法处理，同样不下推。
    const ciIndexSafe = !!(this.engine && this.engine._supportsCiIndex === true);
    const isNonPushdownCol = (d) => {
      const t = String((d && d.type) || '').toLowerCase();
      if (t === 'blob' || t === 'clob' || t === 'json' || t === 'object' || t === 'array') return true;
      if (t === 'date' || t === 'datetime' || t === 'timestamp' || t === 'time') return true;
      if (t === 'text' || t === 'varchar' || t === 'char' || t === 'string') return !ciIndexSafe;
      return false;
    };
    // #715：范围谓词（$gt/$gte/$lt/$lte/$between）的值也要按列类型归一，
    // 否则 '5' 与 5 的索引范围比较会漏行。对象形态逐字段归一。
    const coerceFilterVal = (v, def) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const o = {};
        for (const [k, vv] of Object.entries(v)) {
          o[k] = Array.isArray(vv) ? vv.map(x => this._coerceValue(x, def)) : this._coerceValue(vv, def);
        }
        return o;
      }
      return this._coerceValue(v, def);
    };
    for (const [key, val] of Object.entries(allFilters)) {
      if (key.includes('.')) {
        // 带表限定：检查是否匹配当前表的别名或表名
        const tablePart = key.slice(0, key.lastIndexOf('.'));
        if (tablePart === alias || tablePart === table) {
          const colPart = key.slice(key.lastIndexOf('.') + 1);
          if (schema[colPart] && !isNonPushdownCol(schema[colPart])) filter[colPart] = coerceFilterVal(val, schema[colPart]);
        }
      } else {
        // 不带表限定：只下推到持有该列的表
        if (schema[key] && !isNonPushdownCol(schema[key])) filter[key] = coerceFilterVal(val, schema[key]);
      }
    }
    const useIndex = Object.keys(filter).length > 0 &&
      (typeof this.engine.exists === 'function' || typeof this.engine.find === 'function');
    // LIMIT 下推：单表 + 无过滤/排序/分组时，前 (offset+limit) 行就是最终结果。
    // 10 万行表上 `SELECT * FROM t LIMIT 10` 从 ~19ms（扫全表）降到 ~1ms。
    const cap = this._pushdownLimitCap(statement);
    const fetchLimit = cap == null ? 1e9 : cap;
    const rows = useIndex
      ? (await this.engine.find(table, filter, { limit: fetchLimit, offset: 0, _sqlCi: true })).map(r => normalizeRow(r, schema))
      : (await this.engine.find(table, {}, { limit: fetchLimit, offset: 0 })).map(r => normalizeRow(r, schema));
    return { schema, rows };
  }

  // 执行子查询节点；withNode 存在时（派生表/子查询内嵌 CTE）先物化 CTE 再跑内层 SELECT。
  async _runSubquery(subquery, withNode) {
    if (withNode) return await this.execute(withNode);
    return await this.executeSelect(subquery);
  }

  // VALUES 行构造器派生表：把常量行求值成对象行集，再挂成 subquery._virtualSource，复用派生表路径。
  async _evalValuesSource(item) {
    const vs = item.values;
    const width = vs.width || Math.max(0, ...vs.rows.map(r => r.length));
    const colNames = item.columnNames || Array.from({ length: width }, (_, i) => 'column' + (i + 1));
    const rows = [];
    for (const r of vs.rows) {
      const obj = {};
      for (let i = 0; i < width; i++) {
        const node = r[i];
        if (node == null) { obj[colNames[i]] = null; continue; }
        if (node.type === 'subquery') await this._evalCorrelated(node, {});
        else await this._materialize(node);
        obj[colNames[i]] = resolveOperand(node, {}, this.ctx);
      }
      rows.push(obj);
    }
    item.subquery = { type: 'select', columns: colNames.map(c => ({ expr: c, alias: c })), _virtualSource: rows };
    delete item.values;
    return { rows, columns: colNames };
  }

  async _execFromItem(item) {
    if (item.values) {
      const v = await this._evalValuesSource(item);
      return { schema: null, rows: v.rows.map(r => Object.assign({}, r)) };
    }
    if (item.subquery) {
      // 递归 CTE 物化出来的派生表：直接携带行数据
      if (item.subquery._virtualSource) {
        return { schema: null, rows: item.subquery._virtualSource.map(r => Object.assign({}, r)) };
      }
      const res = await this._runSubquery(item.subquery, item.with);
      return { schema: null, rows: res.rows.map(r => Object.assign({}, r)) };
    }
    // 递归 CTE 迭代用：把已累积的行当作一张临时表
    // （否则 FROM 会去找真实表，报 no such table / no such column）
    if (item._virtualRows) {
      return { schema: null, rows: item._virtualRows.map(r => Object.assign({}, r)) };
    }
    return this._readTable(item.table, item._stmt, item.alias || item.table);
  }

  // audit16 A-08：DDL 阶段校验外键引用的父表/父列存在，不允许建出悬空外键。
  _validateForeignKeys(tableName, schema) {
    if (!schema) return;
    const eng = this.engine;
    for (const [col, def] of Object.entries(schema)) {
      if (col.startsWith('__') || !def) continue;
      const fkDefs = Array.isArray(def.foreignKeys) && def.foreignKeys.length
        ? def.foreignKeys
        : (def.foreignKey ? [def.foreignKey] : []);
      for (const fk of fkDefs) {
      let refTable = null;
      const selfRef = String(fk.table).toLowerCase() === String(tableName).toLowerCase();
      if (selfRef) {
        refTable = { _schema: schema };
      } else {
        refTable = eng._tables ? eng._tables[fk.table] : null;
        if (!refTable && typeof eng._ensureTable === 'function') {
          try { refTable = eng._ensureTable(fk.table); } catch (e) { refTable = null; }
        }
      }
      if (!refTable) throw createError('ER_FOREIGN_KEY_NO_TABLE', fk.table);
      const refSchema = refTable._schema || (eng._schemas && eng._schemas[fk.table]) || {};
      if (fk.field && !(fk.field in refSchema)) {
        throw createError('ER_BAD_FIELD_ERROR', fk.field, `referenced table '${fk.table}'`);
      }
      // audit21 S1-08：被引用列必须是父表主键或唯一索引（含复合唯一组）的一部分，
      // 普通非唯一列不能作为外键引用目标，否则按 1215 拒绝。
      if (fk.field) {
        const refDef = refSchema[fk.field];
        const refCol = String(fk.field).toLowerCase();
        const pk = !!(refDef && (refDef.primaryKey || refDef.primary));
        const uniq = !!(refDef && refDef.unique);
        let inUniqueGroup = false;
        const groups = refTable._uniqueIndexes || refSchema.__uniqueGroups__ || [];
        for (const g of groups || []) {
          const cols = (g && g.columns) || g;
          if (Array.isArray(cols) && cols.map(c => String(c).toLowerCase()).includes(refCol)) { inUniqueGroup = true; break; }
        }
        if (!pk && !uniq && !inUniqueGroup) {
          throw createError('ER_FOREIGN_KEY_NO_TABLE', fk.table);
        }
      }
      }
    }
  }

  async _schemaOf(table) {
    // 先查基表；未命中再按视图 AST 投影列构造 schema（视图自省路径）。
    if (this.engine.getTableSchema) {
      try {
        const s = await this.engine.getTableSchema(table);
        if (s && Object.keys(s).length) return s;
      } catch (_) { /* 缺失表按无 schema 自省，不中断目录枚举 */ }
    }
    const direct = (this.engine._schemas ? this.engine._schemas[table] : null);
    if (direct && Object.keys(direct).length) return direct;
    const viewSchema = this._viewSchemaOf(table, this.engine);
    return viewSchema || null;
  }

  // A23-S1-15：按视图 AST 投影列构造一个只读 schema 视图（供 SHOW COLUMNS / DESCRIBE / SHOW INDEX）。
  _viewSchemaOf(name, engine) {
    const views = (engine || this.engine) && (engine || this.engine)._views;
    if (!views) return null;
    const v = views[String(name).toLowerCase()];
    if (!v) return null;
    const schema = {};
    for (const col of this._viewColumnNames(v, engine || this.engine)) {
      schema[col] = { type: 'string', rawType: 'varchar', required: false };
    }
    return Object.keys(schema).length ? schema : null;
  }

  // 解析视图投影列名：显式列名清单 > 别名 > 裸列名 > 标量表达式回退名；
  // 遇到 `*` 沿视图依赖展开到基表/上游视图列。
  _viewColumnNames(v, engine) {
    const sel = v && v.select;
    if (!sel || !Array.isArray(sel.columns)) return (v.columns || []).slice();
    if (Array.isArray(v.columns) && v.columns.length) return v.columns.slice();
    const names = [];
    for (const c of sel.columns) {
      if (!c) continue;
      if (c.alias) { names.push(c.alias); continue; }
      if (c.expr === '*' || (c.expr === null && c.scalar && c.scalar.type === 'star')) {
        for (const n of this._expandStarColumns(sel.from, engine)) names.push(n);
        continue;
      }
      if (typeof c.expr === 'string') { names.push(c.expr); continue; }
      if (c.expr && c.expr.name) { names.push(c.expr.name); continue; }
      if (c.column) { names.push(typeof c.column === 'string' ? c.column : c.column.name); continue; }
      const text = this._scalarExpressionText(c.scalar);
      names.push(text || ('expr' + (names.length + 1)));
    }
    return names.filter(Boolean);
  }

  // 把 SELECT * 的星号展开为 FROM 子句引用的基表/上游视图列清单。
  _expandStarColumns(from, engine) {
    const out = [];
    if (!from) return out;
    const eng = engine || this.engine;
    const tables = from.tables || [];
    for (const t of tables) {
      if (!t || t.subquery) continue;
      const ref = String(t.table || '').toLowerCase();
      if (!ref) continue;
      const views = eng && eng._views;
      if (views && views[ref]) {
        for (const n of this._viewColumnNames(views[ref], eng)) out.push(n);
      } else {
        const s = this._infoSchemaTableSchema(eng, ref);
        for (const col of Object.keys(s || {})) {
          if (!col.startsWith('__')) out.push(col);
        }
      }
    }
    return out;
  }

  // 标量表达式的回退文本（无别名表达式列的目录列名）；无法序列化时返回 null。
  _scalarExpressionText(node) {
    if (!node || typeof node !== 'object') return null;
    switch (node.type) {
      case 'column': return node.name || null;
      case 'value': case 'literal': return String(node.value !== undefined ? node.value : '');
      case 'arith': {
        const l = this._scalarExpressionText(node.left);
        const r = this._scalarExpressionText(node.right);
        if (l == null || r == null) return null;
        return `${l}${node.op}${r}`;
      }
      case 'function': case 'fn': {
        const args = (node.args || []).map(a => this._scalarExpressionText(a)).filter(Boolean);
        return args.length ? `${node.name}(${args.join(',')})` : null;
      }
      default: return null;
    }
  }

  // A23-S1-02：捕获 ALTER 执行前的表状态（schema/行/默认值/约束/索引登记/自增计数）。
  _alterTableSnapshot(table) {
    const cloneDef = (def) => {
      if (!def || typeof def !== 'object') return def;
      const out = {};
      for (const k of Object.keys(def)) {
        const v = def[k];
        if (typeof v === 'function') out[k] = v;
        else if (Array.isArray(v)) out[k] = v.slice();
        else if (v && typeof v === 'object') out[k] = v;
        else out[k] = v;
      }
      return out;
    };
    let rows = [];
    try { rows = JSON.parse(JSON.stringify(table._rows || [])); } catch (_) { rows = (table._rows || []).slice(); }
    return {
      schema: Object.fromEntries(Object.entries(table._schema || {}).map(([k, d]) => [k, cloneDef(d)])),
      rows,
      defaults: Object.assign({}, table._defaults),
      checkConstraints: (table._checkConstraints || []).slice(),
      uniqueIndexes: (table._uniqueIndexes || []).slice(),
      foreignKeys: (table._foreignKeys || []).slice(),
      primaryKeys: (table._primaryKeys || []).slice(),
      primaryKey: table._primaryKey,
      autoIncrement: table._autoIncrement,
      autoIncrementField: table._autoIncrementField,
      autoIncrementFields: (table._autoIncrementFields || []).slice(),
      autoIncrementCounters: Object.assign({}, table._autoIncrementCounters),
      indexKeys: Object.keys(table._indexes || {}),
      btreeKeys: Object.keys(table._btrees || {}),
    };
  }

  // A23-S1-02：把表状态恢复到 ALTER 前快照，再重建派生缓存（主键索引/BTree/列缓存）。
  _restoreAlterTableSnapshot(table, snap) {
    if (!table || !snap) return;
    const schema = {};
    for (const [k, def] of Object.entries(snap.schema)) schema[k] = def;
    table._schema = schema;
    table._rows = snap.rows;
    table._defaults = Object.assign({}, snap.defaults);
    table._checkConstraints = snap.checkConstraints.slice();
    table._uniqueIndexes = snap.uniqueIndexes.slice();
    table._foreignKeys = snap.foreignKeys.map(f => Object.assign({}, f));
    if (Array.isArray(table._primaryKeys)) table._primaryKeys = snap.primaryKeys.slice();
    table._primaryKey = snap.primaryKey;
    table._autoIncrement = snap.autoIncrement;
    table._autoIncrementField = snap.autoIncrementField;
    table._autoIncrementFields = snap.autoIncrementFields.slice();
    table._autoIncrementCounters = Object.assign({}, snap.autoIncrementCounters);
    // 清掉本次 ALTER 新建的物理索引，保留快照前已存在的索引对象。
    for (const k of Object.keys(table._indexes || {})) {
      if (!snap.indexKeys.includes(k)) delete table._indexes[k];
    }
    for (const k of Object.keys(table._btrees || {})) {
      if (!snap.btreeKeys.includes(k)) delete table._btrees[k];
    }
  }

  // audit12 C/09：schema → 列名小写归一的映射，供 WHERE 比较按列排序规则判敏感。
  _schemaToMap(schema) {
    const map = {};
    if (schema && typeof schema === 'object') {
      for (const [k, def] of Object.entries(schema)) map[k.toLowerCase()] = def;
    }
    return map;
  }

  _infoSchemaColumns(view) {
    const pg = !!(this.ctx && this.ctx.dialect === 'pg');
    const defs = {
      // A21-S5-12：PG 方言 information_schema.tables 只通告标准列，不泄漏 ENGINE/ROW_FORMAT/...
      'tables': pg
        ? ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'SELF_REFERENCING_COLUMN_NAME', 'REFERENCE_GENERATION', 'USER_DEFINED_TYPE_CATALOG', 'USER_DEFINED_TYPE_SCHEMA', 'USER_DEFINED_TYPE_NAME', 'IS_INSERTABLE_INTO']
        : ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'ENGINE', 'VERSION', 'ROW_FORMAT', 'TABLE_ROWS', 'AVG_ROW_LENGTH', 'DATA_LENGTH', 'MAX_DATA_LENGTH', 'INDEX_LENGTH', 'DATA_FREE', 'AUTO_INCREMENT', 'CREATE_TIME', 'UPDATE_TIME', 'CHECK_TIME', 'TABLE_COLLATION', 'CHECKSUM', 'CREATE_OPTIONS', 'TABLE_COMMENT'],
      'columns': ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'COLUMN_NAME', 'ORDINAL_POSITION', 'COLUMN_DEFAULT', 'IS_NULLABLE', 'DATA_TYPE', 'CHARACTER_MAXIMUM_LENGTH', 'CHARACTER_OCTET_LENGTH', 'NUMERIC_PRECISION', 'NUMERIC_SCALE', 'DATETIME_PRECISION', 'CHARACTER_SET_NAME', 'COLLATION_NAME', 'COLUMN_TYPE', 'COLUMN_KEY', 'EXTRA', 'PRIVILEGES', 'COLUMN_COMMENT', 'GENERATION_EXPRESSION'],
      'schemata': ['CATALOG_NAME', 'SCHEMA_NAME', 'DEFAULT_CHARACTER_SET_NAME', 'DEFAULT_COLLATION_NAME', 'SQL_PATH', 'DEFAULT_ENCRYPTION'],
      'statistics': ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'NON_UNIQUE', 'INDEX_SCHEMA', 'INDEX_NAME', 'SEQ_IN_INDEX', 'COLUMN_NAME', 'COLLATION', 'CARDINALITY', 'SUB_PART', 'PACKED', 'NULLABLE', 'INDEX_TYPE', 'COMMENT', 'INDEX_COMMENT'],
      'key_column_usage': ['CONSTRAINT_CATALOG', 'CONSTRAINT_SCHEMA', 'CONSTRAINT_NAME', 'TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'COLUMN_NAME', 'ORDINAL_POSITION', 'POSITION_IN_UNIQUE_CONSTRAINT', 'REFERENCED_TABLE_SCHEMA', 'REFERENCED_TABLE_NAME', 'REFERENCED_COLUMN_NAME'],
      'referential_constraints': ['CONSTRAINT_CATALOG', 'CONSTRAINT_SCHEMA', 'CONSTRAINT_NAME', 'UNIQUE_CONSTRAINT_CATALOG', 'UNIQUE_CONSTRAINT_SCHEMA', 'UNIQUE_CONSTRAINT_NAME', 'MATCH_OPTION', 'UPDATE_RULE', 'DELETE_RULE', 'TABLE_NAME', 'REFERENCED_TABLE_NAME'],
      'table_constraints': ['CONSTRAINT_CATALOG', 'CONSTRAINT_SCHEMA', 'CONSTRAINT_NAME', 'TABLE_SCHEMA', 'TABLE_NAME', 'CONSTRAINT_TYPE'],
      'views': ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'VIEW_DEFINITION', 'CHECK_OPTION', 'SECURITY_TYPE'],
    };
    return defs[view] || ['COLUMN_NAME'];
  }

  _infoSchemaType(def, pg) {
    const t = String(def.type || '').toLowerCase();
    if (pg) {
      // U4-02：PG 口径 information_schema.columns.data_type 用 PG 类型名
      const raw = String((def && (def.rawType || def.intType)) || '').toLowerCase();
      if (t === 'bigint' || def.intType === 'bigint' || raw === 'bigint' || raw === 'bigserial') return 'int8';
      if (raw === 'smallint') return 'int2';
      if (t === 'integer' || t === 'int' || raw === 'serial' || raw === 'int' || raw === 'integer') return 'int4';
      if (t === 'decimal' || t === 'numeric' || raw === 'numeric' || raw === 'decimal' || (def && def.numericType === 'numeric')) return 'numeric';
      if (t === 'number' || t === 'float' || t === 'double' || t === 'real') {
        return (raw === 'real' || raw === 'float4') ? 'float4' : 'float8';
      }
      if (t === 'boolean' || t === 'bool') return 'bool';
      if (t === 'json' || raw === 'json' || raw === 'jsonb') return 'jsonb';
      if (t === 'date') return 'date';
      if (t === 'datetime' || t === 'timestamp' || raw === 'timestamptz') return raw === 'timestamptz' ? 'timestamp with time zone' : 'timestamp';
      if (t === 'time') return 'time';
      if (t === 'blob' || t === 'binary') return 'bytea';
      if (t === 'string' || t === 'text' || t === 'varchar' || t === 'char' || t === 'tinytext' || t === 'mediumtext' || t === 'longtext') return 'text';
      if (t === 'uuid') return 'uuid';
      if (t === 'enum') return 'text';
      return t || 'text';
    }
    const m = { int: 'int', integer: 'int', smallint: 'smallint', mediumint: 'mediumint', bigint: 'bigint', tinyint: 'tinyint', string: 'varchar', varchar: 'varchar', char: 'char', text: 'text', tinytext: 'tinytext', mediumtext: 'mediumtext', longtext: 'longtext', blob: 'blob', float: 'float', double: 'double', real: 'double', decimal: 'decimal', numeric: 'decimal', boolean: 'tinyint', bool: 'tinyint', date: 'date', datetime: 'datetime', timestamp: 'timestamp', time: 'time', year: 'year', json: 'json', enum: 'enum', uuid: 'varchar', binary: 'varbinary' };
    return m[t] || t || 'varchar';
  }

  async _infoSchemaEngines() {
    // information_schema 是服务端全局视图：协议层 provider 枚举所有可见库；
    // 内嵌单引擎调用没有 provider 时只回当前引擎。
    const provider = this.ctx && this.ctx.infoSchemaProvider;
    const sessionDb = this.ctx && this.ctx.session && this.ctx.session.currentDb;
    if (provider && typeof provider.listDatabases === 'function') {
      const names = await provider.listDatabases();
      const out = [];
      for (const name of names) {
        try {
          const engine = await provider.getDatabase(name);
          if (engine) out.push({ schema: name, engine });
        } catch (_) { /* 不可见/损坏的库跳过 */ }
      }
      return out;
    }
    return [{ schema: sessionDb || 'default', engine: this.engine }];
  }

  _infoSchemaTableNames(engine) {
    // __meta__ 是框架内部迁移记账表，不进入用户侧 information_schema 表清单。
    const internal = '__meta__';
    if (engine._tableNames) return Array.from(engine._tableNames).filter(t => t !== internal);
    if (typeof engine.getTables === 'function') return engine.getTables();
    return engine.tables ? engine.tables() : [];
  }

  _infoSchemaTableSchema(engine, name) {
    if (engine.getTableSchema) {
      try {
        const s = engine.getTableSchema(name);
        if (s && Object.keys(s).length) return s;
      } catch (_) { /* 缺失表按空 schema 自省 */ }
    }
    return (engine._schemas ? engine._schemas[name] : null) || {};
  }

  // A23-S1-10：统计某列在存量行中的去重值个数（NULL/undefined 不计入基数）。
  _columnDistinctCount(table, col) {
    if (!table || !Array.isArray(table._rows)) return 0;
    const seen = new Set();
    for (const row of table._rows) {
      const v = row[col];
      if (v === undefined || v === null) continue;
      seen.add(typeof v === 'object' ? JSON.stringify(v) : v);
    }
    return seen.size;
  }

  /** 视图清单（名称 + 投影列名），供 tables/views/columns 目录自省。 */
  _infoSchemaViewEntries(engine) {
    const views = engine._views || {};
    return Object.values(views).map((v) => {
        const sel = v.select;
        let cols = this._viewColumnNames(v, engine);
        if (Array.isArray(v.columns) && v.columns.length) cols = v.columns.slice();
        return { name: v.name, cols, source: v.source || null, checkOption: v.checkOption || null };
    });
  }

  /**
   * audit15 D-03：pg_catalog 系统目录虚拟结果集。
   * pg_class 承载当前库用户表（relkind='r'），pg_namespace 提供默认 public 命名空间，
   * pg_am 提供最小访问方法目录；psql \dt / ORM 内省走 pg_class JOIN pg_namespace。
   */
  // pg_attribute 列类型 → PG 原生类型 OID（与 lib/pg_server.js pgTypeOid 口径一致）。
  _pgCatalogTypeOid(def) {
    const t = String((def && def.type) || '').toLowerCase();
    const raw = String((def && def.rawType) || '').toLowerCase();
    if (def && def.intType === 'bigint' || raw === 'bigint' || raw === 'bigserial') return 20;
    if (raw === 'smallint' || raw === 'int2') return 21;
    if (t === 'integer' || raw === 'int' || raw === 'int4' || raw === 'integer' || raw === 'serial') return 23;
    if (t === 'boolean' || t === 'bool') return 16;
    if (raw === 'bytea') return 17;
    if (raw === 'inet') return 869;
    if (raw === 'cidr') return 650;
    if (raw === 'money') return 790;
    if (raw === 'bit') return 1560;
    if (raw === 'varbit') return 1562;
    if (raw === 'xml') return 142;
    if (raw === 'point') return 600;
    if (raw === 'uuid') return 2950;
    if (t === 'date') return 1082;
    if (t === 'time') return 1083;
    if (t === 'timestamp' || t === 'datetime') return raw === 'timestamptz' ? 1184 : 1114;
    if (t === 'numeric' || def.numericType === 'numeric') return 1700;
    if (raw === 'real' || raw === 'float4') return 700;
    if (t === 'number' || raw === 'float' || raw === 'float8' || raw === 'double') return 701;
    if (t === 'json' || raw === 'json') return 114;
    if (t === 'object' || raw === 'jsonb') return 3802;
    if (raw === 'char' || raw === 'bpchar') return 1042;
    return 25;
  }

  async _pgCatalogRows(view) {
    const v = String(view || '').toLowerCase();
    if (v === 'pg_namespace') {
      return [{ oid: 1, nspname: 'public' }];
    }
    if (v === 'pg_am') {
      return [{ oid: 1, amname: 'heap' }, { oid: 2, amname: 'btree' }];
    }
    // pg_class 与 pg_attribute 共用同一套表 OID 编号，保证 attrelid 能 JOIN 回 pg_class。
    const engines = await this._infoSchemaEngines();
    const classes = [];
    let oid = 1000;
    for (const { engine } of engines) {
      for (const name of this._infoSchemaTableNames(engine)) {
        const table = engine._tables ? engine._tables[name] : null;
        const reltuples = table && table._rows ? table._rows.length : 0;
        classes.push({ oid: oid++, relname: name, relnamespace: 1, relkind: 'r', reltuples, engine });
      }
    }
    if (v === 'pg_class') {
      return classes.map(({ engine, ...rest }) => rest);
    }
    if (v === 'pg_attribute') {
      const attrs = [];
      for (const cls of classes) {
        const schema = this._infoSchemaTableSchema(cls.engine, cls.relname);
        let attnum = 0;
        for (const [col, def] of Object.entries(schema)) {
          if (col.startsWith('__') || isImplicitHiddenCol(col, def)) continue;
          attnum++;
          attrs.push({
            attrelid: cls.oid,
            attname: col,
            atttypid: this._pgCatalogTypeOid(def),
            attnum,
            attnotnull: (def.required || def.autoIncrement) ? 1 : 0,
            attisdropped: false,
            attlen: 0,
            atttypmod: -1
          });
        }
      }
      return attrs;
    }
    return [];
  }

  async _infoSchemaRows(view) {
    const engines = await this._infoSchemaEngines();
    const base = { TABLE_CATALOG: 'def' };
    // U4-02：PG 客户端/ORM 按 table_schema='public' 枚举基表；内置引擎库名不外露为 schema
    const isPg = !!(this.ctx && this.ctx.dialect === 'pg');
    const outSchema = (s) => (isPg ? 'public' : s);
    if (view === 'tables' || view === 'views') {
      const out = [];
      for (const { schema, engine } of engines) {
        const baseNames = this._infoSchemaTableNames(engine);
        const viewEntries = this._infoSchemaViewEntries(engine);
        const viewNames = viewEntries.map(v => v.name);
        const viewByName = new Map(viewEntries.map(v => [String(v.name).toLowerCase(), v]));
        const names = view === 'views' ? viewNames.slice()
          : baseNames.concat(viewNames.filter(n => !baseNames.includes(n)));
        for (const name of names) {
          const isView = viewNames.includes(name);
          const viewEntry = viewByName.get(String(name).toLowerCase());
          const table = engine._tables ? engine._tables[name] : null;
          const rowCount = !isView && table && table._rows ? table._rows.length : 0;
          const row = Object.assign({}, base, {
            TABLE_SCHEMA: outSchema(schema),
            TABLE_NAME: name,
            TABLE_TYPE: isView ? 'VIEW' : 'BASE TABLE',
          });
          if (isPg) {
            // A21-S5-12：PG 方言只通告 information_schema.tables 的标准列，不泄漏
            // ENGINE/ROW_FORMAT/DATA_LENGTH/TABLE_ROWS/... 等 MySQL 专属列与 utf8mb4 排序名。
            Object.assign(row, {
              SELF_REFERENCING_COLUMN_NAME: null,
              REFERENCE_GENERATION: 'NO',
              USER_DEFINED_TYPE_CATALOG: null,
              USER_DEFINED_TYPE_SCHEMA: null,
              USER_DEFINED_TYPE_NAME: null,
              IS_INSERTABLE_INTO: isView ? 'NO' : 'YES',
            });
          } else {
            Object.assign(row, {
              ENGINE: 'JSQL',
              VERSION: 10,
              ROW_FORMAT: 'Dynamic',
              TABLE_ROWS: rowCount,
              AVG_ROW_LENGTH: 0,
              DATA_LENGTH: 0,
              MAX_DATA_LENGTH: 0,
              INDEX_LENGTH: 0,
              DATA_FREE: 0,
              AUTO_INCREMENT: table && table._autoIncrement ? table._autoIncrement : null,
              CREATE_TIME: null,
              UPDATE_TIME: null,
              CHECK_TIME: null,
              TABLE_COLLATION: 'utf8mb4_general_ci',
              CHECKSUM: null,
              CREATE_OPTIONS: '',
              TABLE_COMMENT: '',
              VIEW_DEFINITION: isView && viewEntry ? viewEntry.source : null,
              CHECK_OPTION: isView ? (viewEntry && viewEntry.checkOption ? viewEntry.checkOption : 'NONE') : null,
              SECURITY_TYPE: isView ? 'DEFINER' : null,
            });
          }
          out.push(row);
        }
      }
      return out;
    }
    if (view === 'columns') {
      const out = [];
      for (const { schema, engine } of engines) {
        const pushCol = (name, col, def) => {
          const dataType = this._infoSchemaType(def, isPg);
          const len = def.length != null ? def.length : (def.maxLength != null ? def.maxLength : null);
          const table = engine._tables ? engine._tables[name] : null;
          const fkCols = new Set((table && table._foreignKeys || []).map(f => f.field));
          const columnKey = def.primaryKey ? 'PRI' : (def.unique ? 'UNI' : (fkCols.has(col) ? 'MUL' : ''));
          out.push(Object.assign({}, base, {
            TABLE_SCHEMA: outSchema(schema),
            TABLE_NAME: name,
            COLUMN_NAME: col,
            ORDINAL_POSITION: out.filter(r => r.TABLE_NAME === name).length + 1,
            COLUMN_DEFAULT: def.default !== undefined ? def.default : null,
            IS_NULLABLE: def.required || def.autoIncrement ? 'NO' : 'YES',
            DATA_TYPE: dataType,
            CHARACTER_MAXIMUM_LENGTH: /char|text/.test(dataType) ? len : null,
            CHARACTER_OCTET_LENGTH: /char|text/.test(dataType) ? (len ? len * 4 : null) : null,
            NUMERIC_PRECISION: def.type === 'vector' && def.vectorDim != null ? def.vectorDim
              : (def.decimalPrecision != null ? def.decimalPrecision
              : (/int|decimal|float|double|numeric/.test(dataType) ? 10 : null)),
            NUMERIC_SCALE: def.decimalScale != null ? def.decimalScale
              : (/decimal|numeric/.test(dataType) ? 0 : null),
            DATETIME_PRECISION: ['datetime', 'timestamp', 'time'].includes(def.type) && def.fsp != null ? def.fsp : null,
            CHARACTER_SET_NAME: /char|text/.test(dataType) ? 'utf8mb4' : null,
            COLLATION_NAME: /char|text/.test(dataType) ? 'utf8mb4_general_ci' : null,
            COLUMN_TYPE: mysqlDisplayType(def),
            COLUMN_KEY: columnKey,
            EXTRA: def.autoIncrement ? 'auto_increment' : '',
            PRIVILEGES: 'select,insert,update,references',
            COLUMN_COMMENT: def.comment || '',
            GENERATION_EXPRESSION: '',
          }));
        };
        for (const name of this._infoSchemaTableNames(engine)) {
          const s = this._infoSchemaTableSchema(engine, name);
          for (const [col, def] of Object.entries(s)) {
            if (col.startsWith('__') || isImplicitHiddenCol(col, def)) continue;
            pushCol(name, col, def);
          }
        }
        // 视图列与基表列一样进入 columns 目录（MySQL 口径）；类型退化为通用 string。
        for (const ve of this._infoSchemaViewEntries(engine)) {
          for (const col of ve.cols) pushCol(ve.name, col, { type: 'string' });
        }
      }
      return out;
    }
    if (view === 'statistics') {
      const out = [];
      for (const { schema, engine } of engines) {
        for (const name of this._infoSchemaTableNames(engine)) {
          const s = this._infoSchemaTableSchema(engine, name);
          const tblKey = engine && engine._tables
            ? Object.keys(engine._tables).find(k => k.toLowerCase() === String(name).toLowerCase())
            : null;
          const tableObj = tblKey ? engine._tables[tblKey] : null;
          for (const idx of collectTableIndexes(engine, name, s)) {
            let seq = 0;
            for (const col of idx.columns) {
              const def = s[col] || {};
                const prefixes = idx.prefixes || {};
                // A23-S1-10：CARDINALITY 按索引列去重值计数（非 NULL），不再恒为 0 占位。
                const cardinality = this._columnDistinctCount(tableObj, col);
              out.push(Object.assign({}, base, {
                TABLE_SCHEMA: outSchema(schema),
                TABLE_NAME: name,
                NON_UNIQUE: idx.unique ? 0 : 1,
                INDEX_SCHEMA: outSchema(schema),
                INDEX_NAME: idx.name,
                SEQ_IN_INDEX: ++seq,
                COLUMN_NAME: col,
                COLLATION: 'A',
                  CARDINALITY: cardinality,
                  SUB_PART: prefixes[col] != null ? prefixes[col] : null,
                PACKED: null,
                NULLABLE: def.required || def.autoIncrement || def.primaryKey ? 'NO' : 'YES',
                INDEX_TYPE: 'BTREE',
                COMMENT: '',
                INDEX_COMMENT: '',
              }));
            }
          }
        }
      }
      return out;
    }
    if (view === 'schemata') {
      const names = [...new Set(engines.map(e => outSchema(e.schema)))];
      return names.map(schema => Object.assign({}, base, {
        SCHEMA_NAME: schema,
        CATALOG_NAME: 'def',
        DEFAULT_CHARACTER_SET_NAME: 'utf8mb4',
        DEFAULT_COLLATION_NAME: 'utf8mb4_general_ci',
        SQL_PATH: null,
        DEFAULT_ENCRYPTION: 'NO',
      }));
    }
    if (view === 'table_constraints' || view === 'key_column_usage' || view === 'referential_constraints') {
      const tc = [], kcu = [], rc = [];
      for (const { schema, engine } of engines) {
        const sch = outSchema(schema);
        for (const name of this._infoSchemaTableNames(engine)) {
          const tbl = engine._tables ? engine._tables[name] : null;
          const s = this._infoSchemaTableSchema(engine, name);
          const indexes = collectTableIndexes(engine, name, s);
          const pkEntry = indexes.find(i => i.primary);
          if (pkEntry) {
            tc.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: 'PRIMARY', TABLE_SCHEMA: sch,
              TABLE_NAME: name, CONSTRAINT_TYPE: 'PRIMARY KEY',
            }));
            pkEntry.columns.forEach((c, i) => kcu.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: 'PRIMARY', TABLE_SCHEMA: sch,
              TABLE_NAME: name, COLUMN_NAME: c, ORDINAL_POSITION: i + 1,
              POSITION_IN_UNIQUE_CONSTRAINT: null,
              REFERENCED_TABLE_SCHEMA: null, REFERENCED_TABLE_NAME: null, REFERENCED_COLUMN_NAME: null,
            })));
          }
          for (const idx of indexes) {
            if (idx.primary || !idx.unique) continue;
            tc.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: idx.name, TABLE_SCHEMA: sch,
              TABLE_NAME: name, CONSTRAINT_TYPE: 'UNIQUE',
            }));
            idx.columns.forEach((c, i) => kcu.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: idx.name, TABLE_SCHEMA: sch,
              TABLE_NAME: name, COLUMN_NAME: c, ORDINAL_POSITION: i + 1,
              POSITION_IN_UNIQUE_CONSTRAINT: null,
              REFERENCED_TABLE_SCHEMA: null, REFERENCED_TABLE_NAME: null, REFERENCED_COLUMN_NAME: null,
            })));
          }
          // CHECK 约束：表上登记的 _checkConstraints 枚举进 table_constraints / key_column_usage。
          const checkEntries = (tbl && tbl._checkConstraints) || [];
          checkEntries.forEach((ck, i) => {
            const ckName = ck.name || `chk_${name}_${ck.field || i}`;
            tc.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: ckName, TABLE_SCHEMA: sch,
              TABLE_NAME: name, CONSTRAINT_TYPE: 'CHECK',
            }));
            if (ck.field) {
              kcu.push(Object.assign({}, base, {
                CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: ckName, TABLE_SCHEMA: sch,
                TABLE_NAME: name, COLUMN_NAME: ck.field, ORDINAL_POSITION: 1,
                POSITION_IN_UNIQUE_CONSTRAINT: null,
                REFERENCED_TABLE_SCHEMA: null, REFERENCED_TABLE_NAME: null, REFERENCED_COLUMN_NAME: null,
              }));
            }
          });
          for (const fk of (tbl && tbl._foreignKeys || [])) {
            const fkName = fk.name || ('FK_' + fk.field);
            tc.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: fkName, TABLE_SCHEMA: sch,
              TABLE_NAME: name, CONSTRAINT_TYPE: 'FOREIGN KEY',
            }));
            kcu.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: fkName, TABLE_SCHEMA: sch,
              TABLE_NAME: name, COLUMN_NAME: fk.field, ORDINAL_POSITION: 1,
              POSITION_IN_UNIQUE_CONSTRAINT: null,
              REFERENCED_TABLE_SCHEMA: sch, REFERENCED_TABLE_NAME: fk.table, REFERENCED_COLUMN_NAME: fk.refField,
            }));
            // UNIQUE_CONSTRAINT_NAME 取被引用侧主键/唯一约束名：引用主键时为 PRIMARY，
            // 引用唯一键时取该唯一索引名；兜底为被引用列名。
            const parentTbl = engine._tables ? engine._tables[fk.table] : null;
            let uniqueName = fk.refField;
            if (parentTbl) {
              const pkCols = parentTbl._primaryKeys || (parentTbl._primaryKey ? [parentTbl._primaryKey] : []);
              if (pkCols.includes(fk.refField)) uniqueName = 'PRIMARY';
              else {
                const uq = (parentTbl._uniqueIndexes || []).find(u => (u.columns || []).includes(fk.refField));
                if (uq && uq.name) uniqueName = uq.name;
              }
            }
            rc.push(Object.assign({}, base, {
              CONSTRAINT_SCHEMA: sch, CONSTRAINT_NAME: fkName,
              UNIQUE_CONSTRAINT_SCHEMA: sch, UNIQUE_CONSTRAINT_NAME: uniqueName,
              MATCH_OPTION: 'NONE', UPDATE_RULE: fk.onUpdate || 'restrict', DELETE_RULE: fk.onDelete || 'restrict',
              TABLE_NAME: name, REFERENCED_TABLE_NAME: fk.table,
            }));
          }
        }
      }
      if (view === 'table_constraints') return tc;
      if (view === 'key_column_usage') return kcu;
      return rc;
    }
    return [];
  }

  /** 删除显式命名唯一索引时，同步撤销它注册的唯一约束（单列 schema.unique / 复合组）。 */
  _dropNamedUniqueConstraint(tbl, reg) {
    if (!tbl || !reg || !reg.unique) return;
    const cols = Array.isArray(reg.columns) ? reg.columns : [];
    const lowerName = reg.name ? String(reg.name).toLowerCase() : null;
    if (Array.isArray(tbl._uniqueIndexes)) {
      tbl._uniqueIndexes = tbl._uniqueIndexes.filter(u => {
        if (!u || !Array.isArray(u.columns)) return true;
        if (u.name && lowerName && String(u.name).toLowerCase() === lowerName) return false;
        // 持久化重载后的 __uniqueGroups__ 不保留显式索引名，按列清单匹配。
        if (!u.name && u.columns.length === cols.length && u.columns.every((c, i) => c === cols[i])) return false;
        return true;
      });
    }
    if (cols.length === 1 && reg.addedColumnUnique && tbl._schema && tbl._schema[cols[0]]) {
      let otherNamedUnique = false;
      for (const [k, e] of this.engine._indexRegistry || []) {
        if (lowerName && String(k).toLowerCase() === lowerName) continue;
        if (e && e.unique && String(e.table).toLowerCase() === String(tbl._name).toLowerCase()
            && Array.isArray(e.columns) && e.columns.length === 1 && e.columns[0] === cols[0]) {
          otherNamedUnique = true;
          break;
        }
      }
      const stillGrouped = (tbl._uniqueIndexes || []).some(u =>
        Array.isArray(u.columns) && u.columns.length === 1 && u.columns[0] === cols[0]);
      if (!otherNamedUnique && !stillGrouped) {
        tbl._schema[cols[0]].unique = false;
        if (typeof tbl._refreshSchemaCache === 'function') tbl._refreshSchemaCache();
        tbl._ciUniqueFields = (tbl._cachedUniqueFields || []).slice();
        tbl._ciUnique = {};
      }
    }
  }

  /** 立即把 schema/索引登记/视图变化写入持久层（事务中不提前落未提交状态）。 */
  _persistMetadata() {
    const engine = this.engine;
    if (!engine || typeof engine.save !== 'function') return;
    if (typeof engine.hasActiveTx === 'function' && engine.hasActiveTx()) return;
    try { engine.save(); } catch (_) { /* 只读/内存等场景忽略 */ }
  }

  async _rebuildTableCache(table) {
    const schema = table._schema;
    const prevAutoCounters = table._autoIncrementCounters || {};
    table._primaryKey = null;
    table._autoIncrementField = null;
    table._autoIncrementFields = [];
    table._autoIncrementCounters = {};
    table._dateFields = {};
    for (const [f, def] of Object.entries(schema)) {
      if (f === '_softDelete') continue;
      const isPk = def.primaryKey || def.primary === true;
      if (isPk && !table._primaryKey) table._primaryKey = f;
      if (def.autoIncrement) {
        table._autoIncrementField = f;
        table._autoIncrementFields.push(f);
        table._autoIncrementCounters[f] = prevAutoCounters[f] || 0;
        if (isPk) table._primaryKey = f;
      }
      if (['date', 'datetime', 'timestamp', 'time'].includes(def.type)) table._dateFields[f] = def.type;
    }
    table._cachedSchemaFields = Object.keys(schema).filter(f => f !== '_softDelete');
    table._cachedDateFields = Object.keys(table._dateFields);
    table._cachedUniqueFields = table._cachedSchemaFields.filter(f => schema[f].unique);
    table._cachedRequiredFields = table._cachedSchemaFields.filter(f => schema[f].required);
    table._pkIndex = table._primaryKey ? new Map() : null;
    table._btrees = {};
    for (const [f, def] of Object.entries(schema)) {
      if (f === '_softDelete') continue;
      if (def.primaryKey || def.unique) {
        table._btrees[f] = new (require('./btree'))(64, true);
      }
    }
    table._rows.forEach((row, idx) => {
      // 重建 _pkIndex
      if (table._pkIndex && table._primaryKey) {
        const pkVal = row[table._primaryKey];
        if (pkVal !== undefined && pkVal !== null) table._pkIndex.set(pkVal, idx);
      }
      for (const [f, tree] of Object.entries(table._btrees)) {
        const v = row[f];
        if (v !== undefined && v !== null) tree.insert(v, idx);
      }
    });
  }

  /**
   * #471：标量子查询（单值上下文）必须恰好返回 1 列。
   * MySQL 在多列时抛 ERROR 1241 (ER_OPERAND_COLUMNS)，而不是静默取首列。
   * 只用于标量取值路径；IN / EXISTS / = ANY 等多值上下文不适用（它们允许多列语义不同）。
   */
  _assertScalarSubqueryColumns(res, expr) {
    if (!res) return;
    // 行值比较上下文（元组 = 子查询）：右侧允许多列整行，不做单列断言。
    if (expr && expr.rowContext) return;
    const n = Array.isArray(res.columns)
      ? res.columns.length
      : (res.rows && res.rows[0] && Array.isArray(res.rows[0]) ? res.rows[0].length : 0);
    if (n > 1) throw createError('ER_OPERAND_COLUMNS');
  }

  // 物化表达式树中的子查询：IN (SELECT ...) -> expr.list
  async _materialize(expr) {
    if (!expr || typeof expr !== 'object') return;
    // 行值比较上下文：compare 一侧是元组、另一侧是子查询时，右侧子查询按整行返回，
    // 不走标量单列断言（(g,v) = (SELECT g,v …) 合法）。
    if (expr.type === 'compare') {
      if (expr.left && expr.left.type === 'tuple' && expr.right && expr.right.type === 'subquery') {
        expr.right.rowContext = true;
      }
      if (expr.right && expr.right.type === 'tuple' && expr.left && expr.left.type === 'subquery') {
        expr.left.rowContext = true;
      }
    }
    if (expr.type === 'in' && expr.subquery) {
      const res = await this._runSubquery(expr.subquery, expr.with);
      // 元组 IN：右操作数保留整行，供逐列字典序比较；标量 IN 仍取首列。
      const tupleL = !!(expr.operand && expr.operand.type === 'tuple');
      expr.list = res.rows.map(r => tupleL ? (Array.isArray(r) ? r : [r]) : (Array.isArray(r) ? r[0] : r));
      // 不 delete expr.subquery：相关子查询需要在逐行求值时重跑
      return;
    }
    if (expr.type === 'subquery') {
      const res = await this._runSubquery(expr.select, expr.with);
      // #471：标量子查询返回多列必须报 1241（先于 1242 检查，与 MySQL 一致）；
      // 行值比较上下文（rowContext）允许多列整行返回。
      this._assertScalarSubqueryColumns(res, expr);
      // #258：标量子查询返回多行必须报 1242，不能静默取首行
      if (res.rows.length > 1) throw createError('ER_SUBSELECT_NO_1_ROW');
      if (expr.rowContext) {
        expr._row = res.rows.length > 0 ? res.rows[0] : null;
        expr._value = expr._row && Array.isArray(expr._row) ? expr._row[0] : null;
      } else {
        expr._value = res.rows.length > 0 ? res.rows[0][0] : null;
      }
      // 不改写类型、不 delete select：保留节点以便相关场景逐行重算
      return;
    }
    if (expr.type === 'exists' && expr.select) {
      // 非相关场景（HAVING / JOIN ON）只求值一次；保留 select 以便 WHERE 里逐行关联求值
      await this._evalCorrelated(expr, null);
      return;
    }
    if (expr.type === 'quantified') {
      if (expr.select) {
        const res = await this.executeSelect(expr.select);
        // 元组量化谓词：保留整行做字典序比较；标量量化仍取首列。
        const tupleL = !!(expr.operand && expr.operand.type === 'tuple');
        expr._list = res.rows.map(r => tupleL ? (Array.isArray(r) ? r : [r]) : (Array.isArray(r) ? r[0] : r));
      } else if (expr.param) {
        // = ANY ($1)：绑定值本身是数组，展开为元素集合参与匹配
        const v = resolveOperand(expr.param, null, this.ctx);
        expr._list = Array.isArray(v) ? v : (v == null ? [] : [v]);
      } else if (expr.array) {
        const v = resolveOperand(expr.array, null, this.ctx);
        expr._list = Array.isArray(v) ? v : (v == null ? [] : [v]);
      } else if (Array.isArray(expr.list)) {
        expr._list = expr.list.map(x => (x && typeof x === 'object') ? resolveOperand(x, null, this.ctx) : x);
      }
      return;
    }
    for (const k of Object.keys(expr)) {
      if (expr[k] && typeof expr[k] === 'object') await this._materialize(expr[k]);
    }
  }

  /**
   * #182：UPDATE / DELETE 的 WHERE 过滤。
   * SELECT 路径会先物化 IN/EXISTS 子查询，再对相关子查询逐行求值；
   * 写路径此前直接用同步 evaluateExpr，子查询列表为空 → 静默 0 行。
   */
  async _filterMutationRows(statement, rows) {
    if (!statement.where) return rows;
    // audit12 C/09：目标表 schema 挂到 ctx，UPDATE/DELETE 的 WHERE 与 SELECT 同一套
    // 列排序规则敏感口径（默认无 collation 仍 CI 折叠）。
    const mSchema = this.engine.getTableSchema ? this.engine.getTableSchema(statement.table) : null;
    this.ctx = this.ctx || {};
    this.ctx.schemaMap = this._schemaToMap(mSchema);
    // 校验语句带上目标表别名（UPDATE t AS x … x.col / DELETE FROM t AS x … x.col）。
    const vStmt = { where: statement.where, table: statement.table, alias: statement.alias };
    // 与 SELECT 路径同口径：写语句视为一层，其嵌套相关子查询按 depth>1 放行外层别名前缀，
    // 避免外层限定列被列校验误判 1054。
    const prevDepth = this._selectDepth;
    this._selectDepth = Math.max(1, this._selectDepth || 0);
    try {
      // #582：UPDATE/DELETE 的 WHERE 也要做列存在性校验，不能把未知列当 undefined 静默按 FALSE 过滤
      this._validateColumnRefs(vStmt, rows);
      await this._materialize(statement.where);
      const aliases = new Set([statement.table, statement.alias].filter(Boolean).map(s => String(s).toLowerCase()));
      const subs = this._collectSubqueries(statement.where).filter(n => this._isCorrelated(n, aliases));
      if (subs.length === 0) return rows.filter(row => evaluateExpr(statement.where, row, this.ctx));
      const kept = [];
      for (const row of rows) {
        // 求值行同时带物理表名与别名前缀键，x.col 这类别名限定引用才能解析到。
        const exprRow = this._prefixRow(row, statement.table);
        if (statement.alias) Object.assign(exprRow, this._prefixRow(row, statement.alias));
        for (const node of subs) await this._evalCorrelated(node, exprRow);
        if (evaluateExpr(statement.where, exprRow, this.ctx)) kept.push(row);
      }
      return kept;
    } finally {
      this._selectDepth = prevDepth;
    }
  }

  // UPDATE/DELETE ... JOIN：把目标表行与各 JOIN 右表按 ON 条件匹配，
  // 返回 [{ base: 目标行, exprRow: 带两侧前缀的求值行 }]。
  // INNER/CROSS 未匹配行剔除；LEFT 保留未匹配左行（右端补 NULL），RIGHT 保留未匹配右行，FULL 两侧都保留。
  async _buildMutationJoinRows(statement, leftRows) {
    const leftPrefix = statement.alias || statement.table;
    const leftAliases = new Set([statement.table, statement.alias].filter(Boolean).map(s => String(s).toLowerCase()));
    const out = [];
    for (const lrow of leftRows) {
      const lPref = this._prefixRow(lrow, leftPrefix);
      let merged = [{}];
      let mergedRows = [{ [statement.table]: lrow }];
      for (const j of statement.joins) {
        const rightPrefix = j.item.alias || j.item.table;
        // audit14 D-04：USING (col) 同样构造等值 ON 条件，供 UPDATE/DELETE ... JOIN 复用。
        if (j.using && !j.on) {
          let onNode = null;
          for (const col of j.using) {
            const cond = { type: 'compare', op: '=',
              left: { type: 'column', name: leftPrefix + '.' + col },
              right: { type: 'column', name: rightPrefix + '.' + col } };
            onNode = onNode ? { type: 'and', left: onNode, right: cond } : cond;
          }
          j.on = onNode;
        }
        // ON 条件里的非相关子查询先物化；相关子查询按合并行逐行重算（否则条件恒假、静默 0 行）。
        if (j.on) await this._materialize(j.on);
        const onSubs = j.on
          ? this._collectSubqueries(j.on).filter(n => this._isCorrelated(n, leftAliases))
          : [];
        const rightAll = (await this.engine.find(j.item.table, {}, { limit: 1e9, offset: 0 }))
          .map(r => { const raw = normalizeRow(r); return { row: raw, pref: this._prefixRow(raw, rightPrefix) }; });
        const joinType = String(j.type || 'inner').toLowerCase();
        const preserveLeft = joinType === 'left' || joinType === 'full';
        const preserveRight = joinType === 'right' || joinType === 'full';
        const rightNulls = rightAll.length
          ? Object.fromEntries(Object.keys(rightAll[0].pref).map(k => [k, null]))
          : {};
        const next = [];
        const nextRows = [];
        const rightMatched = new Set();
        for (let mi = 0; mi < merged.length; mi++) {
          // audit20 S2-01：后续 JOIN 的 ON 条件可能引用先前右表（如 s.id=u.id），
          // 求值上下文必须并入已累积的先前右表列（merged[mi]），否则先前右表列
          // 解析为 undefined，等值比较恒假 → 连接集为空，UPDATE/DELETE 静默空转。
          const matched = [];
          for (let ri = 0; ri < rightAll.length; ri++) {
            const ctxRow = { ...lPref, ...merged[mi], ...rightAll[ri].pref };
            if (onSubs.length) for (const node of onSubs) await this._evalCorrelated(node, ctxRow);
            if (!j.on || evaluateExpr(j.on, ctxRow, this.ctx)) matched.push(ri);
          }
          if (matched.length === 0) {
            // 未匹配的左行：LEFT/FULL 保留，右端补 NULL 前缀行。
            if (preserveLeft) {
              next.push({ ...merged[mi], ...rightNulls });
              nextRows.push(mergedRows[mi]);
            }
            continue;
          }
          for (const ri of matched) {
            rightMatched.add(ri);
            next.push({ ...merged[mi], ...rightAll[ri].pref });
            const mr = { ...mergedRows[mi] };
            mr[j.item.table] = rightAll[ri].row;
            nextRows.push(mr);
          }
        }
        // RIGHT/FULL：未匹配的右行补左端 NULL 后加入结果集。
        if (preserveRight) {
          for (let ri = 0; ri < rightAll.length; ri++) {
            if (rightMatched.has(ri)) continue;
            next.push({ ...rightAll[ri].pref });
            nextRows.push({ [j.item.table]: rightAll[ri].row });
          }
        }
        merged = next;
        mergedRows = nextRows;
      }
      for (let mi = 0; mi < merged.length; mi++) {
        out.push({ base: lrow, exprRow: { ...lPref, ...merged[mi] }, tableRows: mergedRows[mi] });
      }
    }
    return out;
  }

  // 多表写连接路径：WHERE 过滤（物化非相关子查询 + 相关子查询逐行重算），与单表写路径同口径。
  async _filterMutationJoinMatches(statement, matches) {
    if (!statement.where) return matches;
    const prevDepth = this._selectDepth;
    this._selectDepth = Math.max(1, this._selectDepth || 0);
    try {
      this._validateColumnRefs({ where: statement.where, table: statement.table, alias: statement.alias }, matches.map(m => m.exprRow));
      await this._materialize(statement.where);
      const aliases = new Set([statement.table, statement.alias].filter(Boolean).map(s => String(s).toLowerCase()));
      const subs = this._collectSubqueries(statement.where).filter(n => this._isCorrelated(n, aliases));
      const out = [];
      for (const m of matches) {
        if (subs.length) for (const node of subs) await this._evalCorrelated(node, m.exprRow);
        if (evaluateExpr(statement.where, m.exprRow, this.ctx)) out.push(m);
      }
      return out;
    } finally {
      this._selectDepth = prevDepth;
    }
  }

  // 多表写：别名 / 表名 → 物理表名映射（左表 + 各 JOIN 右表，大小写不敏感）。
  _mutationTableMap(statement) {
    const map = {};
    const leftPhys = statement.table;
    map[(statement.alias || statement.table).toLowerCase()] = leftPhys;
    map[leftPhys.toLowerCase()] = leftPhys;
    for (const j of statement.joins || []) {
      const phys = j.item.table;
      map[(j.item.alias || j.item.table).toLowerCase()] = phys;
      map[phys.toLowerCase()] = phys;
    }
    return map;
  }

  // 物化 FROM 子查询（把子查询替换为行数组），返回 { rows, alias }
  async _materializeFrom(item) {
    if (item.values) {
      const v = await this._evalValuesSource(item);
      return { rows: v.rows.map(r => Object.assign({}, r)), alias: item.alias };
    }
    if (item.subquery) {
      const res = await this._runSubquery(item.subquery, item.with);
      const rows = res.rows.map(r => {
        if (Array.isArray(r)) {
          const obj = {};
          res.columns.forEach((c, i) => { obj[c] = r[i]; });
          return obj;
        }
        return Object.assign({}, r);
      });
      return { rows, alias: item.alias };
    }
    return null;
  }

  _prefixRow(row, prefix) {
    const out = {};
    for (const k of Object.keys(row)) {
      out[prefix + '.' + k] = row[k];
      if (out[k] === undefined) out[k] = row[k];
    }
    return out;
  }

  // A22-S13-03：CTAS / SELECT INTO 沿用源表列的类型与维度定义。
  // 行推断只能识别标量类型，向量列会被降级为 string、丢失 vectorDim 约束；
  // 这里在行推断结果之上，把 SELECT 输出列映射回源表 schema 做类型叠加。
  async _schemaOverlayFromSource(select, fallbackSchema) {
    const schema = {};
    for (const k of Object.keys(fallbackSchema || {})) schema[k] = { ...fallbackSchema[k] };
    if (!select || !this.engine || typeof this.engine.getTableSchema !== 'function') return schema;
    const tables = [];
    const from = select.from;
    if (from && Array.isArray(from.tables)) tables.push(...from.tables);
    if (from && Array.isArray(from.joins)) {
      for (const j of from.joins) {
        if (j && j.item) tables.push(j.item);
      }
    }
    const sources = [];
    for (const item of tables) {
      if (!item || item.subquery || item._virtualRows || !item.table) continue;
      let sch = null;
      try { sch = this.engine.getTableSchema(item.table); } catch (_) { sch = null; }
      if (sch) {
        sources.push({
          alias: String(item.alias || item.table).toLowerCase(),
          name: String(item.table).toLowerCase(),
          schema: sch,
        });
      }
    }
    if (!sources.length) return schema;
    for (const col of select.columns || []) {
      if (!col || typeof col !== 'object') continue;
      let scalarName = null;
      if (col.scalar && col.scalar.type === 'column') scalarName = col.scalar.name;
      else if (typeof col.expr === 'string') scalarName = col.expr;
      if (!scalarName) continue;
      const dot = scalarName.lastIndexOf('.');
      const qual = dot >= 0 ? scalarName.slice(0, dot).toLowerCase() : null;
      const bare = dot >= 0 ? scalarName.slice(dot + 1) : scalarName;
      const outName = col.alias || bare;
      let src = null;
      for (const s of sources) {
        if (qual && s.alias !== qual && s.name !== qual) continue;
        if (s.schema[bare] !== undefined) { src = s.schema[bare]; break; }
      }
      if (!src) continue;
      // A22-S13-03：只把向量列的类型/维度从源表带过来；标量列保持行推断口径，
      // 避免改变既有 integer/text/string 的 CTAS 归一行为。
      if (src.type !== 'vector') continue;
      schema[outName] = { ...(schema[outName] || {}), type: 'vector', vectorDim: src.vectorDim };
    }
    return schema;
  }

  // CTAS 兜底：引擎未提供 _inferWalSchema 时，按结果行推导列类型
  _inferSchemaFromRows(rows) {
    const defs = {};
    const observed = {};
    const kindOf = (v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
      if (typeof v === 'boolean') return 'boolean';
      if (Array.isArray(v)) return 'array';
      if (typeof v === 'object') return 'object';
      return 'string';
    };
    for (const row of rows || []) {
      if (!row || typeof row !== 'object') continue;
      for (const [field, value] of Object.entries(row)) {
        if (!defs[field]) defs[field] = { type: 'string' };
        const k = kindOf(value);
        if (!k) continue;
        (observed[field] = observed[field] || new Set()).add(k);
      }
    }
    for (const field of Object.keys(defs)) {
      const ks = observed[field];
      if (!ks || ks.size === 0) continue;
      if (ks.size === 1) { defs[field].type = [...ks][0]; continue; }
      const numeric = [...ks].every(k => k === 'integer' || k === 'number');
      defs[field].type = numeric ? (ks.has('number') ? 'number' : 'integer') : 'string';
    }
    return defs;
  }

  /**
   * 生成对端表的前缀 null 行：仅含 `prefix.col` 键（值为 null），
   * 用于 JOIN 未匹配行补齐限定列，避免回退到未前缀副本拿错值。
   */
  _nullPrefixedRow(schema, prefix) {
    const out = {};
    for (const k of Object.keys(schema)) {
      if (k === '_softDelete' || isImplicitHiddenCol(k, schema[k])) continue;
      out[prefix + '.' + k] = null;
    }
    return out;
  }

  /**
   * #692：收集某前缀下的行键，优先按表 schema 的列定义顺序排列；schema 未覆盖
   * 的键（派生列 / 子查询列）再按出现顺序补在后面。无 schema 时回退到行键顺序。
   */
  _isHiddenJoinKey(k) {
    if (!k.includes('.')) return false;
    const ql = k.slice(0, k.indexOf('.')).toLowerCase();
    const base = k.slice(k.indexOf('.') + 1);
    const sch = this._curJoinSchemas && this._curJoinSchemas.get(ql);
    return !!(sch && isImplicitHiddenCol(base, sch[base]));
  }

  _schemaOrderedPrefixKeys(prefix, rowKeys) {
    const ql = String(prefix).toLowerCase();
    const set = rowKeys instanceof Set ? rowKeys : new Set(rowKeys);
    const schema = this._curJoinSchemas && this._curJoinSchemas.get(ql);
    const out = [];
    if (schema) {
      for (const col of Object.keys(schema)) {
        if (col === '_softDelete' || isImplicitHiddenCol(col, schema[col])) continue;
        const key = ql + '.' + col;
        if (set.has(key)) out.push(key);
      }
    }
    for (const k of set) {
      if (k.includes('.') && k.slice(0, k.indexOf('.')).toLowerCase() === ql && !out.includes(k)) {
        // 跳过该前缀表里被 __implicit 标记的隐藏列（如隐式 id）
        const base = k.slice(k.indexOf('.') + 1);
        if (schema && isImplicitHiddenCol(base, schema[base])) continue;
        out.push(k);
      }
    }
    return out;
  }

  /**
   * #468：收集 NATURAL JOIN 两侧的同名公共列。优先取表 schema 键；
   * 子查询/虚拟行没有 schema 时回退到首行的裸列名。
   */
  _naturalSharedCols(leftSchema, rightSchema, leftRows, rightRows) {
    const namesOf = (schema, rows) => {
      if (schema && typeof schema === 'object') {
        return Object.keys(schema).filter(k => !isImplicitHiddenCol(k, schema[k]));
      }
      const out = new Set();
      for (const r of (rows || []).slice(0, 1)) {
        for (const k of Object.keys(r)) {
          out.add(k.includes('.') ? k.slice(k.indexOf('.') + 1) : k);
        }
      }
      return [...out];
    };
    const L = new Set(namesOf(leftSchema, leftRows));
    const R = new Set(namesOf(rightSchema, rightRows));
    return [...L].filter(n => R.has(n));
  }

  /**
   * 构造 WITH ROLLUP 的汇总行：把各组的原始行合并成一个"超级组"，
   * 分组列不设值（投影时会取 null），聚合列则覆盖全部行。
   */
  /**
   * #522：多列 ROLLUP 要按 GROUP BY 列从右向左逐级回退生成小计行，
   * 最后才是全表总计。每个小计行的 _group 包含该层级覆盖的全部原始行。
   */
  _rollupRows(groupReps, groupBy) {
    if (!Array.isArray(groupBy) || groupBy.length < 2) return [this._rollupRow(groupReps)];
    const out = [];
    const valueOf = (r, g) => resolveOperand(typeof g === 'string' ? { type: 'column', name: g } : g, r, this.ctx);
    for (let keep = groupBy.length - 1; keep >= 1; keep--) {
      const levels = new Map();
      for (const r of groupReps) {
        const vals = groupBy.slice(0, keep).map(g => valueOf(r, g));
        const k = JSON.stringify(vals.map(sqlGroupKeyNormalize));
        if (!levels.has(k)) levels.set(k, { vals, members: [] });
        levels.get(k).members.push(...(r._group || [r]));
      }
      for (const { vals, members } of levels.values()) {
        const rep = {};
        groupBy.forEach((g, i) => {
          if (typeof g !== 'string') return;
          rep[g] = i < keep ? vals[i] : null;
        });
        rep._group = members;
        rep._rollup = true;
        out.push(rep);
      }
    }
    out.push(this._rollupRow(groupReps));
    return out;
  }

  _rollupRow(groupReps) {
    const all = [];
    for (const rep of groupReps) {
      if (rep._group) for (const __e of rep._group) all.push(__e);
      else all.push(rep);
    }
    const out = {};
    if (all.length > 0) {
      // 分组列显式置为 null，避免取到某一组的代表值
      for (const k of Object.keys(all[0])) {
        if (k === '_group' || k === '_rid') continue;
        out[k] = null;
      }
    }
    out._group = all;
    out._rollup = true;
    return out;
  }

  _aggValue(rows, fn, column, distinct, separator, orderBy, filter) {
    // FILTER (WHERE cond)：只把 cond 为 TRUE 的行纳入聚合；cond 为 NULL/UNKNOWN 的行排除。
    if (filter) {
      rows = rows.filter(r => {
        let v;
        try { v = evaluateExpr(filter, r, this.ctx); } catch (_) { return false; }
        return v !== null && v !== undefined && Boolean(v);
      });
    }
    const op = typeof column === 'string' ? { type: 'column', name: column } : column;
    // COUNT(*) / COUNT()：参数为 star 或缺失，直接按行数算
    const noColumn = !op || op.type === 'star';
    // #293：JSON 聚合按整组求值，不能退化成每组取代表行
    if (fn === 'JSON_ARRAYAGG') {
      // 内部 ORDER BY 先排序行（口径同 GROUP_CONCAT：ASC NULL 先、DESC NULL 后）
      let src = rows;
      if (orderBy && orderBy.length) {
        const cmp = (a, b) => {
          for (const o of orderBy) {
            const av = resolveOperand({ type: 'column', name: o.column }, a, this.ctx);
            const bv = resolveOperand({ type: 'column', name: o.column }, b, this.ctx);
            if (av === bv) continue;
            if (av === null || av === undefined) return o.dir === 'asc' ? -1 : 1;
            if (bv === null || bv === undefined) return o.dir === 'asc' ? 1 : -1;
            const d = (typeof av === 'number' && typeof bv === 'number')
              ? av - bv : String(av).localeCompare(String(bv));
            if (d !== 0) return o.dir === 'asc' ? d : -d;
          }
          return 0;
        };
        src = rows.slice().sort(cmp);
      }
      // #523：聚合返回路径要和普通投影一样把布尔归一为 1/0
      const out = src.map(r => projectScalar(resolveOperand(op, r, this.ctx)));
      return out;
    }
    if (fn === 'JSON_OBJECTAGG') {
      const obj = {};
      const items = op && op.type === 'arglist' ? op.items : [];
      if (items.length >= 2) {
        for (const r of rows) {
          const k = resolveOperand(items[0], r, this.ctx);
          const v = resolveOperand(items[1], r, this.ctx);
          if (k === null || k === undefined) continue;
          obj[String(k)] = v === undefined ? null : projectScalar(v);
        }
      }
      return obj;
    }
    let values = noColumn
      ? rows.map(r => 1)
      // Issue #114：VARIANCE(1,2,3) 这类多参数写法，所有参数值都纳入统计
      : op && op.type === 'arglist'
        ? rows.flatMap(r => op.items.map(it => resolveOperand(it, r, this.ctx)))
          .filter(v => v !== null && v !== undefined)
        // COUNT(DISTINCT a, b)：先把多列拼成元组再聚合
        : op && op.type === 'tuple'
          // #521：COUNT(DISTINCT a,b) 只要任一分量是 NULL 就整行排除，
          // 不能把 ["null","z"] 这样的字符串照常计入去重集合。
          ? rows.map(r => op.items.map(it => resolveOperand(it, r, this.ctx)))
            .filter(vals => vals.every(v => v !== null && v !== undefined))
            .map(vals => JSON.stringify(vals))
          : rows.map(r => resolveOperand(op, r, this.ctx)).filter(v => v !== null && v !== undefined);
    // COUNT(DISTINCT x) / SUM(DISTINCT x)：先按值去重再聚合
    if (distinct) {
      const seen = new Set();
      values = values.filter(v => {
        const k = valueKey(v);   // Issue #108：二进制值按 latin1 文本去重
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }
    if (fn === 'COUNT') return values.length;
    if (this.ctx && this.ctx.aggregates && Object.prototype.hasOwnProperty.call(this.ctx.aggregates, fn)) {
      const agg = this.ctx.aggregates[fn];
      if (typeof agg === 'function') {
        return agg(values);
      }
      if (agg && typeof agg.step === 'function') {
        let state = typeof agg.start === 'function' ? agg.start() : undefined;
        for (const v of values) state = agg.step(state, v);
        return typeof agg.result === 'function' ? agg.result(state) : state;
      }
    }
    // 整表数字按定点十进制精确求和（audit17 U8-07）：DECIMAL 列经 JS number 累加会出现
    // 24.509999999999998 这类二进制浮点尾巴；这里按最大小数位放大成 BigInt 求和。
    const exactDecimalSum = () => {
      const parsed = [];
      let maxScale = 0;
      for (const v of values) {
        let str;
        if (typeof v === 'bigint') str = v.toString();
        else if (typeof v === 'number') {
          if (!Number.isFinite(v)) return undefined;
          str = String(v);
        } else if (typeof v === 'string') str = v.trim();
        else return undefined;
        if (/[eE]/.test(str) || !/^[+-]?\d+(\.\d+)?$/.test(str)) return undefined;
        let neg = false;
        if (str[0] === '-' || str[0] === '+') { neg = str[0] === '-'; str = str.slice(1); }
        const dot = str.indexOf('.');
        const ip = dot >= 0 ? str.slice(0, dot) : str;
        const fp = dot >= 0 ? str.slice(dot + 1) : '';
        if (fp.length > maxScale) maxScale = fp.length;
        parsed.push({ neg, ip, fp });
      }
      if (!parsed.length) return undefined;
      let total = 0n;
      for (const it of parsed) {
        const scaled = BigInt((it.ip || '0') + it.fp.padEnd(maxScale, '0'));
        total += it.neg ? -scaled : scaled;
      }
      const neg = total < 0n;
      let digits = (neg ? -total : total).toString();
      let out;
      if (maxScale === 0) out = digits;
      else {
        digits = digits.padStart(maxScale + 1, '0');
        out = digits.slice(0, digits.length - maxScale) + '.' + digits.slice(digits.length - maxScale);
      }
      return (neg ? '-' : '') + out;
    };
    const decimalSafeNumber = (str) => {
      const intPart = String(str).replace(/^[+-]/, '').split('.')[0];
      if (intPart.replace(/^0+/, '').length > 15) return str;
      const n = Number(str);
      return Number.isFinite(n) ? n : str;
    };
    // 整数精确累加（#56）：SUM/AVG 若全为整数，用 BigInt 累加，
    // 避免 >2^53 时 Number 浮点加法把 9007199254740993 + 9007199254740992
    // 舍入成 18014398509481984。结果在安全范围内仍返回 number。
    const exactIntSum = () => {
      let total = 0n;
      for (const v of values) {
        if (typeof v === 'bigint') { total += v; continue; }
        if (typeof v === 'number' && Number.isInteger(v)) { total += BigInt(v); continue; }
        if (typeof v === 'string' && /^[-+]?\d+$/.test(v.trim())) {
          try { total += BigInt(v.trim()); continue; } catch (e) { return undefined; }
        }
        return undefined;
      }
      return total;
    };
    const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
    const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER);
    if (fn === 'SUM') {
      // MySQL 语义：空集（或无任何非 NULL 值）的 SUM 为 NULL，而非 0。
      // AVG/MIN/MAX 已按此处理，此前只有 SUM 漏了。
      if (!values.length) return null;
      const exact = exactIntSum();
      if (exact !== undefined) {
        return (exact >= SAFE_MIN && exact <= SAFE_MAX) ? Number(exact) : exact;
      }
      const dec = exactDecimalSum();
      if (dec !== undefined) return decimalSafeNumber(dec);
      return values.reduce((s, v) => s + (typeof v === 'number' ? v : Number(v) || 0), 0);
    }
    if (fn === 'AVG') {
      if (!values.length) return null;
      const exact = exactIntSum();
      if (exact !== undefined) {
        // 先精确求和，再除以行数；Number(total) 只在最后一步转换
        return Number(exact) / values.length;
      }
      const dec = exactDecimalSum();
      if (dec !== undefined) {
        const trimmed = String(dec).replace(/0+$/, '').replace(/\.$/, '');
        const back = trimmed === '' || trimmed === '-' ? '0' : trimmed;
        return decimalSafeNumber(back) / values.length;
      }
      return values.reduce((s, v) => s + (typeof v === 'number' ? v : Number(v) || 0), 0) / values.length;
    }
    if (fn === 'MIN' || fn === 'MAX') {
      const vs = values.filter(v => v !== null && v !== undefined);
      if (!vs.length) return null;
      // 数值按数值比；字符串/日期按字典序/时间序。
      // #98：只有**真正的 number** 才按数值比较。全数字字符串列（'2','100','9'）
      // 此前被误判为数值 → MIN/MAX 用数值比较且返回 Number，与 ORDER BY 字典序自相矛盾。
      // MySQL 语义：字符串列一律字典序且结果保持字符串。
      const numeric = (v) => typeof v === 'number';
      if (vs.every(numeric)) {
        let best = Number(vs[0]);
        for (let i = 1; i < vs.length; i++) {
          const n = Number(vs[i]);
          if (fn === 'MIN' ? n < best : n > best) best = n;
        }
        return projectScalar(best);
      }
      let best = vs[0];
      for (const v of vs.slice(1)) {
        const a = String(v);
        const b = String(best);
        if (fn === 'MIN' ? a < b : a > b) best = v;
      }
      return projectScalar(best);
    }
    if (fn === 'BIT_AND' || fn === 'BIT_OR' || fn === 'BIT_XOR') {
      // MySQL：64 位无符号按位聚合；空集 BIT_AND 为全 1，BIT_OR/BIT_XOR 为 0
      let acc = fn === 'BIT_AND' ? (1n << 64n) - 1n : 0n;
      for (const v of values) {
        let n;
        if (typeof v === 'bigint') n = v;
        else if (typeof v === 'number' && Number.isFinite(v)) n = BigInt(Math.trunc(v));
        else if (typeof v === 'string' && /^[-+]?\d+$/.test(v.trim())) n = BigInt(v.trim());
        else continue;
        if (fn === 'BIT_AND') acc &= n;
        else if (fn === 'BIT_OR') acc |= n;
        else acc ^= n;
      }
      return (acc >= SAFE_MIN && acc <= SAFE_MAX) ? Number(acc) : acc;
    }
    if (fn === 'FIRST') return values.length ? values[0] : null;
    if (fn === 'LAST') return values.length ? values[values.length - 1] : null;
    if (fn === 'GROUP_CONCAT') {
      let src = rows;
      // GROUP_CONCAT(expr ORDER BY col [DESC])：先按内部排序键排好行，再取值拼接
      if (orderBy && orderBy.length) {
        const cmp = (a, b) => {
          for (const o of orderBy) {
            const ak = typeof o.column === 'string' ? { type: 'column', name: o.column } : o.column;
            const av = resolveOperand(ak, a, this.ctx);
            const bv = resolveOperand(ak, b, this.ctx);
            if (av === bv) continue;
            // #691：内部 ORDER BY 的 NULL 落点必须与全局 ORDER BY / MySQL 口径一致：
            // ASC NULL 先、DESC NULL 后。此前方向相反（ASC 把 NULL 放最后）。
            if (av === null || av === undefined) return o.dir === 'asc' ? -1 : 1;
            if (bv === null || bv === undefined) return o.dir === 'asc' ? 1 : -1;
            const d = (typeof av === 'number' && typeof bv === 'number')
              ? av - bv : String(av).localeCompare(String(bv));
            if (d !== 0) return o.dir === 'asc' ? d : -d;
          }
          return 0;
        };
        src = rows.slice().sort(cmp);
      }
      const parts = src.map(r => resolveOperand(op, r, this.ctx));
      let joined = parts.filter(v => v !== null && v !== undefined);
      if (distinct) {
        const seen = new Set();
        joined = joined.filter(v => {
          const k = valueKey(v);   // Issue #108：二进制值按 latin1 文本去重
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      if (joined.length === 0) return null;
      const sep = (separator !== undefined && separator !== null) ? String(separator) : ',';
      return joined.map(v => (v === null || v === undefined ? '' : String(projectScalar(v)))).join(sep);
    }
    // 标准差 / 方差族：_POP 与无后缀 VARIANCE/STDDEV/STD 为总体，仅 _SAMP 为样本
    if (VARIANCE_FUNCS.has(fn)) {
      const nums = values.map(v => Number(v)).filter(v => Number.isFinite(v));
      if (nums.length === 0) return null;
      const pop = (fn === 'STDDEV_POP' || fn === 'VAR_POP' || fn === 'VARIANCE' || fn === 'STDDEV' || fn === 'STD');
      const mean = nums.reduce((s, v) => s + v, 0) / nums.length;
      const denom = pop ? nums.length : nums.length - 1;   // 样本方差用 n-1
      if (denom <= 0) return null;
      const variance = nums.reduce((s, v) => s + (v - mean) * (v - mean), 0) / denom;
      const isStddev = (fn === 'STDDEV' || fn === 'STD' || fn === 'STDDEV_POP' || fn === 'STDDEV_SAMP');
      return isStddev ? Math.sqrt(variance) : variance;
    }
    // audit20 S2-12：MEDIAN / PERCENTILE_CONT / PERCENTILE_DISC 百分位聚合
    if (fn === 'MEDIAN' || fn === 'PERCENTILE_CONT' || fn === 'PERCENTILE_DISC') {
      let valueExpr = op;
      let p = 0.5;
      // PERCENTILE_CONT/DISC(p) WITHIN GROUP (ORDER BY v)：arglist items[0]=百分位 p，items[1]=取值表达式
      if (op && op.type === 'arglist' && op.items && op.items.length >= 2) {
        const pv = resolveOperand(op.items[0], rows[0] || {}, this.ctx);
        const pp = Number(pv);
        if (Number.isFinite(pp)) p = Math.min(1, Math.max(0, pp));
        valueExpr = op.items[1];
      }
      const nums = rows.map(r => Number(resolveOperand(valueExpr, r, this.ctx))).filter(v => Number.isFinite(v)).sort((a, b) => a - b);
      if (nums.length === 0) return null;
      if (fn === 'PERCENTILE_DISC') {
        const idx = Math.min(nums.length - 1, Math.ceil(p * nums.length) - 1);
        return nums[Math.max(0, idx)];
      }
      const pos = p * (nums.length - 1);
      const lo = Math.floor(pos), hi = Math.ceil(pos);
      if (lo === hi) return nums[lo];
      return nums[lo] + (nums[hi] - nums[lo]) * (pos - lo);
    }
    // audit20 S2-07：GROUPING(col) 层级标记；小计/汇总行由投影层按 _rollup 置 1，这里兜底 0。
    if (fn === 'GROUPING') return 0;
    return null;
  }

  _replaceAggregates(node, group) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'aggregate') {
      node.type = 'value';
      node.value = this._aggValue(group, node.fn, node.column, node.distinct, node.separator, node.orderBy, node.filter);
      delete node.fn;
      delete node.column;
      return;
    }
    // 投影分支构造的聚合节点形如 { type: 'SUM', column, distinct }（type 就是函数名），
    // 与 parseAggregateCall 产出的 { type:'aggregate', fn } 并存。
    // 两种都要替换，否则 SUM(v)/COUNT(*) 整式求值为 null。
    if (typeof node.type === 'string' && AGG_FUNCS.has(node.type) &&
        (node.column !== undefined || node.over === undefined)) {
      const fn = node.type;
      node.type = 'value';
      node.value = this._aggValue(group, fn, node.column, node.distinct, node.separator, node.orderBy, node.filter);
      delete node.column;
      return;
    }
    for (const k of Object.keys(node)) {
      if (node[k] && typeof node[k] === 'object') this._replaceAggregates(node[k], group);
    }
  }

  /**
   * 收集表达式树里所有「带子查询」的节点：
   * exists(select) / subquery(select) / in(subquery)。
   * 这些节点都可能需要按外层行逐行重新求值（相关子查询）。
   */
  _collectSubqueries(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const n of node) this._collectSubqueries(n, out); return out; }
    // #519：量化谓词 ANY/ALL/SOME 也带 select，必须纳入相关子查询清单，
    // 否则不会按外层行逐行重算（`x > ALL (SELECT v FROM b WHERE b.aid=a.id)` 全错）。
    if ((node.select || node.subquery) &&
        (node.type === 'exists' || node.type === 'subquery' || node.type === 'in' ||
         node.type === 'quantified')) out.push(node);
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v && typeof v === 'object') this._collectSubqueries(v, out);
    }
    return out;
  }

  /**
   * 冲突处理策略 —— 把四种写法归一成一个动作：
   *   REPLACE INTO                                   → 'replace'
   *   INSERT IGNORE / ON CONFLICT DO NOTHING         → 'ignore'
   *   ON DUPLICATE KEY UPDATE / ON CONFLICT DO UPDATE→ 'update'
   *   默认                                            → 'throw'（ER_DUP_ENTRY）
   */
  _conflictAction(statement) {
    if (statement.replace) return 'replace';
    if (statement.ignore) return 'ignore';
    const oc = statement.onConflict;
    if (oc) return oc.action === 'nothing' ? 'ignore' : 'update';
    if (statement.onDuplicate) return 'update';
    return 'throw';
  }

  /** 冲突时要写入的列值（ON DUPLICATE KEY UPDATE / ON CONFLICT DO UPDATE SET） */
  _conflictSets(statement) {
    if (statement.onDuplicate) return statement.onDuplicate;
    if (statement.onConflict && statement.onConflict.action === 'update') return statement.onConflict.sets;
    return null;
  }

  /**
   * 把 RETURNING 结果挂到返回对象上。
   * RETURNING * → 返回完整行；RETURNING a, b → 只取指定列。
   */
  _attachReturning(out, statement, rows, schema) {
    const cols = Array.isArray(statement.returning) ? statement.returning : [];
    const isStar = cols.length === 1 && cols[0] === '*';
    const outCols = isStar
      ? (schema ? Object.keys(schema).filter(k => !isImplicitHiddenCol(k, schema[k])) : Object.keys((rows && rows[0]) || {}))
      : cols;
    out.returning = {
      columns: outCols,
      rows: (rows || []).map(r => outCols.map(c => (r && r[c] !== undefined ? r[c] : null))),
    };
    out.columns = outCols;
    out.rows = out.returning.rows;
    return out;
  }

  /**
   * 把 GROUP BY <位置序号> 解析成对应的 SELECT 输出表达式（#73）。
   *
   * SQLite / MySQL 都把 GROUP BY 列表里的裸整数当作 1-based 位置引用：
   *   SELECT a, COUNT(*) FROM t GROUP BY 1  ==  GROUP BY a
   * 解析器会把数字变成 { type: 'value', value: 1 }，而执行层此前把它当常量
   * 对每行求值，分组键恒为 1，所有行塌成一组。
   *
   * 位置超出输出列数时必须报错（MySQL: Unknown column '99' in 'group statement'；
   * 这里给出更直白的 out of range 提示）。
   */
  _groupByPosition(statement, pos) {
    const cols = Array.isArray(statement.columns) ? statement.columns : [];
    if (!Number.isInteger(pos) || pos < 1 || pos > cols.length) {
      const e = createError('ER_BAD_FIELD_ERROR', `GROUP BY column index ${pos}`, 'group statement');
      e.message = `GROUP BY column index ${pos} is out of range`;
      throw e;
    }
    const c = cols[pos - 1];
    if (!c) return { type: 'value', value: pos };
    // 位置指向聚合列：MySQL 报 "Can't group on 'COUNT(*)'"，这里明确报错，
    // 不能退化成按别名取值（那样会静默塌成一组）。
    if (c.aggregate) {
      throw createError('ER_PARSE_ERROR', `GROUP BY column index ${pos} refers to an aggregate function`);
    }
    // 还原成投影表达式本身：裸列名保持字符串形态（下游别名/列名解析都认），
    // 表达式则直接复用其 AST。
    if (typeof c.expr === 'string' && c.expr !== '*') return c.expr;
    if (c.scalar) return c.scalar;
    if (c.caseExpr) return c.caseExpr;
    if (c.alias) return c.alias;
    return { type: 'value', value: pos };
  }

  /**
   * ORDER BY <位置序号> 越界检查（#74）。
   *
   * 此前 `SELECT a FROM t ORDER BY 2` 会取到 statement.columns[1] === undefined，
   * 排序键恒为 null，静默返回插入序 —— 用户完全看不出语句是错的。
   * 合法位置序号的排序行为不受影响。
   */
  _assertOrderByPositions(statement) {
    if (!statement || !Array.isArray(statement.orderBy) || statement.orderBy.length === 0) return;
    const n = Array.isArray(statement.columns) ? statement.columns.length : 0;
    for (const o of statement.orderBy) {
      if (!o) continue;
      const c = o.column;
      const pos = (c && typeof c === 'object' && c.type === 'value' && typeof c.value === 'number')
        ? c.value
        : (typeof c === 'number' ? c : null);
      if (pos === null || pos === undefined) continue;
      if (!Number.isInteger(pos) || pos < 1 || pos > n) {
        const e = createError('ER_BAD_FIELD_ERROR', `ORDER BY column index ${pos}`, 'order statement');
        e.message = `ORDER BY column index ${pos} is out of range`;
        throw e;
      }
    }
  }

  /**
   * 收集 FROM 中各表/别名的日期列类型（#75）。
   * 返回 Map<小写列名（含 '表.列' 与裸列名）, 'date'|'datetime'|null>；
   * 同名裸列类型冲突时置 null（不参与规范化，交给 #76 的歧义检查）。
   */
  _dateColumnTypes(statement) {
    const types = new Map();
    const add = (name, type) => {
      const n = String(name).toLowerCase();
      if (types.has(n) && types.get(n) !== type) { types.set(n, null); return; }
      types.set(n, type);
    };
    if (!statement || !statement.from || !this.engine
        || typeof this.engine.getTableSchema !== 'function') return types;
    const items = (statement.from.tables || []).concat((statement.from.joins || []).map(j => j.item));
    for (const it of items) {
      if (!it || !it.table) continue;
      let schema = null;
      try { schema = this.engine.getTableSchema(it.table); } catch (_) { continue; }
      if (!schema || typeof schema.then === 'function') continue;
      const prefixes = [String(it.table).toLowerCase()];
      if (it.alias) prefixes.push(String(it.alias).toLowerCase());
      for (const [col, def] of Object.entries(schema)) {
        const t = (def && typeof def === 'object' && def.type) ? String(def.type).toLowerCase() : '';
        if (t !== 'datetime' && t !== 'date') continue;
        for (const p of prefixes) add(p + '.' + col, t);
        add(col, t);
      }
    }
    return types;
  }

  /**
   * WHERE 里 DATETIME / DATE 字面量规范化（#75）。
   *
   * INSERT 路径用 validateDateTime 把 '2024-01-15T10:30:00Z' 时区换算成
   * 本地 '2024-01-15 18:30:00' 落库，而 WHERE 比较路径此前直接拿原字符串
   * 跟落库值比，同一字面量永远匹配不上（返回 0 行）。
   *
   * 这里只处理「与日期类型列比较、且带 T 分隔符的字符串字面量」，
   * 'YYYY-MM-DD HH:MM:SS' 已是落库格式、纯字符串列比较均不受影响。
   * 改写落在 WHERE AST 上，相关子查询逐行重算时同样生效。
   */
  _normalizeDateLiterals(statement) {
    if (!statement || !statement.where) return;
    const types = this._dateColumnTypes(statement);
    if (!types.size) return;
    const typeOf = (node) => {
      if (!node || typeof node !== 'object' || node.type !== 'column' || typeof node.name !== 'string') return null;
      const n = node.name.toLowerCase();
      const t = types.has(n) ? types.get(n) : types.get(n.slice(n.lastIndexOf('.') + 1));
      return t || null;
    };
    const norm = (value, type) => {
      if (typeof value !== 'string') return value;
      const s = value.trim();
      // 仅 ISO-8601 的 T 分隔形式（含可选的 Z / ±HH:MM）需要换算
      if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return value;
      try {
        const v = validateDateType(s, type, '');
        return typeof v === 'string' ? v : value;
      } catch (_) {
        return value;   // 非法字面量保持原样，让比较逻辑自己得出结果
      }
    };
    const isLit = (n) => n && typeof n === 'object' && (n.type === 'value' || n.type === 'literal');
    const fixLit = (litNode, type) => {
      if (!isLit(litNode) || typeof litNode.value !== 'string') return;
      litNode.value = norm(litNode.value, type);
    };
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const n of node) visit(n); return; }
      // 子查询有自己的 FROM/作用域，交给它自己的 executeSelect 处理
      if (node.type === 'select' || node.type === 'subquery' || node.type === 'exists') return;
      if (node.type === 'compare') {
        const lt = typeOf(node.left);
        const rt = typeOf(node.right);
        if (lt) fixLit(node.right, lt);
        if (rt) fixLit(node.left, rt);
      } else if (node.type === 'between') {
        const t = typeOf(node.operand);
        if (t) { fixLit(node.low, t); fixLit(node.high, t); }
      } else if (node.type === 'in') {
        const t = typeOf(node.operand);
        if (t && Array.isArray(node.list)) {
          node.list = node.list.map((x) => {
            if (isLit(x)) return Object.assign({}, x, { value: norm(x.value, t) });
            if (typeof x === 'string') return norm(x, t);
            return x;
          });
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'type' || k === 'select' || k === 'subquery') continue;
        visit(node[k]);
      }
    };
    visit(statement.where);
  }

  /**
   * 把 FROM 里每个可解析表/别名的列名归属收集起来（#76）。
   *
   * 两个来源，互斥使用，避免同一张表被算两次：
   *  - 有样本行：用行里的 `表/别名.列` 前缀键（唯一能覆盖派生表、视图、
   *    自连接自动别名 t1/t2 的运行时来源）；
   *  - 无样本行（空表）：回退到表 schema，用「表名#出现序号」区分自连接。
   *
   * 返回 Map<裸列名, Set(归属标识)>。
   */
  _columnOwners(statement, sample) {
    const owners = new Map();
    const add = (scope, col) => {
      const c = String(col).toLowerCase();
      if (!c || c.startsWith('_')) return;   // _rid / _softDelete 等内部字段
      if (!owners.has(c)) owners.set(c, new Set());
      owners.get(c).add(scope);
    };
    if (!statement) return owners;

    if (sample && typeof sample === 'object') {
      const scopes = new Set(this._outerAliases(statement));
      for (const k of Object.keys(sample)) {
        const dot = k.indexOf('.');
        if (dot <= 0) continue;
        const pre = k.slice(0, dot).toLowerCase();
        if (scopes.size > 0 && !scopes.has(pre) && !/^t\d+$/.test(pre)) continue;
        add(pre, k.slice(dot + 1));
      }
      return owners;
    }

    if (!statement.from || !this.engine || typeof this.engine.getTableSchema !== 'function') return owners;
    const items = (statement.from.tables || []).concat((statement.from.joins || []).map(j => j.item));
    const seen = new Map();
    for (const it of items) {
      if (!it || !it.table) continue;
      let schema = null;
      try { schema = this.engine.getTableSchema(it.table); } catch (_) { continue; }
      if (!schema || typeof schema.then === 'function') continue;
      const base = String(it.alias || it.table).toLowerCase();
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      const scope = base + '#' + n;
      for (const col of Object.keys(schema)) add(scope, col);
    }
    return owners;
  }

  /**
   * JOIN ... USING(col) / NATURAL JOIN 合并后的公共列：两侧同名列在结果中只投影一份，
   * 语义上是唯一列，裸引用不应再被判歧义（MySQL 8 / PG 16 口径）。
   */
  _mergedJoinColumns(statement, sample) {
    const merged = new Set();
    const joins = (statement.from && statement.from.joins) || [];
    const left = (statement.from.tables && statement.from.tables[0]) || null;
    const lp = String((left && (left.alias || left.table)) || '').toLowerCase();
    for (const j of joins) {
      if (j.using) {
        for (const c of j.using) merged.add(String(c).toLowerCase());
      }
      if (j.natural) {
        const rp = String((j.item && (j.item.alias || j.item.table)) || '').toLowerCase();
        if (sample && lp && rp) {
          const lc = new Set(), rc = new Set();
          for (const k of Object.keys(sample)) {
            const dot = k.indexOf('.');
            if (dot <= 0) continue;
            const pre = k.slice(0, dot).toLowerCase();
            const col = k.slice(dot + 1).toLowerCase();
            if (pre === lp) lc.add(col);
            else if (pre === rp) rc.add(col);
          }
          for (const c of lc) if (rc.has(c)) merged.add(c);
        }
      }
    }
    return merged;
  }

  /**
   * JOIN 里同一个裸列名来自多张表时必须报歧义错误（#76）。
   *
   * 此前 `SELECT id FROM u JOIN o ON o.u_id = u.id` 静默返回 o.id
   * （拼接时右表的裸列键覆盖了左表），用户完全看不出列名是歧义的。
   * 已加表名前缀的引用（o.id / u.id）与单表查询不受影响。
   */
  _assertNoAmbiguousRefs(statement, sample) {
    if (!statement || !statement.from) return;
    const owners = this._columnOwners(statement, sample);
    if (owners.size === 0) return;
    const merged = this._mergedJoinColumns(statement, sample);
    let ambiguous = null;
    const check = (name) => {
      if (ambiguous) return;
      if (typeof name !== 'string') return;
      const n = name.toLowerCase();
      if (n.indexOf('.') >= 0) return;      // 限定引用不可能歧义
      if (merged.has(n)) return;           // USING / NATURAL 合并列唯一，不参与歧义判定
      const set = owners.get(n);
      if (set && set.size > 1) ambiguous = name;
    };
    const walk = (node) => {
      if (ambiguous || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      // 子查询/嵌套 SELECT 有自己的 FROM，交给它自己校验
      if (node.type === 'select' || node.type === 'subquery' || node.type === 'exists') return;
      if (node.type === 'column') check(node.name);
      if (node.type === 'aggregate' && typeof node.column === 'string') check(node.column);
      for (const k of Object.keys(node)) {
        if (k === 'type' || k === 'select' || k === 'subquery') continue;
        walk(node[k]);
      }
    };
    walk(statement.columns);
    walk(statement.where);
    walk(statement.having);
    walk(statement.orderBy);
    // ORDER BY / GROUP BY 的列在解析器里是裸字符串（非 {type:'column'}），walk 检不到
    for (const o of (Array.isArray(statement.orderBy) ? statement.orderBy : [])) {
      if (o && typeof o.column === 'string') check(o.column);
    }
    for (const g of (Array.isArray(statement.groupBy) ? statement.groupBy : [])) {
      if (typeof g === 'string') check(g);
    }
    if (ambiguous) {
      const tbl = (statement.from.tables && statement.from.tables[0])
        ? (statement.from.tables[0].alias || statement.from.tables[0].table || '') : '?';
      const e = createError('ER_NONUNIQ_ERROR', ambiguous, tbl);
      // 保留历史测试/调用方依赖的旧措辞（#76），同时挂 1052 标准码与 errno/sqlState。
      e.message = `column reference '${ambiguous}' is ambiguous`;
      throw e;
    }
  }

  /**
   * 校验语句里引用的列是否真实存在。
   * 之前 `SELECT nosuchcol FROM t` 会静默返回 null 而不是报错 —— 调用方拿到的
   * 是"一列 null"，往往被当成"数据为空"，比直接报 no such column 更难排查。
   *
   * 只在能确定列名集合时校验（取样本行的键），空表不敢断言，宁可不报。
   * 不深入子查询节点：它们有自己的 FROM，列属于另一个作用域。
   */
  _validateColumnRefs(statement, rows, schema) {
    if (!statement) return;
    // #76：歧义列名必须在任何过滤/空表的情况下都能报出来，
    // 所以放到「样本行是否存在」的早退之前。
    this._assertNoAmbiguousRefs(statement, Array.isArray(rows) && rows.length ? rows[0] : null);
    // audit7 H9：空行集拿不到样本键，但 sample 需在外层可见供限定引用校验。
    const sample = Array.isArray(rows) && rows.length && typeof rows[0] === 'object' ? rows[0] : null;
    const known = new Set();
    if (sample) {
      for (const k of Object.keys(sample)) known.add(String(k).toLowerCase());
    }
    // 空行集拿不到样本键：裸列名无法断言，但限定引用的表别名前缀仍要校验
    // （#523 等价写法：JOIN ON 把连接筛成空集后，坏别名不能再被空结果掩盖）。
    // H5-36：空表没有样本行，投影/WHERE 列名回落到表 schema 校验，
    // 否则 SELECT 不存在的列会被静默当成空结果集（列类型 NULL）。
    if (schema && typeof schema === 'object') {
      for (const k of Object.keys(schema)) known.add(String(k).toLowerCase());
    }
    if (!known.size) return;
    // 相关子查询：外层行的列也算已知。
    // _evalCorrelated 会把外层行挂到 ctx.__outer，子查询（`WHERE EXISTS (SELECT ... WHERE b.av = a.v)`）
    // 里的 `a.v` 属于外层作用域，不在本层 rows 里，不纳入就会误报 no such column。
    const outer = this.ctx && this.ctx.__outer;
    // #542：__outer 现在是一条原型链（多层相关子查询），需沿链收集所有外层列名，
    // 否则最外层的 a.id 不会被视为已知，合法相关子查询会被误报 no such column。
    for (let scope = outer; scope && typeof scope === 'object'; scope = Object.getPrototypeOf(scope)) {
      for (const k of Object.keys(scope)) known.add(String(k).toLowerCase());
    }
    // 本层 FROM 的表名/别名，用于判断限定引用是否指向外层
    const localAliases = this._outerAliases(statement);
    // HAVING / ORDER BY 允许引用 SELECT 的输出别名（如 HAVING cnt >= 1），
    // 这些名字不在表里，必须一并视为已知，否则会误报 no such column
    if (Array.isArray(statement.columns)) {
      for (const c of statement.columns) {
        if (c && typeof c.alias === 'string' && c.alias) known.add(c.alias.toLowerCase());
      }
    }
    // #581 等价写法：列引用校验抛结构化 1054（ER_BAD_FIELD_ERROR），与 UPDATE SET 严格列校验同口径。
    // audit13 F/04：消息统一 MySQL 方言 Unknown column '<col>' in '<table>'（带所属表），
    // 与 INSERT/DDL 路径一致；同时保留 NeDB 风格裸列提示，兼容既有回归用例。
    const primaryTable = (statement.from && Array.isArray(statement.from.tables) && statement.from.tables[0])
      ? (statement.from.tables[0].alias || statement.from.tables[0].table || '')
      : '';
    const badField = (name) => {
      const tbl = primaryTable || '?';
      const e = createError('ER_BAD_FIELD_ERROR', name, tbl);
      e.message = `Unknown column '${name}' in '${tbl}' (no such column: ${name})`;
      return e;
    };

    const walk = (node, strict = false) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const n of node) walk(n, strict); return; }
      // 子查询/嵌套 SELECT 有自己的表，跳过
      if (node.type === 'select' || node.type === 'subquery') return;
      if (node.type === 'column' && typeof node.name === 'string') {
        const n = node.name.toLowerCase();
        const dot = n.indexOf('.');
        const base = dot >= 0 ? n.slice(dot + 1) : n;
        if (dot >= 0 && !localAliases.has(n.slice(0, dot))) {
          // 限定引用了本层 FROM 之外的表/别名。
          // 严格模式（投影列 / JOIN ON / WHERE）：若前缀既不是本层别名、样本行前缀、
          // 也不在 __outer 的外层行里，说明是拼错的别名 → #543/#523 必须报错，不能静默取 NULL。
          if (strict) {
            const prefix = n.slice(0, dot);
            const prefixKnown = [...known].some(k => k.startsWith(prefix + '.'));
            let outerHas = prefixKnown;
            // #542：沿 __outer 原型链收集所有外层键（多层相关子查询）
            for (let scope = outer; scope && typeof scope === 'object' && !outerHas; scope = Object.getPrototypeOf(scope)) {
              outerHas = Object.keys(scope).some(k => k.toLowerCase() === base || k.toLowerCase().startsWith(prefix + '.'));
            }
            if (!outerHas) throw badField(node.name);
          }
          return;
        }
        // 空行集没有样本键可核对：裸列名跳过存在性断言（沿用「空表不敢断言」口径）。
        // H5-36：但若能拿到表 schema（且无 JOIN，schema 就是本表完整列集），
        // 空表同样可以断言列存在性 —— 否则 `SELECT zzz FROM t`（t 为空）
        // 会静默回 NULL 类型列的空结果集。有 JOIN 时 schema 只覆盖首表，
        // 裸列可能来自右表，仍沿用「无样本不断言」口径以免误报。
        const hasJoins = !!(statement.from && Array.isArray(statement.from.joins)
          && statement.from.joins.length);
        const hasLocalColumns = !!sample || (!hasJoins
          && !!(schema && typeof schema === 'object' && Object.keys(schema).length));
        if (hasLocalColumns && !known.has(n) && !known.has(base)) {
          throw badField(node.name);
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'select' || k === 'subquery') continue;
        walk(node[k], strict);
      }
    };

    // #543：投影列与 JOIN ON 用严格模式——限定引用拼错别名必须报错
    walk(statement.columns, true);
    // #523 等价写法：顶层 WHERE 的限定引用拼错别名同样必须报错，不能静默按 NULL 过滤为空集；
    // 嵌套子查询（相关子查询）的 WHERE 放行外层别名前缀，避免误报外层引用。
    const whereStrict = !(this._selectDepth > 1);
    walk(statement.where, whereStrict);
    walk(statement.having);
    if (statement.from && Array.isArray(statement.from.joins)) {
      for (const j of statement.from.joins) if (j) walk(j.on, true);
    }
    walk(statement.orderBy);
    // ORDER BY 的列在解析器里是裸字符串（非 {type:'column'} 对象），walk 检不到。
    // 字符串可能是输出别名/位置序号（已在 known 里豁免），也可能是真实列；
    // 两者都不是 → 必须报错（此前静默忽略，用户 ORDER BY nonexistent_col 拿到原序）。
    if (Array.isArray(statement.orderBy)) {
      for (const o of statement.orderBy) {
        const c = o && o.column;
        if (typeof c !== 'string') continue; // 位置序号（数字）跳过
        const n = c.toLowerCase();
        const base = n.indexOf('.') >= 0 ? n.slice(n.indexOf('.') + 1) : n;
        if (!known.has(n) && !known.has(base)) throw badField(c);
      }
    }
    if (Array.isArray(statement.groupBy)) {
      // groupBy 是列名字符串数组
      for (const g of statement.groupBy) {
        if (typeof g !== 'string') continue;
        const n = g.toLowerCase();
        const base = n.indexOf('.') >= 0 ? n.slice(n.indexOf('.') + 1) : n;
        if (!known.has(n) && !known.has(base)) throw badField(g);
      }
    }
  }

  /** 收集子树里所有列名（含限定形式 alias.col） */
  _collectColumnNames(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const n of node) this._collectColumnNames(n, out); return out; }
    if (node.type === 'column' && typeof node.name === 'string') out.push(node.name);
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v && typeof v === 'object') this._collectColumnNames(v, out);
    }
    return out;
  }

  /** 外层 FROM 的表名 / 别名集合 */
  _outerAliases(statement) {
    const set = new Set();
    if (!statement) return set;
    const add = (it) => { if (it && (it.alias || it.table)) set.add(String(it.alias || it.table).toLowerCase()); };
    if (statement.table) add({ table: statement.table, alias: statement.alias });
    for (const t of (statement.from && statement.from.tables) || []) add(t);
    for (const j of (statement.from && statement.from.joins) || []) add(j.item);
    return set;
  }

  /**
   * 子查询是否引用了外层别名（即相关子查询）。
   * 非相关子查询只求值一次，避免无谓的 O(n) 逐行重跑。
   */
  _isCorrelated(node, outerAliases) {
    if (!outerAliases || outerAliases.size === 0) return false;
    for (const n of this._collectColumnNames(node, [])) {
      const dot = n.indexOf('.');
      if (dot === -1) continue;
      if (outerAliases.has(n.slice(0, dot).toLowerCase())) return true;
    }
    return false;
  }

  /**
   * 投影行数组。若 SELECT 列表里有相关子查询（如
   * `(SELECT COUNT(*) FROM o WHERE o.uid = u.id)`），必须"求值一行、投影一行"交错进行，
   * 因为子查询节点是共享对象，先全算再投影只会留下最后一行的结果。
   */
  /** 该 SELECT 的投影是否依赖相关子查询（需要逐行 await，不能惰性投影）。 */
  _hasCorrelatedSubqueries(statement) {
    const outerAliases = this._outerAliases(statement);
    const found = [];
    for (const c of statement.columns) {
      if (c.scalar) this._collectSubqueries(c.scalar, found);
      if (c.caseExpr) this._collectSubqueries(c.caseExpr, found);
    }
    return found.some(n => this._isCorrelated(n, outerAliases));
  }

  async _projectRows(statement, rows, projectRow) {
    const outerAliases = this._outerAliases(statement);
    const found = [];
    for (const c of statement.columns) {
      if (c.scalar) this._collectSubqueries(c.scalar, found);
      if (c.caseExpr) this._collectSubqueries(c.caseExpr, found);
    }
    const subs = found.filter(n => this._isCorrelated(n, outerAliases));
    if (subs.length === 0) return rows.map(projectRow);
    const out = [];
    for (const r of rows) {
      for (const n of subs) await this._evalCorrelated(n, r);
      out.push(projectRow(r));
    }
    return out;
  }

  /**
   * 按外层行求值一个子查询节点。
   * 临时把外层行挂到 ctx.__outer，让 `u.id` 这类外层引用能解析到。
   * 结果写回节点：exists→_rowCount，subquery→_value，in→list。
   */
  async _evalCorrelated(node, outerRow) {
    const prevCtx = this.ctx;
    // #542：嵌套相关子查询（EXISTS 里再套 IN 子查询）时，内层 _evalCorrelated
    // 若直接把 __outer 覆盖成当前行，最外层的 `a.id` 就解析不到了。这里让新的
    // 外层行以旧的 __outer 为原型，形成作用域链：`ctx.__outer['a.id']` 会沿
    // 原型链向上找到更外层的 a 行，从而逐行正确重算。
    const chainedOuter = outerRow
      ? Object.assign(Object.create((prevCtx && prevCtx.__outer) || null), outerRow)
      : null;
    this.ctx = outerRow ? Object.assign({}, prevCtx || {}, { __outer: chainedOuter }) : prevCtx;
    try {
      if (node.type === 'exists') {
        const res = await this._runSubquery(node.select, node.with);
        node._rowCount = res.rows.length;
      } else if (node.type === 'subquery') {
        const res = await this._runSubquery(node.select, node.with);
        // #471：标量子查询多列 → 1241（相关子查询与普通子查询行为一致）；行值上下文豁免。
        this._assertScalarSubqueryColumns(res, node);
        if (res.rows.length > 1) throw createError('ER_SUBSELECT_NO_1_ROW');
        if (node.rowContext) {
          node._row = res.rows.length > 0 ? res.rows[0] : null;
          node._value = node._row && Array.isArray(node._row) ? node._row[0] : null;
        } else {
          node._value = res.rows.length > 0 ? res.rows[0][0] : null;
        }
        // #520 延伸：按当前外层行缓存值，供聚合参数/DISTINCT/窗口的同步路径读取。
        // 只在存在外层行（相关子查询）时缓存，非相关子查询共享 _value 即可。
        if (outerRow) {
          if (!(node._corrRowCache instanceof WeakMap)) node._corrRowCache = new WeakMap();
          node._corrRowCache.set(outerRow, node.rowContext ? node._row : node._value);
        }
      } else if (node.type === 'in') {
        const res = await this._runSubquery(node.subquery, node.with);
        const tupleL = !!(node.operand && node.operand.type === 'tuple');
        node.list = res.rows.map(r => tupleL ? (Array.isArray(r) ? r : [r]) : (Array.isArray(r) ? r[0] : r));
      } else if (node.type === 'quantified') {
        if (node.select) {
          // #519：按当前外层行重算量化子查询的值列表
          const res = await this.executeSelect(node.select);
          const tupleL = !!(node.operand && node.operand.type === 'tuple');
          node._list = res.rows.map(r => tupleL ? (Array.isArray(r) ? r : [r]) : (Array.isArray(r) ? r[0] : r));
        } else if (node.param) {
          const v = resolveOperand(node.param, outerRow, this.ctx);
          node._list = Array.isArray(v) ? v : (v == null ? [] : [v]);
        } else if (node.array) {
          const v = resolveOperand(node.array, outerRow, this.ctx);
          node._list = Array.isArray(v) ? v : (v == null ? [] : [v]);
        } else if (Array.isArray(node.list)) {
          node._list = node.list.map(x => (x && typeof x === 'object') ? resolveOperand(x, outerRow, this.ctx) : x);
        }
      }
    } finally {
      this.ctx = prevCtx;
    }
  }

  /**
   * #520 延伸：对一组行逐行求值子查询节点，结果写入节点 _corrRowCache。
   * 聚合参数 / DISTINCT / 窗口 ORDER BY 等同步比较路径无法 await，
   * 由本方法在 async 上下文预先逐行求值，之后 resolveOperand 即可按行读缓存。
   */
  async _primeCorrRowCache(nodes, rows) {
    if (!nodes || !nodes.length || !rows || !rows.length) return;
    for (const row of rows) {
      for (const node of nodes) await this._evalCorrelated(node, row);
    }
  }

  /**
   * 把 AST 中引用 CTE 名称的 FROM 项替换成对应的子查询（就地改写）。
   * map: 小写 CTE 名 -> 已展开的 select AST
   */
  /**
   * 判断某个 CTE 是否引用自身（因而需要递归求解）。
   * 自引用必须出现在 UNION / UNION ALL 的**递归项**（右侧）里；
   * 左侧（锚点）出现自引用无法终止，按普通 CTE 处理即可。
   */
  _cteIsRecursive(cte, key) {
    // 既接受 {select: ...}（CTE 节点），也接受裸 select 节点（UNION 链上的分支）。
    // 分支自身没有 union（链上最内层），所以只看「本分支内有没有自引用」，
    // 不要求存在 union —— 否则链上最后一个分支永远判不出递归。
    const sel = cte && cte.type === 'select' ? cte : (cte && cte.select);
    if (!sel) return false;
    let found = false;
    const visit = (n) => {
      if (found || !n || typeof n !== 'object') return;
      if (Array.isArray(n)) { for (const x of n) visit(x); return; }
      if (n.from) {
        for (const t of (n.from.tables || [])) {
          if (t && t.table && String(t.table).toLowerCase() === key) { found = true; return; }
        }
        for (const j of (n.from.joins || [])) {
          if (j && j.item && j.item.table && String(j.item.table).toLowerCase() === key) { found = true; return; }
        }
      }
      for (const k of Object.keys(n)) { if (k !== 'from') visit(n[k]); }
    };
    visit(sel);
    return found;
  }

  /**
   * 求解带递归 CTE 的 WITH 语句。
   *
   * 标准语义：递归 CTE = 锚点（anchor）SELECT UNION [ALL] 递归项 SELECT。
   * 递归项里的自身引用指向「到目前为止累积的所有行」，反复迭代直到不再产生新行。
   * UNION ALL 允许重复行与无限递归风险，故设迭代上限兜底。
   */
  async _execWithRecursiveCtes(statement, map, recursiveNames) {
    // 先把递归 CTE 逐个求值，结果作为「派生表」供后续 CTE 与主查询引用
    const resolved = new Map();
    for (const cte of statement.ctes) {
      const key = String(cte.name).toLowerCase();
      if (!recursiveNames.has(key)) {
        resolved.set(key, map.get(key));
        continue;
      }
      const rows = await this._evalRecursiveCte(cte, key, resolved);
      // 递归结果物化成派生表，主查询与其它 CTE 都能引用。
      // 保留输出列名（CTE 声明的列名清单或首行列名），外层才能按 alias 引用。
      const outCols = (cte.columns && cte.columns.length)
        ? cte.columns.slice()
        : Object.keys(rows[0] || { c0: 1 });
      const sub = { type: 'select', columns: outCols.map(c => ({ expr: c, alias: c })), _virtualSource: rows };
      resolved.set(key, sub);
    }
    // 主查询：把递归名替换成携带行数据的子查询
    const stmt = JSON.parse(JSON.stringify(statement.statement));
    const inject = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const x of node) inject(x); return; }
      if (node.type === 'select' && node.from) {
        const fix = (item) => {
          if (!item || !item.table) return;
          const k = String(item.table).toLowerCase();
          if (!resolved.has(k)) return;
          if (process.env.JSQL_DEBUG) console.error('[dbg] fix hit:', k, 'alias=', item.alias);
          const src = resolved.get(k);
          if (src && src._virtualSource) {
            // 保留别名并清掉 table 名，否则外层 `FROM c c1` 找不到物化结果
            item.subquery = JSON.parse(JSON.stringify(src));
            item.alias = item.alias || item.table;
            delete item.table;
          } else {
            item.subquery = JSON.parse(JSON.stringify(src));
            item.alias = item.alias || item.table;
            delete item.table;
          }
        };
        for (const t of (node.from.tables || [])) fix(t);
        for (const j of (node.from.joins || [])) fix(j.item);
      }
      for (const k of Object.keys(node)) { if (k !== 'from') inject(node[k]); }
    };
    inject(stmt);
    if (process.env.JSQL_DEBUG) console.error('[dbg] inject done, FROM=', JSON.stringify(stmt.from));
    return await this.execute(stmt);
  }

  /**
   * #472：递归项里把 `WHERE e.mgr IN (SELECT id FROM h)` 提升为 `JOIN h ON e.mgr=h.id`。
   * 这样投影里的 `h.d`（递归 CTE 的列）才有作用域可解析；否则 h 只存在于
   * IN 子查询内部，外层投影引用 h.d 报 no such column，子女行递归列全为 NULL。
   * 仅在「IN 子查询的 FROM 是递归表自身」且「投影确实引用了该别名」时改写。
   */
  _promoteRecursiveInToJoin(step, key) {
    if (!step || !step.where || !step.from) return;
    const alias = key.toLowerCase();
    const refsRecursive = (node) => {
      if (!node || typeof node !== 'object') return false;
      if (Array.isArray(node)) return node.some(refsRecursive);
      if (node.type === 'column' && typeof node.name === 'string' &&
          node.name.toLowerCase().startsWith(alias + '.')) return true;
      for (const k of Object.keys(node)) {
        if (node[k] && typeof node[k] === 'object' && refsRecursive(node[k])) return true;
      }
      return false;
    };
    const projRefs = (step.columns || []).some(c => refsRecursive(c));
    if (!projRefs) return;
    const inNode = step.where;
    if (inNode.type !== 'in' || !inNode.subquery || !inNode.subquery.from) return;
    const tables = inNode.subquery.from.tables || [];
    const selfTbl = tables.find(t => t && t.table && String(t.table).toLowerCase() === alias);
    if (!selfTbl) return;
    const subCol = (inNode.subquery.columns && inNode.subquery.columns[0] &&
      (inNode.subquery.columns[0].expr || '')) || 'id';
    const colName = String(typeof subCol === 'string' ? subCol : (subCol.name || '')).split('.').pop() || 'id';
    step.from.joins = step.from.joins || [];
    step.from.joins.push({
      type: 'inner',
      item: { table: key, alias: selfTbl.alias || key },
      on: { type: 'compare', op: '=',
        left: inNode.operand,
        right: { type: 'column', name: (selfTbl.alias || key) + '.' + colName } },
      natural: false,
    });
    step.where = null;
  }

  /** 迭代求解单个递归 CTE，返回全部累积行 */
  async _evalRecursiveCte(cte, key, resolved) {
    const sel = cte.select;
    // 兜底：UNION ALL 允许重复行，条件写错（如 WHERE 子句恒真）会导致无限增长。
    // 单看迭代次数不够 —— 每轮累积行数可能翻倍，1000 轮就是 2^1000 行，
    // 内存会先于迭代上限被打爆（实测 OOM）。所以同时限制总行数。
    const MAX_ITER = 1000;
    const MAX_ROWS = 100000;
    let accumulated = [];
    let recSel = null;          // 声明在 if 块外：循环里要用

    if (sel.union) {
      // UNION 链里可能有多个分支（`SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT n+1 FROM c`）。
      // 语义：含自身引用的分支是**递归项**（只能有一个，取最后一个），
      // 前面所有分支都是**锚点**，结果并入起始集。
      // 此前只拆一层（左侧当锚点、右侧当递归项），
      // 多个锚点时中间分支被当成递归项喂回 → 行数暴涨。
      const branches = [];
      let cur = sel;
      while (cur && cur.union) { branches.push(cur); cur = cur.union.select; }
      if (cur) branches.push(cur);   // 最内层（无 union）

      const selfRef = (n) => this._cteIsRecursive({ select: n }, key);
      const isRec = (n) => selfRef(n);
      // 最后一个含自引用的分支 = 递归项；其后的分支（若有）也并入锚点
      let recIdx = -1;
      branches.forEach((b, i) => { if (isRec(b)) recIdx = i; });
      let anchorBranches;
      if (recIdx === -1) { anchorBranches = branches; recSel = null; }
      else {
        anchorBranches = branches.slice(0, recIdx);
        recSel = branches[recIdx];
        // 递归项之后还挂着的分支（非标准写法）也当锚点，避免丢结果
        for (let i = recIdx + 1; i < branches.length; i++) anchorBranches.push(branches[i]);
      }

      // 执行锚点：逐个分支求值后合并
      const want = (cte.columns && cte.columns.length) || (sel.columns || []).length;
      for (const b of anchorBranches) {
        // 关键：分支是 UNION 链上的一节，可能还挂着更深的 union.select。
        // 只清 union=null 不够 —— 残留的深层分支里若含 FROM c 就会去查真实表。
        // 这里只取该分支自身的 SELECT（含它自己的 from/where/columns），
        // 其 union 指向的分支已在 branches 里单独处理。
        const anchorStmt = {
          type: 'select',
          columns: b.columns,
          from: b.from,
          where: b.where,
          groupBy: b.groupBy,
          having: b.having,
          orderBy: null,
          limit: null,
          offset: 0,
          union: null, intersect: null, except: null, rollup: null,
          aggregate: b.aggregate, distinct: b.distinct,
        };
        if (want) {
          anchorStmt.columns = (anchorStmt.columns || []).slice(0, want)
            .map((c, i) => ({ ...c, alias: (cte.columns && cte.columns[i]) || c.alias || ('c' + i) }));
        }
        const anchorRes = await this.executeSelect(anchorStmt);
        accumulated = accumulated.concat(anchorRes.rows.map(r => Object.assign({}, r)));
      }
      if (!recSel) return accumulated;
    } else {
      return [];
    }

    // 显式列名清单：把输出列改名，便于递归项引用
    if (cte.columns && cte.columns.length) {
      accumulated = accumulated.map((r) => {
        const keys = Object.keys(r);
        const out = {};
        cte.columns.forEach((c, idx) => { out[c] = r[keys[idx]]; });
        return out;
      });
    }

    const isAll = !!sel.union.all;
    // semi-naive 求值：每轮只对本轮「新增」的行做一次递归。
    // 若把全部累积行都喂回递归项，每行都会再产出一行 → 行数按轮次递增，
    // 结果里出现大量重复（1..5 会得到 1,2,2,3,2,3,3,4,…）。
    let frontier = accumulated;
    for (let iter = 0; iter < MAX_ITER; iter++) {
      if (frontier.length === 0) break;
      // 把自身引用换成「本轮新增的行」。
      // 只取递归项分支自身的 SELECT：它可能挂着更深的 union.select，
      // 整段丢给 executeSelect 会再跑一轮 UNION，把自引用当普通表查。
      const recBranch = JSON.parse(JSON.stringify(recSel));
      const step = {
        type: 'select',
        columns: recBranch.columns,
        from: recBranch.from,
        where: recBranch.where,
        groupBy: recBranch.groupBy,
        having: recBranch.having,
        orderBy: null, limit: null, offset: 0,
        union: null, intersect: null, except: null, rollup: null,
        aggregate: recBranch.aggregate, distinct: recBranch.distinct,
      };
      // #472：递归项用 IN (SELECT ... FROM 递归表) 且投影引用递归列时，
      // 提升为 JOIN，使 h.d 等项目列有作用域可解析。
      this._promoteRecursiveInToJoin(step, key);
      const bind = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { for (const x of node) bind(x); return; }
        if (node.type === 'select' && node.from) {
          const fix = (item) => {
            if (item && item.table && String(item.table).toLowerCase() === key) {
              item._virtualRows = frontier;
              item.alias = item.alias || item.table;
              delete item.table;
            }
          };
          for (const t of (node.from.tables || [])) fix(t);
          for (const j of (node.from.joins || [])) fix(j.item);
        }
        for (const k of Object.keys(node)) { if (k !== 'from') bind(node[k]); }
      };
      bind(step);
      // 递归项的输出列强制用 CTE 声明的列名 —— 表达式文本（'n + 1'）不能当列名，
      // 否则下一轮迭代取不到列。
      if (cte.columns && cte.columns.length) {
        step.columns = (step.columns || []).slice(0, cte.columns.length)
          .map((c, i) => ({ ...c, alias: cte.columns[i] }));
      }
      const res = await this.executeSelect(step);
      let next = res.rows.map(r => Object.assign({}, r));
      if (cte.columns && cte.columns.length) {
        next = next.map(r => {
          const keys = Object.keys(r);
          const out = {};
          cte.columns.forEach((c, idx) => { out[c] = r[keys[idx]]; });
          return out;
        });
      }
      if (!isAll) {
        const seen = new Set(accumulated.map(r => bigintJson.stringify(r)));
        next = next.filter(r => !seen.has(bigintJson.stringify(r)));
      }
      if (next.length === 0) break;
      // 超过行数上限说明递归条件写错（恒真），提前收手而不是撑爆内存
      if (accumulated.length + next.length > MAX_ROWS) {
        accumulated = accumulated.concat(next.slice(0, MAX_ROWS - accumulated.length));
        break;
      }
      accumulated = accumulated.concat(next);
      frontier = next;      // 下一轮只喂本轮新增的行
    }
    return accumulated;
  }

  _inlineCteRefs(node, map) {
    if (!node || typeof node !== 'object' || map.size === 0) return;
    if (Array.isArray(node)) {
      for (const n of node) this._inlineCteRefs(n, map);
      return;
    }
    if (node.type === 'select' && node.from) {
      const rewrite = (item) => {
        if (!item || !item.table) return;
        const key = String(item.table).toLowerCase();
        if (!map.has(key)) return;
        const sub = JSON.parse(JSON.stringify(map.get(key)));
        item.subquery = sub;
        item.alias = item.alias || item.table;
        delete item.table;
      };
      for (const t of (node.from.tables || [])) rewrite(t);
      for (const j of (node.from.joins || [])) rewrite(j.item);
      // 派生表 / JOIN 右侧派生表内层 SELECT 仍可能引用顶层 CTE，需递归内联进去，
      // 否则内层按真实表查找报 1146。
      for (const t of (node.from.tables || [])) this._inlineCteRefs(t.subquery, map);
      for (const j of (node.from.joins || [])) this._inlineCteRefs(j.item && j.item.subquery, map);
    }
    for (const k of Object.keys(node)) {
      if (k === 'from') continue;                    // 已单独处理，避免重复改写
      const v = node[k];
      if (v && typeof v === 'object') this._inlineCteRefs(v, map);
    }
  }

  /**
   * 计算 SELECT 列表中的窗口函数列，把结果直接写回每一行（键名为输出列名）。
   * 放在 WHERE / GROUP BY / HAVING 之后、ORDER BY / LIMIT 之前，符合 SQL 求值顺序。
   */
  _computeWindows(statement, rows) {
    // #526：不能在空表时提前返回——LAG/LEAD 负偏移的解析期校验必须执行。
    // 空表时 specs 收集照常进行，后续逐行循环自然为空，无副作用。
    const specs = [];
    // 校验 LAG/LEAD 的 offset（第二个参数）为负数字面量时在解析期就拒绝，
    // 与求值期 9852 的校验一致，避免空表时绕过。
    const checkLagLeadOffset = (spec, fn) => {
      if (fn !== 'LAG' && fn !== 'LEAD') return;
      const args = spec && (spec.args || (spec.column && spec.column.type === 'arglist' ? spec.column.items : null));
      const off = args && args[1];
      const negLiteral = off && off.type === 'negate' && off.operand &&
        off.operand.type === 'value' && typeof off.operand.value === 'number';
      if ((off && off.type === 'value' && typeof off.value === 'number' && off.value < 0) || negLiteral) {
        throw createError('ER_PARSE_ERROR', `${fn} offset must be a non-negative integer`);
      }
    };
    // #515：窗口聚合可能被包在标量函数/算术里（COALESCE(SUM(x) OVER(...),0)、
    // SUM(x) OVER(...) + 0）。递归遍历表达式树收集所有带 OVER 的节点，
    // 逐个求值并写回行上的唯一键；投影时 resolveOperand 通过该键读取窗口值，
    // 从而保留逐行/分区语义，不会塌缩成整表聚合。
    const collectNested = (node, col) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const n of node) collectNested(n, col); return; }
      if (node.over) {
        const over = node.over;
        if (over.windowName && !(statement.window && statement.window[over.windowName])) {
          throw createError('ER_PARSE_ERROR', `Unknown window '${over.windowName}'`);
        }
        const fn = node.type === 'aggregate' ? String(node.fn)
          : (node.type === 'func' ? String(node.name).toUpperCase() : '');
        checkLagLeadOffset(node, fn);
        const key = '__win_nested_' + specs.length;
        node.__winKey = key;
        specs.push({ col, spec: node, over, fn, key, name: scalarColumnName(col),
          distinct: !!(node.distinct), ignoreNulls: node.nullHandling === 'ignore' });
        // 不再深入该窗口节点的子树：内层参数按普通行值解析即可。
        return;
      }
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (v && typeof v === 'object' && k !== 'over') collectNested(v, col);
      }
    };
    for (const c of statement.columns) {
      const sc = c.scalar;
      const over = (sc && sc.over) || c.over;
      if (over) {
        // #528：未定义的命名窗口不能静默回退成 OVER ()，MySQL 报未知窗口
        if (over.windowName && !(statement.window && statement.window[over.windowName])) {
          throw createError('ER_PARSE_ERROR', `Unknown window '${over.windowName}'`);
        }
        const fn = sc && sc.type === 'aggregate' ? String(sc.fn)
          : (sc && sc.type === 'func' ? String(sc.name).toUpperCase()
            : String(c.aggregate || '').toUpperCase());
        checkLagLeadOffset(sc, fn);
        const key = c.alias || ('__win_' + specs.length);
        c._windowKey = key;
        specs.push({ col: c, spec: sc, over, fn, key, name: scalarColumnName(c),
          distinct: !!(sc && sc.distinct) || !!c.distinct,
          ignoreNulls: !!(sc && sc.nullHandling === 'ignore') });
      } else if (sc || c.caseExpr) {
        // #515：顶层不是窗口，但表达式树里可能嵌着窗口聚合。
        collectNested(sc || c.caseExpr, c);
      }
    }
    if (specs.length === 0) return rows;
    const toNode = (x) => !x ? null : (typeof x === 'string' ? { type: 'column', name: x } : x);

    for (const w of specs) {
      const partBy = w.over.partitionBy || [];
      const orderBy = w.over.orderBy || [];
      // 分区
      const buckets = new Map();
      rows.forEach((r, idx) => {
        const key = partBy.length
          ? partBy.map(p => JSON.stringify(sqlGroupKeyNormalize(resolveOperand(p, r, this.ctx)))).join('')
          : '';
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(idx);
      });

      for (const idxs of buckets.values()) {
        let ordered = idxs.slice();
        if (orderBy.length) {
          ordered = ordered.slice().sort((ia, ib) => {
            const ra = rows[ia], rb = rows[ib];
            for (const o of orderBy) {
              const av = resolveOperand(o.column, ra, this.ctx);
              const bv = resolveOperand(o.column, rb, this.ctx);
              const d = compareSqlValues(av, bv, o.dir, o.nulls);
              if (d !== 0) return d;
            }
            return ia - ib;
          });
        }
        // 帧范围（ROWS 帧；RANGE 在当前实现下退化为整个分区，保守处理）
        const frameIdx = (i) => {
          const f = w.over.frame;
          if (!f) {
            // 没显式写帧时的默认帧，按 SQL 标准分两种情况：
            //   有 ORDER BY → RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            //   无 ORDER BY → 整个分区
            //
            // 此前一律返回整个分区，于是
            //   SUM(sal) OVER (PARTITION BY dept ORDER BY id)
            // 得到的是分区总和（500）而不是累计值（100/300/500）。
            //
            // 用 RANGE 而非 ROWS 语义：ORDER BY 值相同的行互为 peer，
            // 要一并纳入当前行（这正是 RANGE 与 ROWS 的区别）。
            if (!orderBy.length) return { start: 0, end: ordered.length - 1 };
            const curKey = this._windowPeerKey(rows[ordered[i]], orderBy, this.ctx);
            let end = i;
            while (end + 1 < ordered.length &&
                   this._windowPeerKey(rows[ordered[end + 1]], orderBy, this.ctx) === curKey) {
              end++;
            }
            return { start: 0, end };
          }
          let start = 0, end = ordered.length - 1;
          // #399：RANGE 帧按排序键的数值区间取 peer，ROWS 才按行号偏移
          if (String(f.unit || '').toUpperCase() === 'RANGE' && orderBy.length) {
            const ov = orderBy[0];
            const cur = resolveOperand(ov.column, rows[ordered[i]], this.ctx);
            const curNum = cur == null ? null : Number(cur);
            // #audit7 H2-14：排序键为文本 / 日期串等非数值时，Number() 得 NaN，
            // 数值区间比较恒为 false 会把帧掏空成空集（聚合恒 NULL）。
            // 这类键改按排序序上的 peer 区间取帧：起点跟随起始边界，终点跟随
            // 当前行所在 peer 组的最后一行（与默认 RANGE 帧口径一致）。
            if (cur == null || !Number.isFinite(curNum)) {
              const curKey = this._windowPeerKey(rows[ordered[i]], orderBy, this.ctx);
              let ps = i;
              while (ps - 1 >= 0 &&
                this._windowPeerKey(rows[ordered[ps - 1]], orderBy, this.ctx) === curKey) ps--;
              let pe = i;
              while (pe + 1 < ordered.length &&
                this._windowPeerKey(rows[ordered[pe + 1]], orderBy, this.ctx) === curKey) pe++;
              // 非数值键无法做数值偏移：起始边界取 peer 起点（unbounded preceding 从 0），
              // 结束边界取 peer 终点（unbounded following 到分区末尾）。
              const start = (f.start && f.start.type === 'unbounded') ? 0 : ps;
              const end = (f.end && f.end.type === 'unbounded') ? ordered.length - 1 : pe;
              return { start, end };
            }
            const base = curNum;
            const bound = (b, isStart) => {
              if (!b) return isStart ? -Infinity : Infinity;
              if (b.type === 'unbounded') return b.direction === 'preceding' ? -Infinity : Infinity;
              if (b.type === 'currentRow') return base;
              return base + (b.direction === 'preceding' ? -1 : 1) * Number(b.value);
            };
            const lo = bound(f.start, true), hi = bound(f.end, false);
            const inRange = (r) => {
              const v = resolveOperand(ov.column, r, this.ctx);
              const n = v == null ? 0 : Number(v);
              return n >= lo && n <= hi;
            };
            while (start < ordered.length && !inRange(rows[ordered[start]])) start++;
            while (end >= 0 && !inRange(rows[ordered[end]])) end--;
            return { start, end };
          }
          const apply = (b, isStart) => {
            if (!b) return isStart ? 0 : ordered.length - 1;
            if (b.type === 'unbounded') return b.direction === 'preceding' ? 0 : ordered.length - 1;
            if (b.type === 'currentRow') return i;
            return b.direction === 'preceding' ? i - b.value : i + b.value;
          };
          start = apply(f.start, true);
          end = apply(f.end, false);
          return { start: Math.max(0, start), end: Math.min(ordered.length - 1, end) };
        };

        const argNode = toNode((w.spec && (w.spec.column || (w.spec.args && w.spec.args[0]))) || w.col.column || w.col.expr);
        const valAt = (rowIdx, node) => {
          const r = rows[rowIdx];
          // #525：窗口参数里嵌套的聚合（SUM(MAX(x)) OVER ()）应先按当前分组求值
          if (node && node.type === 'aggregate') {
            return this._aggValue(r._group || [r], node.fn, node.column, node.distinct, node.separator, node.orderBy);
          }
          if (node && containsAggregateNode(node)) {
            const nested = JSON.parse(JSON.stringify(node));
            this._replaceAggregates(nested, r._group || [r]);
            return projectScalar(resolveOperand(nested, r, this.ctx));
          }
          return resolveOperand(node || { type: 'value', value: 1 }, r, this.ctx);
        };
        // IGNORE NULLS：在帧内按方向跳过 NULL 值，返回首个非 NULL 行的下标；无则 -1。
        const skipNulls = (start, end, step) => {
          for (let i = start; i >= Math.min(start, end) && i <= Math.max(start, end); i += step) {
            const vv = valAt(ordered[i], argNode);
            if (vv !== null && vv !== undefined) return i;
          }
          return -1;
        };

        // #102：RANK 值按需计算，PERCENT_RANK / CUME_DIST 复用
        const rankAt = (pos) => {
          let rank = 1;
          for (let k = 0; k < pos; k++) {
            if (this._windowPeerCmp(rows[ordered[k]], rows[ordered[pos]], orderBy, this.ctx) !== 0) rank++;
          }
          return rank;
        };

        ordered.forEach((rowIdx, pos) => {
          let v = null;
          switch (w.fn) {
            case 'ROW_NUMBER': v = pos + 1; break;
            case 'RANK': v = rankAt(pos); break;
            case 'PERCENT_RANK': {
              // (rank - 1) / (total_rows - 1)，单行 / 无 ORDER BY 分区返回 0
              const rank = rankAt(pos);
              const total = ordered.length;
              v = total > 1 ? (rank - 1) / (total - 1) : 0;
              break;
            }
            case 'CUME_DIST': {
              // 分区内 值 <= 当前行 的行数占比（所有 peer 同值）
              const total = ordered.length;
              const curKey = this._windowPeerKey(rows[rowIdx], orderBy, this.ctx);
              let end = pos;
              while (end + 1 < total &&
                     this._windowPeerKey(rows[ordered[end + 1]], orderBy, this.ctx) === curKey) end++;
              v = total > 0 ? (end + 1) / total : null;
              break;
            }
            case 'DENSE_RANK': {
              // 1 + 排在本行之前的不同取值个数（同值并列，不跳号）
              const curKey = this._windowPeerKey(rows[rowIdx], orderBy, this.ctx);
              const seen = new Set();
              for (let k = 0; k < pos; k++) {
                const kk = this._windowPeerKey(rows[ordered[k]], orderBy, this.ctx);
                if (kk !== curKey) seen.add(kk);
              }
              v = seen.size + 1;
              break;
            }
            case 'NTILE': {
              const n = w.spec && w.spec.args && w.spec.args[0] ? Number(resolveOperand(w.spec.args[0], rows[rowIdx], this.ctx)) : 1;
              // 标准 NTILE 桶数必须是正整数：0 / 负数 / 非整数 / 非数值都不能被静默钳成合法桶数。
              if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
                throw createError('ER_PARSE_ERROR', `NTILE argument must be a positive integer, got ${String(resolveOperand(w.spec.args[0], rows[rowIdx], this.ctx))}`);
              }
              const bucketsN = n;
              // #343：标准 NTILE 是「前 len % n 桶各多一行」，不是等比例切分。
              // 等比例在 n > len 时会把桶号跳着用完（5 行分 10 桶 → 1,3,5,7,9）。
              const rowsN = ordered.length;
              const base = Math.floor(rowsN / bucketsN);
              const rem = rowsN % bucketsN;
              const wide = base + 1;
              if (pos < rem * wide) v = Math.floor(pos / wide) + 1;
              else v = base === 0 ? rowsN : rem + Math.floor((pos - rem * wide) / base) + 1;
              v = Math.min(bucketsN, v);
              break;
            }
            case 'LAG':
            case 'LEAD': {
              const off = w.spec && w.spec.args && w.spec.args[1] ? Number(resolveOperand(w.spec.args[1], rows[rowIdx], this.ctx)) : 1;
              // #526：SQL 标准禁止负偏移，不能默默交换 LAG/LEAD 方向
              if (!Number.isFinite(off) || off < 0) {
                throw createError('ER_PARSE_ERROR', `${w.fn} offset must be a non-negative integer`);
              }
              const f = frameIdx(pos);
              let target = w.fn === 'LAG' ? pos - off : pos + off;
              if (w.ignoreNulls) {
                target = -1;
                if (w.fn === 'LAG') {
                  for (let i = pos - off; i >= f.start; i--) { if (valAt(ordered[i], argNode) !== null && valAt(ordered[i], argNode) !== undefined) { target = i; break; } }
                } else {
                  for (let i = pos + off; i <= f.end; i++) { if (valAt(ordered[i], argNode) !== null && valAt(ordered[i], argNode) !== undefined) { target = i; break; } }
                }
              }
              if (target < 0 || target >= ordered.length) {
                v = w.spec && w.spec.args && w.spec.args[2] ? resolveOperand(w.spec.args[2], rows[rowIdx], this.ctx) : null;
              } else {
                v = valAt(ordered[target], argNode);
              }
              break;
            }
            case 'FIRST_VALUE':
            case 'LAST_VALUE': {
              const f = frameIdx(pos);
              let t = w.fn === 'FIRST_VALUE' ? f.start : f.end;
              if (w.ignoreNulls) {
                t = w.fn === 'FIRST_VALUE' ? skipNulls(f.start, f.end, 1) : skipNulls(f.end, f.start, -1);
              }
              v = t >= 0 ? valAt(ordered[t], argNode) : null;
              break;
            }
            case 'NTH_VALUE': {
              // #513：MySQL 8.0 标准窗口函数——取当前窗口帧内第 N 行的实参数值。
              // N 是第 2 个参数（1-based），从 w.spec.args[1] 解析；帧内不足 N 行返回 NULL。
              const f = frameIdx(pos);
              let n = 1;
              let nValid = true;
              const nArg = w.spec && w.spec.args && w.spec.args[1];
              if (nArg != null) {
                const raw = Number(resolveOperand(nArg, rows[rowIdx], this.ctx));
                if (Number.isInteger(raw) && raw >= 1) n = raw;
                else nValid = false;
              }
              // MySQL 语义：N 必须是 ≥1 的整数；N≤0 或非整数不得回退到首行，结果为 NULL。
              if (!nValid) { v = null; break; }
              let t;
              if (w.ignoreNulls) {
                let cnt = 0; t = -1;
                for (let i = f.start; i <= f.end; i++) {
                  if (valAt(ordered[i], argNode) !== null && valAt(ordered[i], argNode) !== undefined) {
                    cnt++;
                    if (cnt === n) { t = i; break; }
                  }
                }
              } else {
                t = f.start + (n - 1);
              }
              v = t >= 0 && t <= f.end ? valAt(ordered[t], argNode) : null;
              break;
            }
            case 'COUNT':
            case 'SUM':
            case 'AVG':
            case 'MIN':
            case 'MAX':
            case 'GROUP_CONCAT': {
              const f = frameIdx(pos);
              const idxSlice = ordered.slice(f.start, f.end + 1);
              let slice = idxSlice.map(i => rows[i]);
              let aggColumn = argNode;
              // #525：SUM(MAX(x)) OVER () 这类嵌套聚合要先按分组算出内层值，
              // 再在窗口帧上对外层聚合，不能直接把聚合节点当操作数解析。
              if (argNode && (argNode.type === 'aggregate' || containsAggregateNode(argNode))) {
                slice = idxSlice.map(i => ({ __aggv: valAt(i, argNode) }));
                aggColumn = { type: 'column', name: '__aggv' };
              }
              v = this._aggValue(slice, w.fn, aggColumn,
                !!(w.distinct || (w.spec && w.spec.distinct)),
                w.spec && w.spec.separator, w.spec && w.spec.orderBy,
                (w.spec && w.spec.filter) || (w.col && w.col.filter));
              break;
            }
            // #524：通用聚合族（STDDEV/VAR/BIT/JSON 聚合）也要走窗口帧，
            // 不能因为没有专用分支就塌缩成整表聚合或返回 NULL。
            case 'STDDEV': case 'STD': case 'STDDEV_POP': case 'STDDEV_SAMP':
            case 'VARIANCE': case 'VAR_POP': case 'VAR_SAMP':
            case 'BIT_AND': case 'BIT_OR': case 'BIT_XOR':
            case 'JSON_ARRAYAGG': case 'JSON_OBJECTAGG': {
              const f = frameIdx(pos);
              const slice = ordered.slice(f.start, f.end + 1).map(i => rows[i]);
              const multi = w.spec && w.spec.args && w.spec.args.length > 1
                ? { type: 'arglist', items: w.spec.args } : argNode;
              v = this._aggValue(slice, w.fn, multi,
                !!(w.distinct || (w.spec && w.spec.distinct)),
                w.spec && w.spec.separator, w.spec && w.spec.orderBy,
                (w.spec && w.spec.filter) || (w.col && w.col.filter));
              break;
            }
            default: v = null;
          }
          rows[rowIdx][w.key] = v;
        });
      }
    }
    return rows;
  }

  _windowPeerKey(row, orderBy, ctx) {
    if (!orderBy.length) return '';
    // null 与 undefined 视为同一取值（都是 SQL NULL），否则二者会被当成不同 peer
    const norm = (v) => (v === null || v === undefined ? 'null' : JSON.stringify(v));
    return orderBy.map(o => norm(resolveOperand(o.column, row, ctx))).join('');
  }

  _windowPeerCmp(rowA, rowB, orderBy, ctx) {
    if (!orderBy.length) return 0;
    for (const o of orderBy) {
      const av = resolveOperand(o.column, rowA, ctx);
      const bv = resolveOperand(o.column, rowB, ctx);
      const d = compareSqlValues(av, bv, o.dir, o.nulls);
      if (d !== 0) return d;
    }
    return 0;
  }

  _subQueryRows(res) {
    return res.rows.map(r => {
      if (Array.isArray(r)) {
        const obj = {};
        res.columns.forEach((c, i) => { obj[c] = r[i]; });
        return obj;
      }
      return Object.assign({}, r);
    });
  }

  // 集合返回函数（SRF）物化成单行结果集：generate_series(start,end[,step]) / unnest(array)。
  _materializeSrf(fn) {
    const name = String(fn.name || '').toLowerCase();
    const argVals = (fn.args || []).map(a => resolveOperand(a, null, this.ctx));
    const col = name;
    let values = [];
    if (name === 'generate_series') {
      const start = Number(argVals[0]);
      const end = Number(argVals[1]);
      const step = argVals.length > 2 && Number.isFinite(Number(argVals[2])) ? Number(argVals[2]) : 1;
      if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(step) && step !== 0) {
        for (let v = start; step > 0 ? v <= end : v >= end; v += step) values.push(v);
      }
    } else if (name === 'unnest') {
      const a = argVals[0];
      values = Array.isArray(a) ? a.slice() : (a == null ? [] : [a]);
    } else {
      const err = new Error(`FUNCTION ${name}() does not exist`);
      err.sqlState = '42883';
      throw err;
    }
    return { columns: [col], rows: values.map(v => ({ [col]: v })) };
  }

  /**
   * 把 FROM 中引用视图的表名展开为视图定义里的子查询（就地改写）。
   * 与 CTE 一样走子查询内联，不需要引擎侧物化视图。
   */
  _expandViews(statement, depth = 0) {
    const views = this.engine && this.engine._views;
    if (!views || !statement || !statement.from) return statement;
    if (depth > 16) throw new Error('View nesting too deep — possible circular view definition');
    const rewrite = (item) => {
      if (!item || !item.table) return;
      const v = views[String(item.table).toLowerCase()];
      if (!v) return;
      const sub = JSON.parse(JSON.stringify(v.select));
      if (v.columns && v.columns.length) {
        // #575：视图列名清单是输出列名，无条件覆盖内层 SELECT 别名
        sub.columns.forEach((c, i) => { if (v.columns[i]) c.alias = v.columns[i]; });
      }
      this._expandViews(sub, depth + 1);       // 视图里再引用视图
      item.subquery = sub;
      item.alias = item.alias || item.table;
      delete item.table;
    };
    for (const t of (statement.from.tables || [])) rewrite(t);
    for (const j of (statement.from.joins || [])) rewrite(j.item);
    return statement;
  }

  // audit15 A-03：判断视图是否为可更新视图（单表、非聚合、无 DISTINCT/GROUP BY/连接/集合运算、投影为裸列）。
  // 返回 { baseTable, colMap: Map<viewCol(lower)->baseCol> }；不是视图返回 null；不可更新抛 ER_NON_UPDATABLE_VIEW。
  /**
   * audit21 S1-14：建视图 DDL 阶段校验 SELECT 引用的基表/列存在。
   * 单表视图校验裸列；多表/连接只校验表存在（列归属歧义留给执行期）。
   */
  async _validateViewSource(select) {
    if (!select || !select.from) return;
    const items = (select.from.tables || []).filter(t => t && !t.subquery);
    const joinItems = (select.from.joins || []).map(j => j && j.item && !j.item.subquery ? j.item : null).filter(Boolean);
    const baseSchemas = {};
    const resolveSchema = async (tName) => {
      const asView = this.engine._views && this.engine._views[String(tName).toLowerCase()];
      const asTable = this.engine.hasTable
        ? await this.engine.hasTable(tName)
        : !!(this.engine._tables && this.engine._tables[tName]);
      if (!asView && !asTable) throw createError('ER_NO_SUCH_TABLE', tName);
      return asView ? this._viewOutputColumns(asView) : await this._schemaOf(tName);
    };
    for (const item of items) {
      if (!item.table) continue;
      baseSchemas[String(item.table).toLowerCase()] = await resolveSchema(item.table);
    }
    for (const item of joinItems) {
      if (!item.table) continue;
      baseSchemas[String(item.table).toLowerCase()] = await resolveSchema(item.table);
    }
    // 仅单表视图校验裸列；多表/连接存在列归属歧义，留给执行期解析。
    const allTables = items.map(i => i.table).concat(joinItems.map(i => i.table));
    if (allTables.length === 1) {
      const schema = baseSchemas[allTables[0].toLowerCase()] || {};
      const known = new Set(Object.keys(schema).map(k => k.toLowerCase()));
      for (const c of (select.columns || [])) {
        const bare = c.scalar && c.scalar.type === 'column' ? c.scalar.name
          : (typeof c.expr === 'string' ? c.expr : (c.expr && c.expr.name));
        if (!bare || bare === '*' || bare.endsWith('.*')) continue;
        const parts = String(bare).split('.');
        const col = parts[parts.length - 1].toLowerCase();
        if (!known.has(col)) throw createError('ER_BAD_FIELD_ERROR', bare, allTables[0]);
      }
    }
  }

  /** 视图对外暴露的输出列名集合（供视图-on-view 的来源列校验）。 */
  _viewOutputColumns(view) {
    const selCols = (view.select && view.select.columns) || [];
    const names = (view.columns && view.columns.length)
      ? view.columns
      : selCols.map(c => c.alias || (typeof c.expr === 'string' ? c.expr : (c.expr && c.expr.name)));
    const out = {};
    for (const n of names) if (n) out[n] = true;
    return out;
  }

  _resolveUpdatableView(name) {
    const views = this.engine && this.engine._views;
    if (!views) return null;
    const v = views[String(name).toLowerCase()];
    if (!v) return null;
    const sel = v.select;
    const reasons = [];
    if (!sel || !sel.from) reasons.push('no FROM');
    if (sel.distinct) reasons.push('DISTINCT');
    if (sel.groupBy || sel.having) reasons.push('GROUP BY/HAVING');
    if (sel.union || sel.intersect || sel.except) reasons.push('set operation');
    const from = sel.from;
    const baseItem = from && from.tables && from.tables.length === 1 ? from.tables[0] : null;
    if (!baseItem || baseItem.subquery || !baseItem.table || (from.joins && from.joins.length)) {
      reasons.push('multi-table/join');
    }
    const colMap = new Map();
    const selCols = sel.columns || [];
    // 显式列名清单（CREATE VIEW v(a,b) AS ...）覆盖内层 SELECT 别名，与 _expandViews 口径一致。
    const viewNames = (v.columns && v.columns.length)
      ? v.columns
      : selCols.map(c => c.alias || (typeof c.expr === 'string' ? c.expr : (c.expr && c.expr.name)));
    selCols.forEach((c, i) => {
      const baseCol = typeof c.expr === 'string' ? c.expr : (c.expr && c.expr.name);
      // scalar 是裸列镜像（type 'column'）时允许；函数/算术/CASE 等标量表达式视为计算列。
      const scalarIsComputed = c.scalar && c.scalar.type && c.scalar.type !== 'column';
      if (c.aggregate || c.caseExpr || scalarIsComputed || c.over || !baseCol) { reasons.push('computed column'); return; }
      const viewCol = viewNames[i] || baseCol;
      colMap.set(String(viewCol).toLowerCase(), String(baseCol));
    });
    if (reasons.length) {
      throw createError('ER_NON_UPDATABLE_VIEW', `${v.name} (${reasons.join(', ')})`);
    }
    return { baseTable: baseItem.table, colMap };
  }

  /**
   * S1-02：可更新视图 WITH CHECK OPTION 校验。写回基表前按视图谓词重新求值合并后的新行；
   * 新行不再满足 WHERE 谓词时抛 1369 ER_VIEW_CHECK_FAILED。视图无可更新谓词（无 WHERE）则放行。
   */
  _checkViewCheckOption(viewRes, viewName, mergedRow) {
    const views = this.engine && this.engine._views;
    if (!views || !viewRes) return;
    const v = views[String(viewName).toLowerCase()];
    if (!v || !v.checkOption || !v.select || !v.select.where) return;
    const row = {};
    for (const [viewCol, baseCol] of viewRes.colMap) {
      row[baseCol] = mergedRow[baseCol] !== undefined ? mergedRow[baseCol] : mergedRow[viewCol];
    }
    for (const [k, val] of Object.entries(mergedRow || {})) row[k] = val;
    let ok;
    try {
      ok = evaluateExpr(v.select.where, row, this.ctx);
    } catch (_) {
      ok = false;
    }
    if (!ok) throw createError('ER_VIEW_CHECK_FAILED', v.name);
  }

  // 把 DML 条件表达式里引用视图输出列的节点改写到基表列名。
  _rewriteViewColumns(node, colMap) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) this._rewriteViewColumns(x, colMap); return; }
    if (node.type === 'column') {
      const parts = String(node.name).split('.');
      const bare = parts[parts.length - 1].toLowerCase();
      const base = colMap.get(bare);
      if (base) node.name = base;
      return;
    }
    for (const k of Object.keys(node)) this._rewriteViewColumns(node[k], colMap);
  }

  // 赋值列（字符串，可带视图别名前缀）映射到基表列名；不在视图列映射内则原样返回。
  _rewriteViewAssignmentCol(col, colMap) {
    const parts = String(col).split('.');
    const bare = parts[parts.length - 1].toLowerCase();
    const base = colMap.get(bare);
    return base || String(col);
  }

  /**
   * 组合查询（UNION/INTERSECT/EXCEPT）尾部的 ORDER BY / LIMIT / OFFSET（#57）。
   * 此时 rows 已是投影后的数组，排序键按左分支列名或 1-based 列序号解析。
   */
  _finalizeSetOp(rows, columns, statement) {
    let out = rows;
    const orderBy = statement.orderBy;
    if (Array.isArray(orderBy) && orderBy.length) {
      const idxOf = (name) => {
        const n = String(name).toLowerCase();
        for (let i = 0; i < columns.length; i++) {
          if (String(columns[i]).toLowerCase() === n) return i;
        }
        return -1;
      };
      const objOf = (r) => {
        if (r && !Array.isArray(r) && typeof r === 'object') return r;
        const o = {};
        for (let i = 0; i < columns.length; i++) o[columns[i]] = r ? r[i] : undefined;
        return o;
      };
      const keyed = out.map((r, i) => ({ r, i, o: objOf(r) }));
      const keyOf = (entry, o) => {
        const c = o.column;
        if (typeof c === 'number') {
          if (c >= 1 && c <= columns.length) return entry.r[c - 1];
          const e = createError('ER_BAD_FIELD_ERROR', `ORDER BY position ${c}`, 'order statement');
          e.message = `ORDER BY position ${c} is out of range`;
          throw e;
        }
        if (typeof c === 'string' || (c && (c.type === 'column' || (c.type === 'value' && typeof c.value === 'number')))) {
          if (c && c.type === 'value') {
            const n = Number(c.value);
            if (n >= 1 && n <= columns.length) return entry.r[n - 1];
            const e = createError('ER_BAD_FIELD_ERROR', `ORDER BY position ${n}`, 'order statement');
            e.message = `ORDER BY position ${n} is out of range`;
            throw e;
          }
          const name = typeof c === 'string' ? c : c.name;
          const idx = idxOf(name);
          if (idx === -1) throw new Error(`no such column: ${name}`);
          return entry.r[idx];
        }
        // 表达式排序：按列名构造对象后求值
        return resolveOperand(c, entry.o, this.ctx);
      };
      keyed.sort((a, b) => {
        for (const o of orderBy) {
          const d = compareSqlValues(keyOf(a, o), keyOf(b, o), o.dir, o.nulls);
          if (d !== 0) return d;
        }
        return a.i - b.i;
      });
      let seq = keyed;
      if (statement.offset) seq = seq.slice(statement.offset);
      let base = (statement.limit !== null && statement.limit !== undefined) ? seq.slice(0, statement.limit) : seq;
      // WITH TIES：与第 n 行排序键并列的后续行一并返回（MySQL 8.0.21 / SQL:2008）。
      if (statement.limitWithTies && (statement.limit !== null && statement.limit !== undefined) &&
          orderBy && orderBy.length && base.length > 0) {
        const lastEntry = base[base.length - 1];
        const lastKey = orderBy.map(o => keyOf(lastEntry, o));
        const tied = seq.slice(base.length).filter(e =>
          orderBy.every((o, i) => compareSqlValues(keyOf(e, o), lastKey[i], o.dir, o.nulls) === 0));
        base = base.concat(tied);
      }
      out = base.map(x => x.r);
    } else {
      if (statement.offset) out = out.slice(statement.offset);
      if (statement.limit !== null && statement.limit !== undefined) out = out.slice(0, statement.limit);
    }
    return out;
  }

  // audit17 U8-02/U8-07：按输出列名找到表 schema 中的列定义（支持 t.col / 别名 / JOIN 右表）
  _defForOutputColumn(name, schema) {
    if (!name || name === '*') return null;
    const s = String(name);
    if (s.includes('.')) {
      const p = s.slice(0, s.lastIndexOf('.'));
      const col = s.slice(s.lastIndexOf('.') + 1);
      for (const [k, sc] of (this._curJoinSchemas || new Map())) {
        if (String(k).toLowerCase() === p.toLowerCase() && sc && sc[col]) return sc[col];
      }
      if (schema && schema[col]) return schema[col];
      return null;
    }
    if (schema && schema[s]) return schema[s];
    for (const sc of (this._curJoinSchemas || new Map()).values()) {
      if (sc && sc[s]) return sc[s];
    }
    return null;
  }

  async executeSelect(statement) {
    // 记录 SELECT 嵌套深度：顶层 WHERE 的限定别名按严格校验，嵌套子查询放行外层别名引用
    // （相关子查询在校验阶段 __outer 尚未挂上，不能把外层别名误判成拼错的别名）。
    this._selectDepth = (this._selectDepth || 0) + 1;
    try {
      return await this._executeSelect(statement);
    } finally {
      this._selectDepth = Math.max(0, (this._selectDepth || 1) - 1);
    }
  }

  // audit11 C/01：纯 COUNT(*)（含 COUNT(1) 之外的无参计数）整表计数轻量路径。
  // 仅当语句是「单表、无 JOIN/WHERE/GROUP BY/HAVING/DISTINCT、投影列全部为
  // 无参 COUNT」时命中，直接调存储层 count；其余场景返回 null 走通用物化路径。
  async _countStarFastPath(statement) {
    if (!statement.from || !this.engine || typeof this.engine.count !== 'function') return null;
    if (statement.where || statement.having || statement.groupBy || statement.distinct) return null;
    if (statement.from.joins && statement.from.joins.length) return null;
    const tables = statement.from.tables || [];
    if (tables.length !== 1) return null;
    const item = tables[0];
    if (!item || !item.table || item.subquery || item._virtualRows) return null;
    const cols = statement.columns || [];
    if (!cols.length) return null;
    const isStarCol = (col) => !col || (typeof col === 'object' && col.type === 'star');
    for (const c of cols) {
      if (c.aggregate !== 'COUNT') return null;
      if (c.distinct || c.over || c.window || c.scalar || c.caseExpr || c.filter) return null;
      if (!isStarCol(c.column)) return null;
    }
    const tableName = item.table;
    const n = await this.engine.count(tableName);
    const outCols = cols.map(c => scalarColumnName(c));
    let aggRows = [cols.map(() => n)];
    if (statement.limit !== null) {
      const start = statement.offset || 0;
      aggRows = (statement.limit <= 0 || start >= aggRows.length) ? [] : aggRows.slice(start, start + statement.limit);
    }
    return {
      ok: true, type: 'select', table: tableName, columns: outCols,
      rows: aggRows,
      raw: aggRows.map(r => Object.fromEntries(outCols.map((k, i) => [k, r[i]]))),
    };
  }

  // audit11 C/02：写后刷盘合并。活动事务内不逐条刷盘（由 commit/rollback 统一结算）；
  // 非事务场景走存储层调度刷盘，不在每条语句后强制写整表快照。
  async _deferredFlush() {
    if (this.engine._txId !== undefined) return;
    if (typeof this.engine.scheduleFlush === 'function') { await this.engine.scheduleFlush(); return; }
    await this.engine.flush();
  }

  async _executeSelect(statement) {
    // #689：行锁子句已在解析层识别；本嵌入式引擎不实现行级锁，无论是否处于
    // 事务中都抛出明确的「不支持」错误，既不当成语法错，也不静默忽略锁语义。
    if (statement.lock) {
      throw createError('ER_NOT_SUPPORTED', `${statement.lock} row-level locking`);
    }
    // 视图：FROM 里的视图名展开成子查询
    if (this.engine && this.engine._views) this._expandViews(statement);
    // #74：ORDER BY <位置序号> 越界必须报错（含 GROUP BY / 组合查询路径）
    this._assertOrderByPositions(statement);
    // #75：WHERE 里比较 DATETIME 列时，字面量按 INSERT 的规则规范化
    this._normalizeDateLiterals(statement);

    // 集合运算：左分支不应用尾部 ORDER BY/LIMIT/OFFSET（它们属于整个组合结果）
    const setOpBase = { orderBy: null, limit: null, offset: 0, fetch: undefined };

    // #544：混合集合运算链。优先级：INTERSECT/EXCEPT 高于 UNION；同优先级左结合。
    if (Array.isArray(statement.setChain) && statement.setChain.length > 1) {
      const leftStatement = { ...statement, ...setOpBase, setChain: null, union: null, intersect: null, except: null };
      const left = await this.executeSelect(leftStatement);
      // 预取各右操作数并做列数校验
      const rightRes = [];
      for (const step of statement.setChain) {
        const res = await this.executeSelect(step.select);
        assertSetOpColumnCount(left, res);
        rightRes.push(res);
      }
      const applyOp = (rows, step, rightRows) => {
        if (step.op === 'UNION') {
          rows = rows.concat(rightRows);
          if (!step.all) rows = dedupeRows(rows);
        } else if (step.op === 'INTERSECT') {
          if (step.all) {
            const cnt = new Map();
            for (const r of rightRows) { const k = ciRowKey(r); cnt.set(k, (cnt.get(k) || 0) + 1); }
            const used = new Map();
            rows = rows.filter(r => {
              const k = ciRowKey(r), n = used.get(k) || 0;
              if (n >= (cnt.get(k) || 0)) return false;
              used.set(k, n + 1); return true;
            });
          } else {
            const seen = new Set(rightRows.map(r => ciRowKey(r)));
            rows = dedupeRows(rows.filter(r => seen.has(ciRowKey(r))));
          }
        } else {
          if (step.all) {
            const cnt = new Map();
            for (const r of rightRows) { const k = ciRowKey(r); cnt.set(k, (cnt.get(k) || 0) + 1); }
            const used = new Map();
            rows = rows.filter(r => {
              const k = ciRowKey(r), n = used.get(k) || 0;
              if (n < (cnt.get(k) || 0)) { used.set(k, n + 1); return false; }
              return true;
            });
          } else {
            const seen = new Set(rightRows.map(r => ciRowKey(r)));
            rows = dedupeRows(rows.filter(r => !seen.has(ciRowKey(r))));
          }
        }
        return rows;
      };
      const chain = statement.setChain;
      const n = chain.length;
      let rows = left.rows;
      let i = 0;
      // 先归约首个 INTERSECT/EXCEPT 段（优先级高于其后的 UNION）
      while (i < n && chain[i].op !== 'UNION') {
        rows = applyOp(rows, chain[i], rightRes[i].rows);
        i++;
      }
      // 段间按 UNION 左结合；每个 UNION 右操作数先归入其后的高优先级段
      while (i < n) {
        const unionStep = chain[i];
        let rightRows = rightRes[i].rows;
        i++;
        while (i < n && chain[i].op !== 'UNION') {
          rightRows = applyOp(rightRows, chain[i], rightRes[i].rows);
          i++;
        }
        rows = applyOp(rows, unionStep, rightRows);
      }
      rows = this._finalizeSetOp(rows, left.columns, statement);
      return { ok: true, type: 'select', columns: left.columns, rows, raw: rows };
    }

    // UNION 处理
    if (statement.union) {
      const leftStatement = { ...statement, ...setOpBase, union: null };
      if (statement._operandTail) Object.assign(leftStatement, statement._operandTail);
      const left = await this.executeSelect(leftStatement);
      const right = await this.executeSelect(statement.union.select);
      assertSetOpColumnCount(left, right);
      let rows = left.rows.concat(right.rows);
      if (!statement.union.all) rows = dedupeRows(rows);
      rows = this._finalizeSetOp(rows, left.columns, statement);
      return { ok: true, type: 'select', columns: left.columns, rows, raw: rows };
    }

    // INTERSECT：保留同时出现在右侧结果中的行（默认 DISTINCT，与 UNION 的处理保持一致）
    if (statement.intersect) {
      const leftStatement = { ...statement, ...setOpBase, intersect: null, except: null };
      if (statement._operandTail) Object.assign(leftStatement, statement._operandTail);
      const left = await this.executeSelect(leftStatement);
      const right = await this.executeSelect(statement.intersect.select);
      assertSetOpColumnCount(left, right);
      let out;
      if (statement.intersect.all) {
        // #467：INTERSECT ALL 按多重集多重数取小值 min(nl, nr)，保留左表行序。
        const rightCount = new Map();
        for (const r of right.rows) { const k = ciRowKey(r); rightCount.set(k, (rightCount.get(k) || 0) + 1); }
        const used = new Map();
        out = left.rows.filter((r) => {
          const k = ciRowKey(r);
          const avail = rightCount.get(k) || 0;
          const n = used.get(k) || 0;
          if (n >= avail) return false;
          used.set(k, n + 1);
          return true;
        });
      } else {
        const seen = new Set(right.rows.map(r => ciRowKey(r)));
        out = left.rows.filter(r => seen.has(ciRowKey(r)));
        out = dedupeRows(out);
      }
      out = this._finalizeSetOp(out, left.columns, statement);
      return { ok: true, type: 'select', columns: left.columns, rows: out, raw: out };
    }

    // EXCEPT：去掉出现在右侧结果中的行（默认 DISTINCT）
    if (statement.except) {
      const leftStatement = { ...statement, ...setOpBase, intersect: null, except: null };
      if (statement._operandTail) Object.assign(leftStatement, statement._operandTail);
      const left = await this.executeSelect(leftStatement);
      const right = await this.executeSelect(statement.except.select);
      assertSetOpColumnCount(left, right);
      let out;
      if (statement.except.all) {
        // #467：EXCEPT ALL 按多重集逐个相减 max(nl - nr, 0)，保留左表行序。
        const rightCount = new Map();
        for (const r of right.rows) { const k = ciRowKey(r); rightCount.set(k, (rightCount.get(k) || 0) + 1); }
        const consumed = new Map();
        out = left.rows.filter((r) => {
          const k = ciRowKey(r);
          const rc = rightCount.get(k) || 0;
          const n = consumed.get(k) || 0;
          if (n < rc) { consumed.set(k, n + 1); return false; }
          return true;
        });
      } else {
        const seen = new Set(right.rows.map(r => ciRowKey(r)));
        out = left.rows.filter(r => !seen.has(ciRowKey(r)));
        out = dedupeRows(out);
      }
      out = this._finalizeSetOp(out, left.columns, statement);
      return { ok: true, type: 'select', columns: left.columns, rows: out, raw: out };
    }

    // 物化 WHERE / HAVING / JOIN ON 中的子查询
    await this._materialize(statement.where);
    await this._materialize(statement.having);
    if (statement.from) {
      for (const j of statement.from.joins) await this._materialize(j.on);
    }
    for (const c of statement.columns) {
      if (c.caseExpr) await this._materialize(c.caseExpr);
      // 非相关标量子查询先求值一次；相关子查询稍后由 _projectRows 逐行覆盖
      if (c.scalar) await this._materialize(c.scalar);
      // #520 延伸：聚合函数参数里的非相关子查询（SUM((SELECT MAX(x) FROM t))）
      // 也需物化一次，否则 _aggValue 逐行 resolveOperand 读到 undefined → null。
      // 相关子查询由下方聚合分支的 _primeCorrRowCache 逐行覆盖。
      if (c.column) await this._materialize(c.column);
    }

    // ---- 纯聚合的列存向量化快路径 ----
    // 命中时直接扫列数组返回单行，完全不构造行对象；不适用返回 null 走原路径。
    if (statement.from) {
      const fast = this._columnarAggregate(statement) || this._columnarGroupBy(statement);
      if (fast) return fast;
    }

    // audit11 C/01：纯 COUNT(*) 整表计数走轻量路径，直接用存储层行数，
    // 不再把全表行物化进 JS 堆再逐行计数。条件不满足时返回 null 走原路径。
    {
      const fastCount = await this._countStarFastPath(statement);
      if (fastCount) return fastCount;
    }

    let schema = null;
    let all;
    let rowsAll;
    if (!statement.from) {
      // 无 FROM：虚拟行（SELECT 1, 'a'）
      all = [{ _virtual: true }];
    } else {
      const items = statement.from.tables.concat(statement.from.joins.map(j => j.item));
      // #101：自连接（同一张表在 FROM 中出现多次）时，行前缀的分配规则：
      //  - 显式别名优先；
      //  - 无别名的实例默认仍用**表名**作为前缀，这样 SQL 里写的 `t.col` 才能解析到；
      //  - 只有当这个名字已经被前面的实例占用时，才生成 t1/t2 这类自动别名，
      //    并且跳过所有已被显式别名占用的名字。
      // 此前对「同表出现多次」一律自动别名 t1/t2，导致查询里用原表名限定的
      // `t.id` 完全解析不到（行里只有 t1.id/t2.id），JOIN ON 恒假 → INNER 空、LEFT 全 NULL。
      const autoAliasMap = new Map();
      const usedPrefixes = new Set();
      // 先把显式别名登记为保留名，自动别名不能撞上
      const reservedPrefixes = new Set();
      for (const item of items) {
        if (!item) continue;
        if (item.alias) reservedPrefixes.add(String(item.alias).toLowerCase());
        else if (item.subquery && item.subquery.alias) reservedPrefixes.add(String(item.subquery.alias).toLowerCase());
      }
      let autoIdx = 0;
      const nextAutoAlias = () => {
        let name;
        do { autoIdx++; name = `t${autoIdx}`; }
        while (reservedPrefixes.has(name.toLowerCase()) || usedPrefixes.has(name.toLowerCase()));
        return name;
      };
      const prefix = item => {
        if (!item) return null;
        if (autoAliasMap.has(item)) return autoAliasMap.get(item);
        let p;
        if (item.alias) p = item.alias;
        else if (item.subquery) p = item.subquery.alias || item.alias || nextAutoAlias();
        else if (item.table) {
          p = item.table;
          if (usedPrefixes.has(String(p).toLowerCase())) p = nextAutoAlias();
        } else p = nextAutoAlias();
        usedPrefixes.add(String(p).toLowerCase());
        autoAliasMap.set(item, p);
        return p;
      };

      // 读第一表
      const firstItem = statement.from.tables[0];
      // audit15 D-03：pg_catalog 系统目录映射为虚拟行，复用既有 _virtualRows 通路
      const _catItems = (statement.from.tables || []).concat(
        (statement.from.joins || []).map(j => j.item).filter(Boolean));
      for (const _it of _catItems) {
        if (_it.table && /^pg_catalog\./i.test(_it.table)) {
          _it._virtualRows = await this._pgCatalogRows(_it.table.split('.')[1]);
        }
      }
      if (firstItem && firstItem.table && String(firstItem.table).toLowerCase().startsWith('information_schema.')) {
        const view = String(firstItem.table).toLowerCase().split('.')[1];
        const all = await this._infoSchemaRows(view);
        // information_schema 列名大小写不敏感：行键为大写，补一份小写副本供
        // WHERE 解析与投影匹配，避免 ORM/客户端写小写列名时拿不到值。
        const normalized = all.map(r => {
          const out = { ...r };
          for (const k of Object.keys(r)) out[k.toLowerCase()] = r[k];
          return out;
        });
        const filtered = statement.where ? normalized.filter(r => evaluateExpr(statement.where, r, this.ctx)) : normalized;
        const cols = statement.columns.map(c => scalarColumnName(c));
        const isStar = cols.length === 1 && cols[0] === '*';
        let outCols;
        if (isStar) {
          outCols = this._infoSchemaColumns(view);
        } else {
          outCols = cols;
        }
        const rows = filtered.map(r => outCols.map(c => (c in r ? r[c] : null)));
        return { ok: true, type: 'select', table: firstItem.table, columns: outCols, rows, raw: filtered };
      }
      if (firstItem.tableFunction) {
        const srf = this._materializeSrf(firstItem.tableFunction);
        rowsAll = { rows: srf.rows, schema: null, columns: srf.columns };
      } else if (firstItem.values) {
        const v = await this._evalValuesSource(firstItem);
        rowsAll = { rows: v.rows.map(r => Object.assign({}, r)), schema: null, columns: v.columns };
      } else if (firstItem.subquery) {
        // 递归 CTE 物化出来的派生表：直接携带行数据
        if (firstItem.subquery._virtualSource) {
          rowsAll = { rows: firstItem.subquery._virtualSource.map(r => Object.assign({}, r)), schema: null, columns: null };
        } else {
          const res = await this._runSubquery(firstItem.subquery, firstItem.with);
          rowsAll = { rows: this._subQueryRows(res), schema: null, columns: res.columns };
        }
      } else if (firstItem._virtualRows) {
        // 递归 CTE 迭代中：自身引用绑定到已累积的行
        rowsAll = { rows: firstItem._virtualRows.map(r => Object.assign({}, r)), schema: null, columns: null };
      } else {
        rowsAll = await this._readTable(firstItem.table, statement, prefix(firstItem));
      }
      schema = rowsAll.schema;
      const firstPrefix = prefix(firstItem);
      // 虚拟行分两种，语义不同：
      //  - _virtualRows：递归 CTE **迭代过程内部**，FROM 是自身引用，列名不带前缀
      //    （否则递归项里的 `n+1` 取不到值）
      //  - subquery._virtualSource：递归 CTE **求值完成后**物化成的派生表，
      //    与普通子查询一样按别名加前缀，外层才能写 c.n / x.n
      const isVirtualSource = !!(firstItem.subquery && firstItem.subquery._virtualSource);
      // 物化派生表：行键需要同时有 'c.n'（限定引用）与 'n'（非限定引用）。
      // _prefixRow 正是这么做的 —— 但 SELECT * 会把两者都投影，同一列输出两次。
      // 所以额外记下真实列名，SELECT * 时按它们去重。
      this._curStarCols = isVirtualSource
        ? (firstItem.subquery.columns || []).map(c => {
            const a = c.alias || c.expr;
            return (a && String(a).includes('.') ? String(a) : `${firstPrefix}.${a}`);
          }).filter(Boolean)
        : null;
      /*
       * 曾经试着在「单表 + 无 JOIN」时跳过 _prefixRow 以省掉 10 万次对象分配
       * （node --prof 显示它占 30% GC）。实测确实快 2~3 倍，但相关子查询
       * （EXISTS / 标量 / IN）靠 `外层表.列` 引用外层行，没前缀就解析不到，
       * 而 _collectSubqueries 在这个位置抓不到它们（前面已被改写）。
       * 收益真实但边界没摸清，先回退，留待摸清后再上。
       */
      /*
       * 单表 + 无 JOIN + 无派生表 + 整棵树没有限定引用时，跳过前缀。
       * 不缓存到 statement 上：语句对象可能被 prepare() 复用，挂属性会串味。
       */
      const needPrefix = isVirtualSource
        || !!(statement.from.joins && statement.from.joins.length)
        || hasQualifiedRef(statement, 0);
      let rows = isVirtualSource
        ? rowsAll.rows.map(r => this._prefixRow(r, firstPrefix))
        : (needPrefix || firstItem._virtualRows
            ? rowsAll.rows.map(r => this._prefixRow(r, firstPrefix))
            : rowsAll.rows);
      this._curNaturalJoins = [];
      // #692：JOIN 星号展开按表 schema 的列定义顺序输出，记录每个前缀对应的
      // schema 与来源顺序；连接行对象的键插入顺序不可靠（主键键可能被挤到末尾）。
      this._curJoinSchemas = new Map();
      this._curJoinPrefixes = [];
      if (rowsAll.schema) this._curJoinSchemas.set(String(firstPrefix).toLowerCase(), rowsAll.schema);
      this._curJoinPrefixes.push(firstPrefix);
      for (const j of statement.from.joins) {
        // VALUES 派生表先物化成虚拟源，再走下面的虚拟行分支。
        if (j.item.values) await this._evalValuesSource(j.item);
        // 虚拟行（递归 CTE 物化的派生表）要直接取行，不能当普通子查询执行
        const jVirtual = j.item._virtualRows ||
          (j.item.subquery && j.item.subquery._virtualSource);
        const rightRes = jVirtual
          ? { rows: (j.item._virtualRows || j.item.subquery._virtualSource).map(r => Object.assign({}, r)) }
          : j.item.subquery
            ? await this._runSubquery(j.item.subquery, j.item.with)
            : await this._readTable(j.item.table, statement, prefix(j.item));
        const rightPrefix = prefix(j.item);
        if (rightRes.schema) this._curJoinSchemas.set(String(rightPrefix).toLowerCase(), rightRes.schema);
        this._curJoinPrefixes.push(rightPrefix);
        // 迭代内部的虚拟行不加前缀；物化后的派生表要加（与普通子查询一致）
        const jRaw = j.item._virtualRows
          ? j.item._virtualRows
          : (j.item.subquery && j.item.subquery._virtualSource
            ? j.item.subquery._virtualSource
            : (j.item.subquery ? this._subQueryRows(rightRes) : rightRes.rows));
        // #445：JOIN 右侧的递归 CTE 虚拟行也要按别名加前缀副本（同时保留裸列名），
        // 否则 ON 条件与 SELECT 里的限定引用 h.id / h.depth 在未加前缀的虚拟行上
        // 解析不到 → INNER JOIN 匹配为空，递归只回锚点行。
        const rightRows = jRaw.map(r => this._prefixRow(r, rightPrefix));
        // #543：JOIN ON 里引用不存在的列必须报错，不能按 undefined 静默空连接。
        // 用左行 + 右行的键集合（含带前缀副本）作为已知列样本。
        if (j.on) {
          const sampleRow = { ...(rows[0] || {}), ...(rightRows[0] || {}) };
          const knownOn = new Set(Object.keys(sampleRow).map(k => k.toLowerCase()));
          const checkOn = (n) => {
            if (!n || typeof n !== 'object') return;
            if (Array.isArray(n)) { for (const x of n) checkOn(x); return; }
            if (n.type === 'select' || n.type === 'subquery' || n.type === 'exists') return;
            if (n.type === 'column' && typeof n.name === 'string') {
              const nm = n.name.toLowerCase();
              if (!knownOn.has(nm) && !knownOn.has(nm.split('.').pop())) {
                const e = new Error(`no such column: ${n.name}`);
                e.code = 1054;
                throw e;
              }
            }
            for (const k of Object.keys(n)) {
              if (n[k] && typeof n[k] === 'object') checkOn(n[k]);
            }
          };
          checkOn(j.on);
        }

        // #468：NATURAL JOIN 按两侧同名公共列构造等值 ON 条件；无同名公共列时退化为 CROSS JOIN。
        if (j.natural) {
          const shared = this._naturalSharedCols(rowsAll && rowsAll.schema, rightRes.schema, rows, rightRows, firstPrefix, rightPrefix);
          let onNode = null;
          for (const col of shared) {
            const cond = { type: 'compare', op: '=',
              left: { type: 'column', name: firstPrefix + '.' + col },
              right: { type: 'column', name: rightPrefix + '.' + col } };
            onNode = onNode ? { type: 'and', left: onNode, right: cond } : cond;
          }
          j.on = onNode;
          (this._curNaturalJoins = this._curNaturalJoins || []).push({ leftPrefix: firstPrefix, rightPrefix, shared });
        }

        // audit14 D-04：JOIN ... USING (col, ...) 按两侧同名列构造等值 ON 条件，
        // 等价于 ON left.col = right.col（MySQL 8 / PG 16 标准语法）。
        if (j.using && !j.on) {
          let onNode = null;
          for (const col of j.using) {
            const cond = { type: 'compare', op: '=',
              left: { type: 'column', name: firstPrefix + '.' + col },
              right: { type: 'column', name: rightPrefix + '.' + col } };
            onNode = onNode ? { type: 'and', left: onNode, right: cond } : cond;
          }
          j.on = onNode;
          // audit20 S2-10：USING 公共列与 NATURAL JOIN 同口径，星号展开只投影一份。
          (this._curNaturalJoins = this._curNaturalJoins || [])
            .push({ leftPrefix: firstPrefix, rightPrefix, shared: j.using.slice() });
        }

        // 匹配（INNER/LEFT/RIGHT）
        if (j.type === 'cross' || (!j.on)) {
          // CROSS JOIN / 逗号：笛卡尔积
          rows = rows.flatMap(l => rightRows.map(r => ({ ...l, ...r })));
          continue;
        }
        // #520：JOIN ON 里的相关子查询（EXISTS/IN/标量子查询）必须按左右合并行重算，
        // 否则 `_materialize(j.on)` 的快照让 b.id 恒为 NULL，整列被错误剔除。
        const onOuterAliases = this._outerAliases(statement);
        const onSubNodes = j.on ? this._collectSubqueries(j.on)
          .filter(n => this._isCorrelated(n, onOuterAliases)) : [];
        // audit13 D/04：JOIN ON 求值前先把两侧 schema 并入 ctx.schemaMap（含带前缀
        // 条目）；此前 schemaMap 在连接循环结束后才并入，ON 比较取不到 bin 列定义，
        // 排序规则退化为 CI 折叠。
        this.ctx = this.ctx || {};
        this.ctx.schemaMap = this._schemaToMap(schema);
        if (this._curJoinSchemas) {
          for (const [prefix, js] of this._curJoinSchemas) {
            for (const [col, def] of Object.entries(this._schemaToMap(js))) {
              this.ctx.schemaMap[prefix + '.' + col] = def;
              this.ctx.schemaMap[col] = def;
            }
          }
        }
        const matched = [];
        const unmatchedRight = new Set(rightRows.map((r, i) => i));
        // 未匹配行补对端表的前缀 null 列：限定列名（如 a.id / b.id）按前缀解析，
        // 避免回退到未前缀副本拿到错误值。
        const rightNulls = (rightRes.schema) ? this._nullPrefixedRow(rightRes.schema, rightPrefix) : null;
        const leftNulls = (rowsAll && rowsAll.schema) ? this._nullPrefixedRow(rowsAll.schema, firstPrefix) : null;
        for (const l of rows) {
          // 一对多：一个左行可能匹配多个右行，必须全部收进来（此前只取第一个）
          const hits = [];
          for (let ri = 0; ri < rightRows.length; ri++) {
            const merged = { ...l, ...rightRows[ri] };
            if (onSubNodes.length > 0) {
              for (const node of onSubNodes) await this._evalCorrelated(node, merged);
            }
            if (evaluateExpr(j.on, merged, this.ctx)) hits.push(ri);
          }
          if (hits.length > 0) {
            for (const ri of hits) {
              matched.push({ ...l, ...rightRows[ri] });
              unmatchedRight.delete(ri);
            }
          } else if (j.type === 'left' || j.type === 'full') {
            matched.push(rightNulls ? { ...rightNulls, ...l } : { ...l });
          }
        }
        if (j.type === 'right' || j.type === 'full') {
          for (const ri of unmatchedRight) matched.push(leftNulls ? { ...leftNulls, ...rightRows[ri] } : { ...rightRows[ri] });
        }
        rows = matched;
      }
      all = rows;
    }

    let rows = all;
    this._validateColumnRefs(statement, rows, schema);
    // audit12 C/09：把当前表（含 JOIN 两侧）schema 挂到 ctx，供 WHERE 比较按列
    // 声明的排序规则判定是否大小写敏感；默认无 collation 仍走 CI 折叠。
    this.ctx = this.ctx || {};
    this.ctx.schemaMap = this._schemaToMap(schema);
    if (this._curJoinSchemas) {
      for (const [prefix, js] of this._curJoinSchemas) {
        for (const [col, def] of Object.entries(this._schemaToMap(js))) {
          this.ctx.schemaMap[prefix + '.' + col] = def;
          this.ctx.schemaMap[col] = def;
        }
      }
    }
    if (statement.where) {
      // 相关子查询：必须逐行重新求值，否则外层引用拿不到当前行的值
      const outerAliases = this._outerAliases(statement);
      const subNodes = this._collectSubqueries(statement.where)
        .filter(n => this._isCorrelated(n, outerAliases));
      if (subNodes.length > 0) {
        const kept = [];
        for (const r of rows) {
          for (const node of subNodes) await this._evalCorrelated(node, r);
          if (evaluateExpr(statement.where, r, this.ctx)) kept.push(r);
        }
        rows = kept;
      } else {
        rows = rows.filter(r => evaluateExpr(statement.where, r, this.ctx));
      }
    }

    // 分组聚合
    let windowSourceRows = null;
    if (statement.groupBy) {
      // 窗口函数必须在塌缩前的源行上求值：分组代表行的窗口键从其所属源行拷贝，
      // 否则窗口聚合只看到每组一行代表行，分区聚合退化为单行值。
      windowSourceRows = rows.slice();
      // #73：GROUP BY <整数> 是 SELECT 列表的 1-based 位置引用（MySQL / SQLite 语义），
      // 此前数字被当成常量表达式对每一行求值，分组键恒为同一个值 → 全部行塌成一组。
      // 超出列表长度必须报错，不能静默当成常量。
      statement.groupBy = statement.groupBy.map((g) => {
        if (typeof g === 'number') return this._groupByPosition(statement, g);
        if (g && typeof g === 'object' && g.type === 'value' && typeof g.value === 'number') {
          return this._groupByPosition(statement, g.value);
        }
        return g;
      });
      // MySQL 支持 GROUP BY alias，而 alias 指向 SELECT 列表的输出列名。
      // 解析时 groupBy[] 存的是原始字符串（如 "b"），必须先在 SELECT 别名里查找：
      //  - 找到 → 取输出行里的 alias 值（因为 alias 已求出值了）
      //  - 找不到 → 当列名取输入行里对应列的值（标准 SQL 行为）
      // 此前全用 resolveOperand({type:'column', name:g}) 按列名取，导致 GROUP BY b
      // 取 row['b']，而原始行里没有 b 列（b 是别名），全返回 undefined 并成一组。
      const aliases = {};        // alias名字 → true（存在性检查用）
      const aliasToCol = {};     // alias名字 → 对应的列名（用于从原始行取值）
      const aliasExpr = {};      // alias名字 → 对应的表达式 AST（GROUP BY 表达式别名，#51）
      if (statement.columns) {
        for (const c of statement.columns) {
          if (c.alias) {
            aliases[c.alias.toLowerCase()] = true;
            // 别名指向的表达式：#518 补上 caseExpr（CASE 列不在 expr/scalar 里）
            const src = c.expr || c.scalar || c.caseExpr;
            // expr 可能是字符串 'a'（列名）或对象 {type:'column', name:'a'}
            if (typeof src === 'string') aliasToCol[c.alias.toLowerCase()] = src;
            else if (src && src.type === 'column') aliasToCol[c.alias.toLowerCase()] = src.name;
            else if (src && typeof src === 'object') aliasExpr[c.alias.toLowerCase()] = src;
          }
        }
      }
      // #520：GROUP BY 别名指向相关子查询时（如 SELECT (SELECT COUNT(*) FROM b
      // WHERE b.aid=a.id) g ... GROUP BY g），分组键必须按当前行重算子查询。
      // 子查询节点共享，故逐行「求值 → 算键」，不能先用物化值。
      const groupSubs = [];
      for (const g of statement.groupBy) {
        const key = String(g && typeof g === 'object' ? (g.name || '') : g).toLowerCase();
        if (g && typeof g === 'object') this._collectSubqueries(g, groupSubs);
        if (aliasExpr[key]) this._collectSubqueries(aliasExpr[key], groupSubs);
      }
      const correlatedGroupSubs = groupSubs.filter(n => this._isCorrelated(n, this._outerAliases(statement)));
      const groups = new Map();
      for (const row of rows) {
        for (const node of correlatedGroupSubs) await this._evalCorrelated(node, row);
        const key = JSON.stringify(statement.groupBy.map(g => {
          // 表达式分组（#51）：直接对原始行求值表达式
          if (g && typeof g === 'object') {
            const v = resolveOperand(g, row, this.ctx);
            // #291：分组键按 SQL 比较规则归一 —— 数字 1 与字符串 '1'
            // 是同一个键值，必须落在同一组。
            const nv = sqlGroupKeyNormalize(v);
            return typeof nv === 'bigint' ? nv.toString() + 'n' : nv;
          }
          const key = String(g).toLowerCase();
          if (aliases[key]) {
            // 优先用行中已有的 alias 值（投影后才有），没有则尝试从原始列取值
            if (row[key] !== undefined) return sqlGroupKeyNormalize(row[key]);
            // alias → 原始列名 的映射（如 b → a），从原始行取该列的值
            if (aliasToCol[key]) {
                return sqlGroupKeyNormalize(resolveOperand({ type: 'column', name: aliasToCol[key] }, row, this.ctx));
            }
            if (aliasExpr[key]) {
              const v = resolveOperand(aliasExpr[key], row, this.ctx);
              const nv = sqlGroupKeyNormalize(v);
              return typeof nv === 'bigint' ? nv.toString() + 'n' : nv;
            }
            return row[key];   // row[key] 为 undefined，但保持一致
          }
          // #291：列分组的键同样归一
          return sqlGroupKeyNormalize(resolveOperand({ type: 'column', name: g }, row, this.ctx));
        }));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      const groupList = [...groups.values()];
      rows = groupList.map(g => {
        const rep = g[0];
        const out = { ...rep, _group: g };
        return out;
      });
    }

    // 无 GROUP BY 时整张表就是一个分组。必须先给每行挂上 _group=全表，
    // 否则 HAVING 里的 COUNT(*) 会被逐行算成 1（r._group || [r]），
    // 于是 HAVING COUNT(*) > 2 会把所有行滤掉、最终输出 0 而不是真实计数。
    if (statement.having && !statement.groupBy) {
      const wholeTable = rows.slice();
      // #533：空源也要物化一个隐式聚合行，否则 HAVING 作用在空集上把唯一结果滤掉
      rows = rows.length ? rows.map((r) => ({ ...r, _group: wholeTable })) : [{ _group: wholeTable }];
    }

    // #535：HAVING 会过滤 groups，ROLLUP 总计必须基于过滤前的全部分组
    const rowsBeforeHaving = statement.having ? rows.slice() : null;
    if (statement.having) {
      const havingAst = JSON.parse(JSON.stringify(statement.having));
      // #520：HAVING 里的相关子查询（如 HAVING (SELECT COUNT(*) FROM b WHERE b.aid=a.id)>0）
      // 必须按当前分组行逐组重算。子查询节点是共享对象，_evalCorrelated 会把值写回节点，
      // 因此这里用 for...of 逐组「求值 → 判定」，不能并行也不能同步 filter。
      const havingSubs = this._collectSubqueries(havingAst)
        .filter(n => this._isCorrelated(n, this._outerAliases(statement)));
      const kept = [];
      for (const r of rows) {
        for (const node of havingSubs) await this._evalCorrelated(node, r);
        const ctx = { ...r };
        const h = JSON.parse(JSON.stringify(havingAst));
        this._replaceAggregates(h, r._group || [r]);
        for (const c of statement.columns) {
          if (c.aggregate) {
            const group = r._group || [r];
            const v = this._aggValue(group, c.aggregate || 'COUNT', c.column, c.distinct, c.separator, c.orderBy, c.filter);
            ctx['__agg_' + (c.alias || c.column || 'COUNT(*)')] = v;
            if (c.column) ctx[c.column] = v;
            if (c.alias) ctx[c.alias] = v;
          }
        }
        // #434：ONLY_FULL_GROUP_BY —— HAVING 中残留的裸列必须在 GROUP BY 或聚合别名里
        if (statement.groupBy) {
          const allowed = new Set();
          for (const g of statement.groupBy) {
            if (typeof g === 'string') allowed.add(g.toLowerCase().split('.').pop());
          }
          for (const c of statement.columns) {
            if (c.alias) allowed.add(String(c.alias).toLowerCase());
            if (typeof c.expr === 'string') allowed.add(c.expr.toLowerCase().split('.').pop());
          }
          const check = (n) => {
            if (!n || typeof n !== 'object') return;
            if (Array.isArray(n)) { for (const x of n) check(x); return; }
            // 子查询有自己的 FROM 作用域，其中的列引用不受本层 ONLY_FULL_GROUP_BY 约束
            if (n.type === 'select' || n.type === 'subquery' || n.type === 'exists') return;
            if (n.type === 'column' && typeof n.name === 'string') {
              const base = n.name.toLowerCase().split('.').pop();
              if (!allowed.has(base) && !base.startsWith('__agg_')) {
                const e = new Error(`Expression #1 of HAVING clause contains column '${n.name}' which is not in GROUP BY clause`);
                e.code = 1055;
                throw e;
              }
            }
            for (const k of Object.keys(n)) check(n[k]);
          };
          check(h);
        }
        if (evaluateExpr(h, ctx)) kept.push(r);
      }
      rows = kept;
    }

    // 窗口函数：在 WHERE/GROUP BY/HAVING 之后、DISTINCT/ORDER BY/LIMIT 之前求值
    // #515：窗口聚合可能被包在标量/算术表达式里，需递归检测，否则不进入 _computeWindows。
    const hasAnyWindow = (node) => {
      if (!node || typeof node !== 'object') return false;
      if (Array.isArray(node)) return node.some(hasAnyWindow);
      if (node.over) return true;
      for (const k of Object.keys(node)) {
        if (k !== 'over' && node[k] && typeof node[k] === 'object' && hasAnyWindow(node[k])) return true;
      }
      return false;
    };
    if (statement.columns.some(c => (c.scalar && c.scalar.over) || c.over || hasAnyWindow(c.scalar) || hasAnyWindow(c.caseExpr))) {
      // #520 延伸：窗口 ORDER BY / PARTITION BY 里的相关子查询，比较器同步读取
      // resolveOperand（物化值），必须先逐行求值写入 _corrRowCache。
      {
        const winSubs = [];
        const collectWin = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) { for (const n of node) collectWin(n); return; }
          if (node.over) {
            for (const o of (node.over.orderBy || [])) this._collectSubqueries(o.column, winSubs);
            for (const p of (node.over.partitionBy || [])) this._collectSubqueries(p, winSubs);
            return;
          }
          for (const k of Object.keys(node)) {
            const v = node[k];
            if (v && typeof v === 'object' && k !== 'over') collectWin(v);
          }
        };
        // 窗口聚合列的 over 直接挂在 c 上（{aggregate, column, over, window:true}），
        // 不在 c.scalar 里，必须连 c 一起遍历，否则 PARTITION BY/ORDER BY 子查询漏收。
        for (const c of statement.columns) { collectWin(c); collectWin(c.scalar); collectWin(c.caseExpr); }
        if (statement.window) for (const w of Object.values(statement.window)) {
          if (w && w.over) {
            for (const o of (w.over.orderBy || [])) this._collectSubqueries(o.column, winSubs);
            for (const p of (w.over.partitionBy || [])) this._collectSubqueries(p, winSubs);
          }
        }
        const correlatedWin = winSubs.filter(n => this._isCorrelated(n, this._outerAliases(statement)));
        if (correlatedWin.length) await this._primeCorrRowCache(correlatedWin, rows);
      }
      this._computeWindows(statement, statement.groupBy && windowSourceRows ? windowSourceRows : rows);
      // 分组场景：窗口值写回了塌缩前的源行，而代表行是提前 spread 出的副本，
      // 这里把组内成员行上的窗口键（列别名键与 __win_* 嵌套键）回拷到代表行。
      if (statement.groupBy && windowSourceRows) {
        const winKeys = new Set();
        for (const c of statement.columns) {
          if (c._windowKey) winKeys.add(c._windowKey);
        }
        for (const member of windowSourceRows) {
          for (const k of Object.keys(member)) if (k.startsWith('__win')) winKeys.add(k);
        }
        for (const rep of rows) {
          const member = (rep._group && rep._group[0]) || rep;
          for (const k of winKeys) {
            if (rep[k] === undefined && member[k] !== undefined) rep[k] = member[k];
          }
        }
      }
    }

    // 整表聚合判定：聚合输出天然只有一行，DISTINCT 对它无意义且有害。
    // 此前 DISTINCT 去重块在聚合之前执行，对每行原始行逐行算 COUNT(*)→1，
    // 5 行塌缩成 1 行，最终 COUNT(*) 错成 1（SELECT DISTINCT COUNT(*) FROM t）。
    // 判定提前到这里，聚合块与 DISTINCT 块共用，避免重复计算。
    const isWindowCol = (c) => !!(c.over || c.window || (c.scalar && c.scalar.over));
    const hasCustomAgg = this.ctx && this.ctx.aggregates && statement.columns.some(c => !isWindowCol(c) && c.scalar && c.scalar.type === 'func' && Object.prototype.hasOwnProperty.call(this.ctx.aggregates, String(c.scalar.name).toUpperCase()));
    const hasNestedAgg = !statement.groupBy &&
      statement.columns.some(c => !isWindowCol(c) && ((c.scalar && containsAggregateNode(c.scalar)) ||
        (c.caseExpr && containsAggregateNode(c.caseExpr))));
    const isWholeTableAgg = !statement.groupBy &&
      (statement.columns.some(c => c.aggregate && !isWindowCol(c)) || hasCustomAgg || hasNestedAgg);

    if (statement.distinct && !isWholeTableAgg) {
      // #520 延伸：DISTINCT 去重键里的相关子查询（SELECT DISTINCT (SELECT ...) ...）
      // 需按当前行重算，否则所有行取同一个物化值而塌缩成一行。
      // DISTINCT ON (expr, ...) 不做整行去重：它按去重键分组取首行，见排序后的归约。
      {
        const distinctSubs = [];
        for (const c of statement.columns) {
          if (c.scalar) this._collectSubqueries(c.scalar, distinctSubs);
          if (c.caseExpr) this._collectSubqueries(c.caseExpr, distinctSubs);
        }
        const correlatedDistinct = distinctSubs.filter(n => this._isCorrelated(n, this._outerAliases(statement)));
        if (correlatedDistinct.length) await this._primeCorrRowCache(correlatedDistinct, rows);
      }
      if (!Array.isArray(statement.distinctOn) || !statement.distinctOn.length) {
      const seen = new Set();
      rows = rows.filter(r => {
        // C/08：默认 CI，去重键里的字符串先折叠大小写（与 UNION DISTINCT 同口径）。
        const key = bigintJson.stringify(ciFoldValue(statement.columns.map(c => {
          // 窗口列的值已由 _computeWindows 写回行对象；去重键必须取这个预计算的
          // 分区值，不能把 aggregate 节点当普通表达式重算（恒返回 undefined），
          // 否则同分区的重复行折叠不掉（DISTINCT 与窗口函数组合）。
          if (c.over || (c.scalar && c.scalar.over) || c.window) return windowColumnValue(c, r);
          // SELECT DISTINCT *：按整行去重（此前把 '*' 当列名解析成 null，导致所有行同 key 只剩 1 行）
          if (c.expr === '*') {
            const allKeys = Object.keys(r).filter(k => !String(k).startsWith('_'));
            // 物化派生表（递归 CTE 结果）的行同时带 'c.n' 与 'n' 两个键 ——
            // 前者供限定引用、后者供非限定引用。SELECT * 时两者都会被投影，
            // 同一列会输出两次，所以按 FROM 里的声明列去重，保留带前缀的那个。
            // 现算而不是读实例字段：投影发生在另一次调用里，字段已被覆盖。
            const fi = statement.from && statement.from.tables && statement.from.tables[0];
            const vs = fi && fi.subquery && fi.subquery._virtualSource && fi.subquery.columns;
            if (vs && vs.length) {
              return vs.map(c => {
                const a = c.alias || c.expr;
                const key = (a && String(a).includes('.')) ? String(a) : `${fi.alias || fi.table}.${a}`;
                return r[key] !== undefined ? r[key] : r[a];
              });
            }
            return allKeys.map(k => r[k]);
          }
          if (c.scalar) return resolveOperand(c.scalar, r, this.ctx);
          if (c.caseExpr) {
            if (containsAggregateNode(c.caseExpr)) {
              const cc = JSON.parse(JSON.stringify(c.caseExpr));
              this._replaceAggregates(cc, r._group || [r]);
              return evaluateCaseVal(cc, r, this.ctx);
            }
            return evaluateCaseVal(c.caseExpr, r, this.ctx);
          }
          if (c.aggregate) return this._aggValue(r._group || [r], c.aggregate || 'COUNT', c.column, c.distinct, c.separator, c.orderBy, c.filter);
          return resolveOperand({ type: 'column', name: c.expr }, r, this.ctx);
        })));
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      }
    }

    // 聚合输出（无 GROUP BY 时）
    // #466：带 OVER 的聚合是窗口函数，不是“整表塌缩成一行”的聚合，必须从整表聚合判定里排除。
    // isWindowCol / hasCustomAgg / hasNestedAgg / isWholeTableAgg 已在 DISTINCT 块前统一定义。
    if (isWholeTableAgg) {
      const cols = statement.columns.map(c => scalarColumnName(c));
      const tableName2 = statement.from ? (statement.from.tables[0].table || null) : null;
      // HAVING 判定不通过时 rows 已为空，此时整表聚合也应为空，不能无条件补一行
      if (statement.having && rows.length === 0) {
        return { ok: true, type: 'select', table: tableName2, columns: cols, rows: [], aggregate: statement.aggregate };
      }
      // #520 延伸：聚合参数里的相关子查询（如 SUM((SELECT COUNT(*) FROM b WHERE b.aid=a.id))）
      // 由 _aggValue 内部逐行 resolveOperand(op, r) 读取。同步路径无法 await，
      // 这里先对每行求值相关子查询并写入节点缓存，_aggValue 逐行取到的是各自行的值。
      {
        const aggRows = rows.length === 1 && rows[0]._group ? rows[0]._group : rows;
        const aggSubs = [];
        for (const c of statement.columns) {
          if (c.column) this._collectSubqueries(c.column, aggSubs);
          if (c.scalar) this._collectSubqueries(c.scalar, aggSubs);
        }
        const correlatedAgg = aggSubs.filter(n => this._isCorrelated(n, this._outerAliases(statement)));
        if (correlatedAgg.length) await this._primeCorrRowCache(correlatedAgg, aggRows);
      }
      const valueOf = (c) => {
        // #533：HAVING 阶段挂了 _group 的隐式聚合行不能当作真实源行参与计数
        const aggSource = rows.length === 1 && rows[0]._group ? rows[0]._group : rows;
        if (c.aggregate) return this._aggValue(aggSource, c.aggregate || 'COUNT', c.column, c.distinct, c.separator, c.orderBy, c.filter);
        if (c.scalar && c.scalar.type === 'func' && hasCustomAgg) {
          const fn = String(c.scalar.name).toUpperCase();
          if (Object.prototype.hasOwnProperty.call(this.ctx.aggregates, fn)) {
            return this._aggValue(rows, fn, c.scalar.args && c.scalar.args[0], undefined, undefined, undefined, c.scalar.filter);
          }
        }
        if (c.scalar) {
          // 先把参数里的聚合按整表求值替换掉，否则 ROUND(AVG(x),1) 会得到 null
          if (containsAggregateNode(c.scalar)) {
            const nested = JSON.parse(JSON.stringify(c.scalar));
            this._replaceAggregates(nested, aggSource);
            return projectScalar(resolveOperand(nested, rows[0] || {}, this.ctx));
          }
          return projectScalar(resolveOperand(c.scalar, rows[0] || {}, this.ctx));
        }
        if (c.caseExpr) {
          // CASE 内嵌聚合按整表求值替换（#52）
          if (containsAggregateNode(c.caseExpr)) {
            const nestedCase = JSON.parse(JSON.stringify(c.caseExpr));
            this._replaceAggregates(nestedCase, aggSource);
            return projectScalar(evaluateCaseVal(nestedCase, rows[0] || {}, this.ctx));
          }
          return projectScalar(evaluateCaseVal(c.caseExpr, rows[0] || {}, this.ctx));
        }
        if (c.expr !== null && c.expr !== '*') return rows[0] ? projectScalar(resolveOperand({ type: 'column', name: c.expr }, rows[0])) : null;
        return null;
      };
      // #534：整表聚合也必须走 LIMIT 切片；LIMIT 0 应返回空集
      let aggRows = [[...statement.columns.map(valueOf)]];
      if (statement.limit !== null) {
        const start = statement.offset || 0;
        aggRows = (statement.limit <= 0 || start >= aggRows.length) ? [] : aggRows.slice(start, start + statement.limit);
      }
      return { ok: true, type: 'select', table: tableName2, columns: cols, rows: aggRows, aggregate: statement.aggregate };
    }

    // GROUP BY 输出：每组的列（含聚合列）
    if (statement.groupBy) {
      // #434 对齐：投影侧同样做 ONLY_FULL_GROUP_BY 校验。HAVING 路径已有 1055 校验，
      // 投影此前直接取各组代表行首行值，未在 GROUP BY 中、也非聚合表达式的裸列被静默放行。
      const allowed = new Set();
      const aliasSource = {};
      for (const c of statement.columns) {
        if (c.alias) aliasSource[String(c.alias).toLowerCase()] = c.expr || c.scalar || c.caseExpr;
      }
      const collectGroupCols = (n) => {
        if (!n) return;
        if (typeof n === 'string') {
          const bare = n.toLowerCase().split('.').pop();
          allowed.add(bare);
          // GROUP BY 别名：把别名背后投影表达式里的列也纳入允许集。
          if (aliasSource[bare]) collectGroupCols(aliasSource[bare]);
          return;
        }
        if (Array.isArray(n)) { for (const x of n) collectGroupCols(x); return; }
        if (n.type === 'select' || n.type === 'subquery' || n.type === 'exists') return;
        if (n.type === 'column') { allowed.add(String(n.name).toLowerCase().split('.').pop()); return; }
        for (const k of Object.keys(n)) { if (k === 'over') continue; collectGroupCols(n[k]); }
      };
      for (const g of statement.groupBy) collectGroupCols(g);
      for (const c of statement.columns) {
        if (c.alias) allowed.add(String(c.alias).toLowerCase());
      }
      const checkProjectionCol = (n, insideAgg) => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { for (const x of n) checkProjectionCol(x, insideAgg); return; }
        if (n.type === 'select' || n.type === 'subquery' || n.type === 'exists') return;
        if (n.type === 'aggregate') insideAgg = true;
        if (n.type === 'column' && !insideAgg) {
          const base = String(n.name).toLowerCase().split('.').pop();
          if (!allowed.has(base) && !base.startsWith('__agg_')) {
            const e = new Error(`Expression #1 of SELECT list contains column '${n.name}' which is not in GROUP BY clause`);
            e.code = 1055;
            throw e;
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'over') continue;
          checkProjectionCol(n[k], insideAgg);
        }
      };
      // 仅在投影列表含聚合（或窗口）的分组查询中启用严格校验；
      // 纯分组投影维持既有宽松口径，避免与历史行为分叉。
      const hasAggregate = statement.columns.some(c =>
        c.aggregate || c.over || (c.scalar && c.scalar.over) ||
        containsAggregateNode(c.scalar) || containsAggregateNode(c.caseExpr));
      if (hasAggregate) {
        for (const c of statement.columns) {
          if (c.aggregate || c.literal !== undefined || c.expr === '*') continue;
          if (c.over || (c.scalar && c.scalar.over)) continue;
          if (c.scalar) checkProjectionCol(c.scalar, false);
          else if (c.caseExpr) checkProjectionCol(c.caseExpr, false);
          else if (typeof c.expr === 'string' && c.expr) checkProjectionCol({ type: 'column', name: c.expr }, false);
        }
      }
      const cols = statement.columns.map(c => scalarColumnName(c));
      const rollupSource = rowsBeforeHaving || rows;
      const rowsForGroups = (statement.rollup && rollupSource.length > 0)
        // WITH ROLLUP：追加一个"全表汇总"分组（基于 HAVING 之前的全量行）
        ? rows.concat(this._rollupRows(rollupSource, statement.groupBy))
        : rows;
      const mapped = await this._projectRows(statement, rowsForGroups, (r) => {
        const group = r._group || [r];
        return statement.columns.map(c => scalarColumnValue(c, r, {
          _aggValue: this._aggValue.bind(this),
          _replaceAggregates: this._replaceAggregates.bind(this),
          group,
          groupRep: r,
          ctxAggregates: this.ctx ? this.ctx.aggregates : null,
        }));
      });
      // GROUP BY 路径此前直接 return，ORDER BY 完全没有生效
      //（SELECT dept, SUM(sal) AS total FROM emp GROUP BY dept ORDER BY total DESC
      //   返回的仍是分组出现顺序）。这里补上排序，规则与非分组路径一致。
      let outRows = mapped;
      if (statement.orderBy && mapped.length > 1) {
        const ordVal = (entry, o) => {
          const row = entry.row, src = entry.src;
          // row 是投影后的 [v1, v2, ...]，按列名下标取
          const name = typeof o.column === 'string' ? o.column
            : (o.column && o.column.type === 'column' ? o.column.name : null);
          const pos = (o.column && typeof o.column === 'object' && o.column.type === 'value'
            && typeof o.column.value === 'number') ? o.column.value
            : (typeof o.column === 'number' ? o.column : null);
          if (name === null && pos !== null && pos >= 1 && pos <= cols.length) {
            return row[pos - 1];
          }
          if (name !== null) {
            // #183：GROUP BY 路径的投影列名不带限定符，ORDER BY t1.b 要按 b 命中
            const bare = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
            const idx = cols.indexOf(name) !== -1 ? cols.indexOf(name) : cols.indexOf(bare);
            if (idx !== -1) return row[idx];
          }
          // #163：ORDER BY <聚合表达式> / <表达式> 必须按分组求值并遵守 dir，
          // 此前直接返回 null，DESC/ASC 都无法影响顺序。
          if (o.column && typeof o.column === 'object') {
            const group = (src && src._group) || [src];
            const copy = JSON.parse(JSON.stringify(o.column));
            this._replaceAggregates(copy, group);
            return resolveOperand(copy, src, this.ctx);
          }
          return null;
        };
        const cmp = (a, b) => {
          for (const o of statement.orderBy) {
            const r = compareSqlValues(ordVal(a, o), ordVal(b, o), o.dir, o.nulls);
            if (r !== 0) return r;
          }
          return 0;
        };
        outRows = mapped
          .map((row, i) => ({ row, src: rowsForGroups[i] }))
          .sort(cmp)
          .map(x => x.row);
      }
      if (statement.limit !== null) {
        const start = statement.offset || 0;
        outRows = outRows.slice(start, start + statement.limit);
      }
      return { ok: true, type: 'select', table: statement.from ? (statement.from.tables[0].table || null) : null, columns: cols, rows: outRows, raw: rowsForGroups };
    }

    let btreeOrdered = false;
    let btreeSliced = false;
    let sortedKeyed = null;
    let ordKeysLocal = null;
    if (statement.orderBy) {
      // #470：DISTINCT 查询的 ORDER BY 只能引用投影列，否则 MySQL 报 3065
      if (statement.distinct) {
        // audit20 S2-11：SELECT DISTINCT * 把全部底层列都投影出来，ORDER BY 引用其中
        // 任一列都合法；校验需把星号视为覆盖所有列，否则误报 3065。
        const hasStar = statement.columns.some(col =>
          col.expr === '*' || (col.scalar && col.scalar.type === 'star'));
        for (const o of statement.orderBy) {
          const c = o && o.column;
          if (c && typeof c === 'object') continue;   // 位置序号 / 表达式
          if (typeof c === 'number') continue;
          const name = String(c).toLowerCase();
          const base = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
          const projected = hasStar || statement.columns.some(col =>
            scalarColumnName(col).toLowerCase() === name ||
            scalarColumnName(col).toLowerCase() === base ||
            (col.alias && String(col.alias).toLowerCase() === name));
          if (!projected) {
            const e = new Error(`Expression #1 of ORDER BY clause is not in SELECT list, references column '${c}' which is not in SELECT list; this is incompatible with DISTINCT`);
            e.code = 3065;
            throw e;
          }
        }
      }
      // #716 / #715：有序索引直通 —— 单表 + 单列 ORDER BY + 排序列有 B-Tree 时，
      // 直接按索引顺序产出（带 LIMIT 只物化目标区间），跳过下面的全量排序。
      const btOrder = this._btreeOrderRows(statement, rows);
      if (btOrder) {
        rows = btOrder.rows;
        btreeSliced = !!btOrder.sliced;
        btreeOrdered = true;
      }
      if (!btreeOrdered) {
      // ORDER BY 项可能是列名字符串、表达式节点，或列的位置序号（ORDER BY 1，1-based）
      const ordNames = statement.columns.map(c => scalarColumnName(c));
      /*
       * 把排序键的解析**预先编译**，比较器里只做数组下标访问。
       *
       * 此前每次比较都调 `resolveOperand({type:'column', name}, row, ctx)` ——
       * 那个对象字面量是每次新建的。6.8 万行排序约 230 万次比较，
       * 就是 230 万次白白分配，实测占掉整个 ORDER BY 的大半时间
       * （10 万行 WHERE+ORDER+LIMIT 从 133ms 量级大幅下降）。
       *
       * 同时按「投影列名 → 下标」解析；命中就直接 `row[idx]`，
       * 不再走 resolveOperand 的通用路径。
       */
      // 把 ORDER BY 引用的输出列（别名或位置序号）解析回该列的**底层取值**。
      // 非分组路径的行对象键是底层列名（如 'v'），不是别名（'val'），
      // 直接 r['val'] 会取到 undefined，导致 ORDER BY 静默不排序。
      const resolveByColumn = (c) => {
        if (!c) return (r) => null;
        if (typeof c.expr === 'string' && c.expr !== '*') {
          const name = c.expr;
          const node = { type: 'column', name };
          return (r) => {
            const v = (r == null) ? undefined : r[name];
            return v !== undefined ? v : resolveOperand(node, r, this.ctx);
          };
        }
        // #398：窗口列的值已在窗口阶段写回行上，不能把带 over 的标量节点
        // 再当普通函数重算（会触发 1305 FUNCTION ROW_NUMBER does not exist）。
        if (c._windowKey || c.over || (c.scalar && c.scalar.over)) {
          return (r) => windowColumnValue(c, r);
        }
        // #473/#527：投影列可能是 CASE 表达式，排序列取不到该表达式的值
        if (c.caseExpr) return (r) => evaluateCaseVal(c.caseExpr, r, this.ctx);
        if (c.scalar) return (r) => resolveOperand(c.scalar, r, this.ctx);
        if (c.aggregate) return (r) => this._aggValue([r], c.aggregate, c.column, c.distinct, c.separator, c.orderBy, c.filter);
        const nm = c.alias;
        return (r) => (r == null ? null : r[nm]);
      };
      const ordKeys = statement.orderBy.map(o => {        const dir = o.dir === 'asc' ? 1 : -1;
        const nulls = o.nulls || null;
        // 位置序号：ORDER BY 1（1-based，指第 N 个输出列）
        const pos = (o.column && typeof o.column === 'object' && o.column.type === 'value' && typeof o.column.value === 'number')
          ? o.column.value
          : (typeof o.column === 'number' ? o.column : null);
        if (pos !== null && pos !== undefined) {
          return { dir, nulls, atRow: resolveByColumn(statement.columns[pos - 1]) };
        }
        if (typeof o.column === 'string') {
          const f = o.column;
          // 命中某个输出列的别名/列名 → 用该列的底层取值（修复别名排序）
          const idx = ordNames.findIndex(n => n === f);
          if (idx >= 0) return { dir, nulls, atRow: resolveByColumn(statement.columns[idx]) };
          const node = { type: 'column', name: f };
          return {
            dir,
            nulls,
            atRow: (r) => {
              const v = (r == null) ? undefined : r[f];
              return v !== undefined ? v : resolveOperand(node, r, this.ctx);
            },
          };
        }
        return { dir, nulls, atRow: (r) => resolveOperand(o.column, r, this.ctx) };
      });
      ordKeysLocal = ordKeys;

      // #520：ORDER BY 里的相关子查询（如 ORDER BY (SELECT COUNT(*) FROM b WHERE b.aid=a.id)）
      // 必须按当前行逐行重算。resolveOperand 的 subquery 分支只返回物化的 _value，
      // 比较器同步多次读取同一共享节点会互相覆盖，因此先逐行求值、把该行的所有
      // 排序键缓存下来，比较器只读缓存值（与 _projectRows 的「求值一行投影一行」同理）。
      const orderSubs = [];
      for (const o of statement.orderBy) {
        if (o.column && typeof o.column === 'object') this._collectSubqueries(o.column, orderSubs);
      }
      const outerAliases = this._outerAliases(statement);
      const correlated = orderSubs.filter(n => this._isCorrelated(n, outerAliases));
      let keyedRows;
      if (correlated.length > 0) {
        keyedRows = [];
        for (const r of rows) {
          for (const node of correlated) await this._evalCorrelated(node, r);
          keyedRows.push({ r, keys: ordKeys.map(k => k.atRow(r)) });
        }
      } else {
        keyedRows = rows.map(r => ({ r, keys: null }));
      }

      const cmp = (a, b) => {
        for (let i = 0; i < ordKeys.length; i++) {
          const k = ordKeys[i];
          const av = a.keys ? a.keys[i] : k.atRow(a.r);
          const bv = b.keys ? b.keys[i] : k.atRow(b.r);
          // P2-1: 字符串排序不走 localeCompare（受 locale 影响），统一在 compareSqlValues 里处理
          const r = compareSqlValues(av, bv, k.dir === 1 ? 'asc' : 'desc', k.nulls);
          if (r !== 0) return r;
        }
        return 0;
      };
      sortedKeyed = keyedRows.sort(cmp);
      rows = sortedKeyed.map(x => x.r);
      }
    }

    // DISTINCT ON (expr, ...)：行已按 ORDER BY 排序，按去重键分组保留每组首行。
    // 与整行 DISTINCT 不同：不折叠整行，只剔除同去重键的后续行。
    if (Array.isArray(statement.distinctOn) && statement.distinctOn.length) {
      const seenOn = new Set();
      const keptOn = [];
      for (const r of rows) {
        const onKey = bigintJson.stringify(ciFoldValue(
          statement.distinctOn.map(n => resolveOperand(n, r, this.ctx))));
        if (seenOn.has(onKey)) continue;
        seenOn.add(onKey);
        keptOn.push(r);
      }
      rows = keptOn;
    }

    if (statement.limit !== null && !btreeSliced) {
      const start = statement.offset || 0;
      // B5 修复：超大 LIMIT 时 start + limit 可能超过 Number.MAX_SAFE_INTEGER，
      // 导致 JS 精度丢失，slice 行为异常。这里加友好错误处理。
      let end;
      if (statement.limit > rows.length - start) {
        // LIMIT 超过实际行数是合法的，直接返回全部剩余行
        end = rows.length;
      } else if (start + statement.limit > Number.MAX_SAFE_INTEGER) {
        throw new Error(`LIMIT value ${statement.limit} is too large; maximum safe value is ${Number.MAX_SAFE_INTEGER - start}`);
      } else {
        end = start + statement.limit;
      }
      let kept = rows.slice(start, end);
      // WITH TIES：与第 n 行排序键并列的后续行一并返回（MySQL 8.0.21 / SQL:2008）。
      if (statement.limitWithTies && ordKeysLocal && sortedKeyed && kept.length > 0) {
        const keyOf = (e, i) => e.keys ? e.keys[i] : ordKeysLocal[i].atRow(e.r);
        const lastEntry = sortedKeyed[end - 1];
        const lastKey = ordKeysLocal.map((k, i) => keyOf(lastEntry, i));
        const tied = sortedKeyed.slice(end).filter(e =>
          ordKeysLocal.every((k, i) => compareSqlValues(keyOf(e, i), lastKey[i], k.dir === 1 ? 'asc' : 'desc', k.nulls) === 0));
        kept = kept.concat(tied.map(x => x.r));
      }
      rows = kept;
    }

    // 无分组、无聚合的正常输出
    const tableName = statement.from ? (statement.from.tables[0].table || null) : null;
    if (statement.columns.length === 1 && statement.columns[0].expr === '*') {
      const schemaKeys = schema ? Object.keys(schema) : [];
      let cols;
      // 有 JOIN 时，SELECT * 应展开所有表的列（合并后的行包含所有前缀列）
      const hasJoins = statement.from && statement.from.joins && statement.from.joins.length > 0;
      if (schema && !hasJoins) {
        // P1-17: SELECT * 按列声明顺序输出，不得把主键强制排到首位（MySQL 语义）
        cols = schemaKeys.filter(k => !isImplicitHiddenCol(k, schema[k]));
      } else if (rowsAll && rowsAll.columns && !hasJoins) {
        // #541：派生表作 JOIN 左表时不能只取左派生列清单，否则右表整列丢失
        cols = rowsAll.columns;
      } else {
        // JOIN 时：只使用带前缀的键，避免同一列重复。
        // 不能按裸名去重——右表同名列（如 b.id）会被丢弃，导致右表列全部丢失。
        if (hasJoins) {
          // #468：NATURAL JOIN 合并同名公共列 —— 右表公共列副本不重复输出。
          const naturalRight = new Set();
          for (const m of (this._curNaturalJoins || [])) {
            for (const col of m.shared) naturalRight.add(m.rightPrefix + '.' + col);
          }
          const seen = new Set();
          cols = [];
          // #692：按来源表顺序、每张表 schema 的列定义顺序展开，避免主键键被
          // 行对象的插入顺序挤到末尾。
          for (const prefix of (this._curJoinPrefixes || [])) {
            const ql = String(prefix).toLowerCase();
            const rowKeySet = new Set();
            for (const r of rows) {
              for (const k of Object.keys(r)) {
                if (k.includes('.') && k.slice(0, k.indexOf('.')).toLowerCase() === ql) rowKeySet.add(k);
              }
            }
            for (const k of this._schemaOrderedPrefixKeys(prefix, rowKeySet)) {
              if (naturalRight.has(k) || seen.has(k)) continue;
              seen.add(k); cols.push(k);
            }
          }
          for (const r of rows) {
            for (const k of Object.keys(r)) {
              if (!k.includes('.') || naturalRight.has(k) || seen.has(k)) continue;
              if (this._isHiddenJoinKey(k)) continue;
              seen.add(k); cols.push(k);
            }
          }
        } else {
          const allKeys = [];
          for (const r of rows) {
            for (const k of Object.keys(r)) {
              if (!allKeys.includes(k)) allKeys.push(k);
            }
          }
          cols = allKeys;
        }
      }
      // #468：NATURAL JOIN 左表公共列副本输出为裸列名（与标准一致），不再带表前缀。
      for (const m of (this._curNaturalJoins || [])) {
        for (const col of m.shared) {
          const li = cols.indexOf(m.leftPrefix + '.' + col);
          if (li >= 0) cols[li] = col;
        }
      }
      // 物化派生表（递归 CTE 结果）的行同时带 'c.n' 与 'n'：前者供限定引用、
      // 后者供非限定引用。SELECT * 会把两者都输出，同一列重复。
      // 按声明的列去重，优先取带前缀的那个键。
      const fi = statement.from && statement.from.tables && statement.from.tables[0];
      const vs = fi && fi.subquery && fi.subquery._virtualSource && fi.subquery.columns;
      if (vs && vs.length) {
        cols = vs.map(c => {
          const a = c.alias || c.expr;
          return (a && String(a).includes('.')) ? String(a) : `${fi.alias || fi.table}.${a}`;
        });
      }
      // #419：限定星号 o.* 只展开该表（或其别名）的列；行键带前缀时按前缀过滤。
      const starTable0 = statement.columns[0].starTable;
      if (starTable0) {
        const q0 = String(starTable0).toLowerCase();
        const dotted0 = cols.filter(k => String(k).includes('.'));
        if (dotted0.length) {
          cols = cols.filter(k => !String(k).includes('.') ||
            String(k).slice(0, String(k).indexOf('.')).toLowerCase() === q0);
        }
      }
      const outDefsStar = cols.map(c => this._defForOutputColumn(c, schema));
      return makeSelectResult({ table: tableName, columns: cols }, rows,
        r => cols.map((c, i) => formatSelectOutputValue(outDefsStar[i], (r[c] !== undefined ? r[c] : r[String(c).slice(String(c).indexOf('.') + 1)]))));
    }

    // P1-18: SELECT *, col —— 星号必须展开为全部列，列名与值对齐。
    // 此前把 '*' 当成单列输出嵌套数组，导致每行值错位重复/输出 null。
    if (statement.columns.some(c => c.expr === '*')) {
      const hasJoins2 = statement.from && statement.from.joins && statement.from.joins.length > 0;
      let starKeys = [];
      if (schema && !hasJoins2) {
        starKeys = Object.keys(schema).filter(k => !isImplicitHiddenCol(k, schema[k]));
      } else if (hasJoins2) {
        // JOIN 时：保留所有带前缀的键，不按裸名去重（否则右表同名列丢失）
        // #468：NATURAL JOIN 合并同名公共列 —— 右表的公共列副本不重复输出，只保留左表副本。
        const naturalRight = new Set();
        for (const m of (this._curNaturalJoins || [])) {
          for (const col of m.shared) naturalRight.add(m.rightPrefix + '.' + col);
        }
        const seenK = new Set();
        // #692：按来源表顺序 + 表 schema 列定义顺序展开，主键不再被行键插入顺序挤到末尾。
        for (const prefix of (this._curJoinPrefixes || [])) {
          const ql = String(prefix).toLowerCase();
          const rowKeySet = new Set();
          for (const r of rows) {
            for (const k of Object.keys(r)) {
              if (k.includes('.') && k.slice(0, k.indexOf('.')).toLowerCase() === ql) rowKeySet.add(k);
            }
          }
          for (const k of this._schemaOrderedPrefixKeys(prefix, rowKeySet)) {
            if (naturalRight.has(k) || seenK.has(k)) continue;
            seenK.add(k); starKeys.push(k);
          }
        }
        for (const r of rows) {
          for (const k of Object.keys(r)) {
            if (!k.includes('.') || naturalRight.has(k) || seenK.has(k)) continue;
            if (this._isHiddenJoinKey(k)) continue;
            seenK.add(k); starKeys.push(k);
          }
        }
      } else {
        const seenK = new Set();
        for (const r of rows) {
          for (const k of Object.keys(r)) {
            const bare = k.includes('.') ? k.slice(k.indexOf('.') + 1) : k;
            if (!seenK.has(bare)) { seenK.add(bare); starKeys.push(k); }
          }
        }
      }
      // #419：限定星号 o.* 只取前缀为该表/别名的行键
      const qualifiedKeys = (q) => {
        const ql = String(q).toLowerCase();
        const rowKeySet = new Set();
        for (const r of rows) {
          for (const k of Object.keys(r)) {
            if (k.includes('.') && k.slice(0, k.indexOf('.')).toLowerCase() === ql) rowKeySet.add(k);
          }
        }
        // #692：该表 schema 列定义顺序优先，与单表 SELECT * 一致
        return this._schemaOrderedPrefixKeys(q, rowKeySet);
      };
      const starKeyLists = statement.columns.map(c =>
        c.expr === '*' ? (c.starTable ? qualifiedKeys(c.starTable) : starKeys) : null);
      const cols = [];
      for (const c of statement.columns) {
        if (c.expr === '*') { for (const k of (c.starTable ? qualifiedKeys(c.starTable) : starKeys)) cols.push(k.includes('.') ? k.slice(k.indexOf('.') + 1) : k); }
        else cols.push(scalarColumnName(c));
      }
      /*
       * 预先编译每列的取值函数。
       *
       * 此前循环里每次调用都新建 `{type:'column', name}` 对象字面量，
       * 10 万行 × N 列就是 10 万 × N 次白分配 —— 实测光 `SELECT id FROM t`
       * 就要 94ms，其中绝大部分是这个。
       *
       * 最常见的「普通列名」直接走属性访问，不再过 resolveOperand 的通用路径；
       * 取不到值才退回（兼容点号路径、限定引用等）。
       */
      const outDefsMixed = cols.map(c => this._defForOutputColumn(c, schema));
      const starIdx = [];
      const colGetters = statement.columns.map((c, ci) => {
        if (c.expr === '*') { starIdx.push(ci); return null; }
        if (c.over || (c.scalar && c.scalar.over)) return (r) => windowColumnValue(c, r);
        if (c.scalar) return (r) => projectScalar(resolveOperand(c.scalar, r, this.ctx));
        if (c.literal !== undefined) return () => c.literal;
        if (c.caseExpr) return (r) => projectScalar(evaluateCaseVal(c.caseExpr, r));
        if (typeof c.expr === 'string') {
          const f = c.expr;
          const node = { type: 'column', name: f };
          return (r) => {
            const v = (r == null) ? undefined : r[f];
            return v === undefined
              ? projectScalar(resolveOperand(node, r, this.ctx))
              : projectScalar(boxJsonColumnScalar(f, v, this.ctx));
          };
        }
        const node2 = { type: 'column', name: c.expr };
        return (r) => projectScalar(resolveOperand(node2, r, this.ctx));
      });

      const project = (r) => {
        const out = [];
        for (let ci = 0; ci < colGetters.length; ci++) {
          const g = colGetters[ci];
          if (g === null) {
            for (const k of starKeyLists[ci]) out.push(r[k] !== undefined ? r[k] : r[String(k).slice(String(k).indexOf('.') + 1)]);
          } else out.push(g(r));
        }
        for (let k = 0; k < out.length; k++) out[k] = formatSelectOutputValue(outDefsMixed[k], out[k]);
        return out;
      };
      if (this._hasCorrelatedSubqueries(statement)) {
        const mapped = await this._projectRows(statement, rows, project);
        return { ok: true, type: 'select', table: tableName, columns: cols, rows: mapped, raw: rows };
      }
      return makeSelectResult({ table: tableName, columns: cols }, rows, project);
    }

    const cols = statement.columns.map(c => scalarColumnName(c));
    const outDefsPlain = statement.columns.map(c => {
      if (!c) return null;
      if (c.scalar && c.scalar.type === 'column') return this._defForOutputColumn(c.scalar.name, schema);
      if (c.expr && typeof c.expr === 'string' && c.expr !== '*') return this._defForOutputColumn(c.expr, schema);
      return null;
    });
    const projectCol = (r) => statement.columns.map((c, i) => {
      let v;
      if (c.over || (c.scalar && c.scalar.over)) v = windowColumnValue(c, r);
      else if (c.scalar) v = projectScalar(resolveOperand(c.scalar, r, this.ctx));
      else if (c.literal !== undefined) v = c.literal;
      else if (c.caseExpr) v = projectScalar(evaluateCaseVal(c.caseExpr, r, this.ctx));
      else v = projectScalar(boxJsonColumnScalar(c.expr, resolveOperand({ type: 'column', name: c.expr }, r, this.ctx), this.ctx));
      return formatSelectOutputValue(outDefsPlain[i], v);
    });
    if (this._hasCorrelatedSubqueries(statement)) {
      const mapped = await this._projectRows(statement, rows, projectCol);
      return { ok: true, type: 'select', table: tableName, columns: cols, rows: mapped, raw: rows };
    }
    return makeSelectResult({ table: tableName, columns: cols }, rows, projectCol);
  }
}

/** 跳过一个引号串（含转义/反引号成对），返回闭合引号之后的下标 */
function skipQuoted(sql, i, q) {
  const n = sql.length;
  i++;   // 跳过起始引号
  while (i < n) {
    const c = sql[i];
    if (q === '`') {
      // 反引号标识符内部反斜杠不是转义符；两个连续反引号表示一个字面反引号。
      if (c === '`') {
        if (sql[i + 1] === '`') { i += 2; continue; }
        return i + 1;
      }
      i++;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === q) return i + 1;
    i++;
  }
  return n;   // 未闭合：到结尾
}

function splitStatements(sql, opts = {}) {
  if (typeof sql !== 'string') {
    throw new Error('splitStatements: sql must be a string');
  }
  const maxLength = opts.maxLength == null ? DEFAULT_MAX_SQL_LENGTH : opts.maxLength;
  if (typeof maxLength === 'number' && Number.isFinite(maxLength) && sql.length > maxLength) {
    throw new Error(
      `SQL text too large: ${sql.length} chars exceeds limit of ${maxLength} ` +
      `(raise opts.maxSqlLength to allow larger input)`
    );
  }
  const statements = [];
  // 用「区间切片」收集，而不是逐字符拼接：既避免 `current += c` 的 O(n²) 拷贝放大，
  // 也避免为每个字符建一个小字符串对象（20MB 无分号输入下两者都会打爆默认堆）。
  let parts = [];
  const take = end => { parts.push(sql.slice(segStart, end)); };
  const flush = () => {
    if (parts.length === 0) return;
    const stmt = parts.join('').trim();
    parts = [];
    if (stmt) statements.push(stmt);
  };

  let segStart = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') { i = skipQuoted(sql, i, c); continue; }
    if (c === '-' && sql[i + 1] === '-' && dashDashStartsComment(sql, i)) {
      // 行注释：丢弃注释文本本身（与原实现一致），保留其后的换行
      take(i);
      while (i < n && sql[i] !== '\n') i++;
      segStart = i;
      continue;
    }
    if (c === '#' && sql[i + 1] !== '>') {
      take(i);
      while (i < n && sql[i] !== '\n') i++;
      segStart = i;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      // 块注释：原实现会保留 `/* */` 原文，这里通过切片一并保留
      i += 2;
      while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    if (c === ';') {
      take(i);
      flush();
      i++;
      segStart = i;
      continue;
    }
    i++;
  }
  take(n);
  flush();
  return statements;
}

function parseSQL(sql, dialect) {
  const tokens = tokenize(sql, dialect);
  const parser = new Parser(tokens, dialect);
  const stmt = parser.parseStatement();
  if (parser.peek().type !== 'eof') {
    // audit14 F04：语句尾部残留 token 同样归 ER_PARSE_ERROR 1064，并带出错位置
    const leftover = parser.peek();
    const err = createError('ER_PARSE_ERROR', `Unexpected token '${leftover.value}' after statement`);
    err.position = (typeof leftover.pos === 'number' ? leftover.pos : 0) + 1;
    throw err;
  }
  return stmt;
}

function hasComments(sql) {
  let inStr = null;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (inStr) {
      if (c === '\\') i += 2;
      else { if (c === inStr) inStr = null; i++; }
      continue;
    }
    if (c === "'" || c === '"') { inStr = c; i++; continue; }
    if (c === '`') { i++; while (i < sql.length && sql[i] !== '`') i++; i++; continue; }
    if (c === '-' && sql[i + 1] === '-' && dashDashStartsComment(sql, i)) return true;
    if (c === '#' && sql[i + 1] !== '>') return true;   // '#>' / '#>>' 是 JSON 操作符，不是注释
    if (c === '/' && sql[i + 1] === '*') return true;
    i++;
  }
  return false;
}

function escapeId(name) {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

function escapeValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return value.toString();   // Issue #38：精确的整数字面量
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) {
    const p = n => String(n).padStart(2, '0');
    return `'${value.getUTCFullYear()}-${p(value.getUTCMonth() + 1)}-${p(value.getUTCDate())} ${p(value.getUTCHours())}:${p(value.getUTCMinutes())}:${p(value.getUTCSeconds())}'`;
  }
  if (isBinaryValue(value)) return "UNHEX('" + value.bytes.toString('hex').toUpperCase() + "')";
  if (Buffer.isBuffer(value)) return "X'" + value.toString('hex') + "'";
  if (Array.isArray(value)) {
    if (value.some(Array.isArray)) {
      return value.map(row => '(' + row.map(escapeValue).join(', ') + ')').join(', ');
    }
    return value.map(escapeValue).join(', ');
  }
  if (ArrayBuffer.isView(value)) {
    // TypedArray（Float32Array/Float64Array 等）向量：转普通数组后序列化，
    // 避免被当成普通对象 JSON 成索引对象而 ER_VECTOR_INVALID。
    return escapeValue(JSON.stringify(Array.from(value)));
  }
  // P1-25: 对象参数先 JSON 序列化，再走与字符串完全相同的转义通道。
  // 此前只对单引号做替换，反斜杠原样拼进 SQL 文本，解析时丢失/翻倍，
  // 导致 C:\temp\x 这类值存成两个反斜杠或直接 JSON 解析失败。
  if (typeof value === 'object') return escapeValue(JSON.stringify(value));
  const str = String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\0/g, '\\0')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\u001a/g, '\\Z');
  return "'" + str + "'";
}

function applyParams(sql, values) {
  const args = values || [];
  let count = 0;
  let out = '';
  let idx = 0;             // 匿名 ? 的"下一个未占用槽"游标
  const used = new Set();  // 已被编号占位符 ?N/$N 占用的参数槽
  let hasIndexed = false;  // 是否出现过编号占位符（混用时 Too many 检查会误判）
  let inStr = null;
  let i = 0;
  const named = {};
  let hasNamed = false;
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    hasNamed = true;
  }
  const n = sql.length;
  // #92：匿名 ? 按顺序消费"尚未被编号占位符占用"的最小槽，避免编号 ?N 劫持游标。
  const nextFree = () => { while (used.has(idx)) idx++; return idx; };
  // A22-S13-06：扁平数组在 IN 列表上下文（`IN (?)`）保持逗号展开；其余位置
  // （INSERT/UPDATE 列绑定，如向量列）作为单值序列化为 JSON 串下送，
  // 目标列的类型/维度校验交给写入路径完成。
  const bindParam = (v) => {
    const tail = out.replace(/\s+$/, '');
    // ANY/ALL/SOME($1) 与 IN(?) 一样需要把数组展开为元素列表（如 = ANY(1, 3)）。
    if (Array.isArray(v) && !v.some(Array.isArray)
        && !/\bIN\s*\($/i.test(tail) && !/\b(?:ANY|ALL|SOME)\s*\(\s*$/i.test(tail)) {
      return escapeValue(JSON.stringify(v));
    }
    return escapeValue(v);
  };
  while (i < n) {
    const c = sql[i];
    if (inStr) {
      out += c;
      if (c === '\\' && i + 1 < n) { out += sql[i + 1]; i += 2; continue; }
      if (c === inStr) inStr = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { inStr = c; out += c; i++; continue; }
    // 跳过注释：`--` 和 `#`（但 `#>` / `#>>` 是 JSON 操作符，不是注释）
    if (c === '-' && sql[i + 1] === '-') {
      // 行注释：整段跳过，保留换行（不在注释里的字符不进入 out）
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '#' && sql[i + 1] !== '>') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      // 块注释：整段跳过
      i += 2;
      while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      if (i + 1 < n) i += 2; else i = n;
      continue;
    }
    if (c === '?' && sql[i + 1] === '?') {
      if (hasNamed) { out += escapeId(args['@@']); }
      else {
        const k = nextFree();
        if (k >= args.length) throw new Error('Not enough parameters for SQL: expected ' + (count + 1));
        out += escapeId(args[k]);
        used.add(k);
        idx++;
      }
      count++;
      i += 2;
      continue;
    }
    if (c === '?') {
      if (sql[i + 1] >= '0' && sql[i + 1] <= '9') {
        // ?N 编号占位符
        let num = '';
        let j = i + 1;
        while (j < sql.length && sql[j] >= '0' && sql[j] <= '9') { num += sql[j]; j++; }
        const n = parseInt(num, 10);
        if (hasNamed) {
          if (!(n in args)) throw new Error(`No value for parameter ?${n}`);
          out += bindParam(args[n]);
        } else {
          if (n - 1 >= args.length) throw new Error(`Not enough parameters for SQL: expected ?${n}`);
          out += bindParam(args[n - 1]);
          used.add(n - 1);
          hasIndexed = true;
        }
        count++;
        i = j;
        continue;
      }
      if (hasNamed) { out += bindParam(args['?']); }
      else {
        const k = nextFree();
        if (k >= args.length) throw new Error('Not enough parameters for SQL: expected ' + (count + 1));
        out += bindParam(args[k]);
        used.add(k);
        idx++;
      }
      count++;
      i++;
      continue;
    }
    // PostgreSQL dollar-quoted string: $$...$$ / $tag$...$tag$
    // 必须先于 $N 参数处理，否则字符串里的 $1 会被错误替换。
    if (c === '$' && !(sql[i + 1] >= '0' && sql[i + 1] <= '9')) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j++;
      if (sql[j] === '$') {
        const delim = sql.slice(i, j + 1);
        const end = sql.indexOf(delim, j + 1);
        if (end !== -1) {
          out += sql.slice(i, end + delim.length);
          i = end + delim.length;
          continue;
        }
      }
    }
    // $N 编号占位符（PG 风格）：$1 / $2 ...
    if (c === '$' && i + 1 < sql.length && sql[i + 1] >= '0' && sql[i + 1] <= '9') {
      let num = '';
      let j = i + 1;
      while (j < sql.length && sql[j] >= '0' && sql[j] <= '9') { num += sql[j]; j++; }
      const n = parseInt(num, 10);
      if (hasNamed) {
        if (!(n in args)) throw new Error(`No value for parameter $${n}`);
        out += bindParam(args[n]);
      } else {
        if (n - 1 >= args.length) throw new Error(`Not enough parameters for SQL: expected $${n}`);
        out += bindParam(args[n - 1]);
        used.add(n - 1);
        hasIndexed = true;
      }
      count++;
      i = j;
      continue;
    }
    // 系统变量 @@version / @@version_comment：原样放行，不能被当成 @name 命名占位符绑定
    if (c === '@' && sql[i + 1] === '@') {
      let j = i + 2;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    // #671：`::` 是 PostgreSQL 显式类型转换符（$1::int / $1::text / $1::jsonb），
    // 不能把紧随其后的 `:int` 切成命名占位符；相邻双冒号原样保留。
    // PG `::` 类型转换符不是命名占位符，原样保留，避免被误判成 :name 参数。
    if (c === ':' && sql[i + 1] === ':') {
      out += '::';
      i += 2;
      continue;
    }
    if ((c === ':' || c === '@' || c === '$') && i + 1 < sql.length && /[A-Za-z_]/.test(sql[i + 1])) {
      // 命名占位符 :name @name $name
      let name = '';
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) { name += sql[j]; j++; }
      if (!hasNamed) throw new Error(`Named parameter ${c}${name} requires an object of parameters`);
      // better-sqlite3 兼容：绑定对象键可带可省前缀（裸名 / `:n` / `@n` / `$n`），
      // 查参顺序：裸名 → `:` 前缀 → `@` 前缀 → `$` 前缀，任一命中即取值。
      let value;
      let found = false;
      for (const k of [name, ':' + name, '@' + name, '$' + name]) {
        if (k in args) { value = args[k]; found = true; break; }
      }
      if (!found) throw new Error(`No value for parameter ${c}${name}`);
      out += bindParam(value);
      count++;
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  // #92：混用编号占位符 ?N/$N 时，idx（匿名游标）与 args.length 的"恰好相等"判断
  // 不可靠（编号占位符会占用任意槽），会误报 Too many。纯匿名场景保留严格检查。
  if (!hasNamed && !hasIndexed && idx !== args.length) {
    throw new Error(`Too many parameters for SQL: got ${args.length}, expected ${count}`);
  }
  return out;
}

// 把执行器结果补齐为 README 承诺的结果信封
// （columnTypes / rowCount / message / command / durationMs / warnings）
function buildResultEnvelope(stmt, r, durationMs) {
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return r;
  // #718：这里**不能**用 `{ ...r }` 展开。makeSelectResult 把 rows 做成了
  // enumerable 的惰性 getter（10 万行投影 = 10 万个数组），展开会触发 getter
  // 把整份投影立刻物化出来 —— 只读 raw 的调用方白白付这份内存，且
  // 「不读 rows 就不付代价」的优化被完全抵消。
  // 改为：按原描述符逐个拷贝（保持 enumerable / getter 语义），
  // 不触发任何 getter。
  const out = {};
  for (const key of Object.getOwnPropertyNames(r)) {
    const desc = Object.getOwnPropertyDescriptor(r, key);
    if (!desc) continue;
    Object.defineProperty(out, key, desc);
  }
  const t = stmt && stmt.type;
  if (out.command === undefined) out.command = String(t || '').toUpperCase();
  if (out.affectedRows === undefined) out.affectedRows = 0;
  if (out.rowCount === undefined) {
    // #718：不能用 `Array.isArray(out.rows)` 取行数 —— rows 可能是惰性 getter，
    // 读它就等于强制物化 10 万行投影。
    // 惰性路径下 rows 与源行等长，用 __jsqlSource.raw.length；
    // 非惰性路径下直接读 rows 长度。
    const rowsDesc0 = Object.getOwnPropertyDescriptor(out, 'rows');
    let len;
    if (rowsDesc0 && rowsDesc0.get) {
      const src0 = out.__jsqlSource;
      len = (src0 && Array.isArray(src0.raw)) ? src0.raw.length : 0;
    } else if (Array.isArray(out.rows)) {
      len = out.rows.length;
    } else {
      len = (typeof out.affectedRows === 'number' ? out.affectedRows : 0);
    }
    out.rowCount = len;
  }
  if (out.warnings === undefined) out.warnings = [];
  /*
   * result.raw 的原始契约：与 columns / rows 指向**同一份**结果，只是对象形式。
   *
   * 证据在 lib/prepared.js 的 get()：raw 缺失时它会用 columns + rows[0]
   * 现场拼出等价对象 —— 说明 raw 本就该是「columns × rows 的 zip」。
   *
   * 但 executeSelect 的多个分支直接把「投影前的源行」塞进 raw
   * （rows: mapped, raw: rows）。于是聚合 / 计算列 / 无 FROM 查询里，
   * raw 变成 undefined、{_virtual:true}，或是缺了计算列的源行对象
   * （GROUP BY 还会泄露内部 _group）。见 issue #43。
   *
   * 与其逐个分支改，不如在统一出口兑现契约：只要结果是 SELECT 且有
   * columns + rows，就从投影后的元组重建对象形式。非元组行保持原样。
   *
   * #718：重建的原料不能是 `out.rows` —— rows 可能是惰性 getter，读它就等于
   * 强制物化 10 万个投影数组，「只读 raw 的调用方不付投影成本」的优化被抵消。
   * 优先从 __jsqlSource（源行 + 投影函数）直接派生对象形态：一次投影、
   * 不产生中间数组；没有 __jsqlSource 时才回退到读 rows。
   */
  const src = out.__jsqlSource;
  const rowsDesc2 = Object.getOwnPropertyDescriptor(out, 'rows');
  const hasRows = src || (rowsDesc2 && !rowsDesc2.get ? Array.isArray(out.rows) : true);
  if (t === 'select' && Array.isArray(out.columns) && hasRows) {
    const cols = out.columns;
    const previousRaw = src ? src.raw : out.raw;
    let cachedRaw = null;
    // 惰性构造：10 万行的结果集要新建 10 万个对象，而绝大多数调用方只用
    // rows。getter 首次访问才构造并缓存；Object.keys / JSON.stringify 等
    // 正常读取行为不受影响（enumerable: true）。
    // 保留 setter：个别分支会直接给 raw 赋值，不能让它变成只读。
    Object.defineProperty(out, 'raw', {
      configurable: true,
      enumerable: true,
      get() {
        if (cachedRaw === null) {
          if (src) {
            // 从源行直接投影出对象形态，不经过 rows 的中间数组。
            const objs = new Array(src.raw.length);
            for (let i = 0; i < src.raw.length; i++) {
              const vals = src.project(src.raw[i]);
              const obj = {};
              for (let j = 0; j < cols.length; j++) obj[cols[j]] = vals[j];
              objs[i] = obj;
            }
            finalizeRowsArray(objs);
            cachedRaw = objs;
          } else {
            const projected = out.rows;
            cachedRaw = projected.map((row, i) => {
              if (!Array.isArray(row)) {
                return (Array.isArray(previousRaw) && previousRaw[i] !== undefined) ? previousRaw[i] : row;
              }
              const obj = {};
              for (let j = 0; j < cols.length; j++) obj[cols[j]] = row[j];
              return obj;
            });
          }
        }
        return cachedRaw;
      },
      set(v) { cachedRaw = v; },
    });
  }
  if (out.durationMs === undefined) out.durationMs = durationMs;
  if (out.message === undefined) {
    out.message = t === 'select'
      ? `${out.rowCount} row${out.rowCount === 1 ? '' : 's'} selected`
      : `${out.affectedRows} row${out.affectedRows === 1 ? '' : 's'} affected`;
  }
  return out;
}

// SELECT 结果的列类型：单表查询按 schema 推断；表达式/多表查询该列为 null
async function inferColumnTypes(engine, stmt, r) {
  if (!r || !Array.isArray(r.columns)) return undefined;
  let schema = null;
  try {
    const t = stmt && stmt.type === 'select' && stmt.from &&
      Array.isArray(stmt.from.tables) && stmt.from.tables.length === 1
      ? stmt.from.tables[0].table : null;
    if (t && engine && typeof engine.getTableSchema === 'function') schema = await engine.getTableSchema(t);
  } catch (e) { schema = null; }
  const defs = (stmt && Array.isArray(stmt.columns)) ? stmt.columns : [];
  const aggType = (fn) => String(fn).toUpperCase() === 'COUNT' ? 'INT' : 'FLOAT';
  return r.columns.map((name) => {
    // #240：先按输出列找到对应表达式；聚合列按聚合函数类型，不能拿别名回查表列
    const c = defs.find((d) => scalarColumnName(d) === name);
    if (c) {
      if (c.aggregate) return aggType(c.aggregate);
      // 标量日期函数按真实类型通告：NOW/CURRENT_TIMESTAMP/SYSDATE/LOCALTIME/LOCALTIMESTAMP → DATETIME；
      // CURDATE/CURRENT_DATE/UTC_DATE → DATE；CURTIME/CURRENT_TIME/UTC_TIME → TIME。
      if (c.scalar && c.scalar.type === 'func') {
        const fn = String(c.scalar.name || '').toUpperCase();
        if (['LAST_INSERT_ID', 'LAST_INSERT_ROWID'].includes(fn)) return 'BIGINT';
        if (['NOW', 'CURRENT_TIMESTAMP', 'SYSDATE', 'LOCALTIME', 'LOCALTIMESTAMP', 'UTC_TIMESTAMP'].includes(fn)) return 'DATETIME';
        if (['CURDATE', 'CURRENT_DATE', 'UTC_DATE'].includes(fn)) return 'DATE';
        if (['CURTIME', 'CURRENT_TIME', 'UTC_TIME'].includes(fn)) return 'TIME';
      }
      if (c.scalar && containsAggregateNode(c.scalar)) return 'FLOAT';
      if (c.scalar && c.scalar.type === 'column' && schema && schema[c.scalar.name]) {
        return sqlTypeName(schema[c.scalar.name].type).toUpperCase();
      }
      if (typeof c.expr === 'string' && c.expr !== '*' && (!c.alias || c.alias === c.expr)) {
        const def = schema && schema[c.expr];
        if (def && def.type) return sqlTypeName(def.type).toUpperCase();
      }
      return null;
    }
    const def = schema && schema[name];
    return def && def.type ? sqlTypeName(def.type).toUpperCase() : null;
  });
}

// 结果里的大整数（> MAX_SAFE_INTEGER 的 BigInt）在 JSON.stringify / wasm 绑定下
// 无法序列化（"Do not know how to serialize a BigInt"）。输出前递归转成字符串，
// 保留精度且可序列化；内部运算仍走 BigInt，精度不丢。
function finalizeBigInts(value, seen) {
  if (typeof value === 'bigint') return value.toString();
  // Issue #108：二进制值在结果信封里降级为 latin1 字符串，对外 API 形状不变
  if (isBinaryValue(value)) return value.toString();
  if (Array.isArray(value)) {
    if (!seen) seen = new Set();
    if (seen.has(value)) return value;
    seen.add(value);
    for (let i = 0; i < value.length; i++) value[i] = finalizeBigInts(value[i], seen);
    return value;
  }
  if (value && typeof value === 'object') {
    // Buffer / Date / RegExp 等特殊对象不深入（Buffer 是 Uint8Array，逐字节递归会爆栈）
    if (value instanceof Buffer || value instanceof Date || value instanceof RegExp) return value;
    if (!seen) seen = new Set();
    if (seen.has(value)) return value;
    seen.add(value);
    for (const k of Object.keys(value)) value[k] = finalizeBigInts(value[k], seen);
    return value;
  }
  return value;
}

/**
 * 把结果行里的 BigInt 归一化成字符串（就地修改）。
 *
 * 行的形状是规则的：元组行是值数组，对象行是 {col: value}。绝大多数元素是
 * number / string / null —— 根本不可能是 BigInt。用紧凑循环只做 typeof 检查，
 * 遇到嵌套对象才退回通用实现。语义与深递归等价，但不为每个标量建 Set 条目。
 *
 * #718：rows / raw 现在都可能是惰性 getter，没有「统一的收尾时机」。
 * 归一化必须跟着物化走 —— 在 makeSelectResult 的 getter 里、raw 派生时各调一次。
 */
function finalizeRowsArray(rows) {
  if (!Array.isArray(rows)) return rows;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (Array.isArray(row)) {
      for (let j = 0; j < row.length; j++) {
        const v = row[j];
        if (typeof v === 'bigint') row[j] = v.toString();
        else if (v && typeof v === 'object') row[j] = finalizeBigInts(v);
      }
    } else if (row && typeof row === 'object') {
      const keys = Object.keys(row);
      for (let j = 0; j < keys.length; j++) {
        const v = row[keys[j]];
        if (typeof v === 'bigint') row[keys[j]] = v.toString();
        else if (v && typeof v === 'object') row[keys[j]] = finalizeBigInts(v);
      }
    }
  }
  return rows;
}

/**
 * SQLResult 专用的 BigInt 收尾 —— 保留语义，去掉 20 万次递归和 Set.add。
 *
 * 通用 finalizeBigInts 会对 rows（10 万个数组）+ raw（10 万个对象）逐个
 * 深递归，每进一个对象就 seen.add 一次。node --prof 显示光
 * SetPrototypeAdd 就占 18 ticks（约 14% JS），加上 finalizeBigInts 自身
 * 共 ~23% JS ticks，整体 33% 时间花在 GC 上。
 *
 * #718：rows 现在可能是惰性 getter —— 读它就等于强制物化 10 万行投影，
 * 把「只读 raw 的调用方不付投影成本」的优化抵消。所以这里**不读** r.rows：
 * 归一化跟着物化走（见 makeSelectResult / buildResultEnvelope 的 raw 派生）。
 */
function finalizeResultBigInts(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return finalizeBigInts(r);

  // rows 若不是惰性 getter（普通数组），就地归一化；若是 getter，物化时
  // 已由 finalizeRowsArray 归一化过，这里不能读它（会强制物化）。
  // 注意：判断本身也不能用 Array.isArray(r.rows) —— 那会触发 getter。
  const rowsDesc = Object.getOwnPropertyDescriptor(r, 'rows');
  if (rowsDesc && !rowsDesc.get) {
    const rows = r.rows;
    if (Array.isArray(rows)) finalizeRowsArray(rows);
  }

  // 不再遍历 r.raw：
  //   1. raw 的每个值都派生自 rows（见 buildResultEnvelope），rows 已在上面
  //      逐元素处理过，不会漏 BigInt；
  //   2. raw 现在是惰性 getter（首次访问才构造），这里读它会立刻触发构造，
  //      把「不读 raw 就不付代价」的优化完全抵消掉。
  // 若某个非元组行的 fallback raw 真含 BigInt，会在首次访问后由调用方的
  // JSON 序列化暴露出来——这是刻意接受的权衡（见 buildResultEnvelope 注释）。

  // 其余字段（columns / insertId / ids / columnTypes / 元数据）都很小，
  // 走通用实现，保证不漏掉任何可能含 BigInt 的位置。
  for (const k of Object.keys(r)) {
    if (k === 'rows' || k === 'raw') continue;
    r[k] = finalizeBigInts(r[k]);
  }
  return r;
}

// audit13 A-03：把 LIMIT/OFFSET 占位符节点按 ctx.params 解析为非负整数；
// 解析不出绑定整数时抛 ER_PARSE_ERROR（沿用 #186「LIMIT 必须是非负整数」口径）。
function normalizeLimitOffset(stmt, params) {
  if (!stmt) return;
  const resolve = (node, kind) => {
    if (node == null) return node;
    if (typeof node === 'number') return node;
    if (node && typeof node === 'object' && node.type === 'param') {
      const i = node.index != null && node.index !== '??' ? node.index - 1 : (node.position || 0);
      const val = params ? params[i] : undefined;
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0) return val;
      if (typeof val === 'bigint' && val >= 0n) return Number(val);
    }
    throw createError('ER_PARSE_ERROR', `${kind} must be a non-negative integer`);
  };
  if (stmt.limit != null) stmt.limit = resolve(stmt.limit, 'LIMIT');
  if (stmt.offset != null) stmt.offset = resolve(stmt.offset, 'OFFSET');
}

async function executeSQL(engine, sql, paramsOrOpts, opts = {}) {
  // 参数守卫：engine 必须是引擎对象，sql 必须是字符串。误用时报清晰错误，
  // 而不是在后续像 `reading 'length'` 那样抛出令人费解的 TypeError。
  if (typeof engine !== 'object' || engine === null) {
    if (typeof engine === 'string') {
      throw new Error(
        `executeSQL(engine, sql, ...) 参数错误：第一个参数不能是 SQL 字符串，必须传 engine 引擎对象。\n` +
        `正确用法：await executeSQL(db, '${engine.slice(0, 40)}…');  // db 是含 hasTable/find/getTableSchema 的对象`
      );
    }
    throw new Error(
      `executeSQL(engine, sql, ...) 参数错误：缺少第一个参数 engine。\n` +
      `正确用法：await executeSQL(db, 'SELECT 1');  // db 需是含 hasTable/find/getTableSchema 的引擎对象`
    );
  }
  if (typeof sql !== 'string' || sql.length === 0) {
    throw new Error(
      `executeSQL(engine, sql, ...) 参数错误：第二个参数 sql 必须是有效的 SQL 字符串`
    );
  }
  if (Array.isArray(paramsOrOpts)) {
    sql = applyParams(sql, paramsOrOpts);
  } else if (paramsOrOpts && typeof paramsOrOpts === 'object') {
    // 第三参为对象时：含已知 opts 键 → 视为 opts；否则视为命名参数（{id: 1} → :id / $id）
    const OPTS_KEYS = ['safety', 'session', 'params', 'functions', 'aggregates',
      'allowComments', 'maxStatements', 'maxSqlLength', 'dialect',
      'allowStacked', 'infoSchemaProvider', 'allowWrites'];
    const looksLikeOpts = Object.keys(paramsOrOpts).some(k => OPTS_KEYS.includes(k));
    if (looksLikeOpts) opts = paramsOrOpts;
    else sql = applyParams(sql, paramsOrOpts);
  } else {
    // 未传参数时也要校验裸 ? / 命名占位符：缺参与「1 个参数配 2 个占位符」同口径
    // 报错，而不是把占位符静默留到执行器按 NULL 求值。这里只做校验、不重写 SQL
    // （注释等原文要保留给后续安全策略检查）。
    applyParams(sql, []);
  }
  if (opts.safety !== false) {
    if (!opts.allowComments && hasComments(sql)) {
      throw new Error('SQL comments are disabled for security (--, #, /* */)');
    }
  }
  let statements = splitStatements(sql, { maxLength: opts.maxSqlLength });
  // #345：只有注释（/* */、--、#）的片断 tokenize 后为空，此前会走进 Parser 返回 null，
  // 再被 buildResultEnvelope 读 .type 抛裸 TypeError。纯空白语句早就是空结果，
  // 这里把纯注释统一成同一条路。
  statements = statements.filter((s0) => tokenize(s0).some((t) => t.type !== 'eof'));
  // 多语句门禁：maxStatements 是显式语句条数上限，同时也是放行多条语句的开关；
  // 未显式传 maxStatements 时由安全模式的 stacked 门按单语句拦截。
  // allowStacked: true 是等价显式放行。
  if (opts.maxStatements != null && statements.length > opts.maxStatements) {
    throw createError('ER_MULTI_STATEMENTS_DISABLED', statements.length, opts.maxStatements);
  }
  if (opts.safety !== false) {
    // 堆叠 SQL（分号分隔多语句）：经典注入/误操作向量，默认拦截。
    // 需要多语句调用方显式传 { allowStacked: true } 或 { maxStatements: <n> }
    // （mysql 兼容层在 multipleStatements:true 时会传 allowStacked）。
    if (statements.length > 1 && opts.allowStacked !== true && opts.maxStatements == null) {
      throw new Error(
        `SQL statement blocked by security policy: stacked statements (${statements.length} statements in one call). ` +
        `Pass { maxStatements: <n> } or { allowStacked: true } to allow multiple statements.`
      );
    }
    for (const stmtSql of statements) {
      const guardStmt = parseSQL(stmtSql, opts.dialect);
      // audit14 pr07：DELETE/UPDATE 目标表不存在时先抛 1146，不能被后面的
      // 无-WHERE 守卫抢先报成「without WHERE」，掩盖表名写错的真实问题。
      if ((guardStmt.type === 'delete' || guardStmt.type === 'update') && guardStmt.table
          && typeof engine.hasTable === 'function' && !(await engine.hasTable(guardStmt.table))) {
        // audit15 A-03：可更新视图不是物理表，hasTable 为假；这里放行到执行层做视图→基表映射。
        const views = engine._views;
        const isView = views && views[String(guardStmt.table).toLowerCase()];
        if (!isView) throw createError('ER_NO_SUCH_TABLE', guardStmt.table);
      }
      const dangerous = findDangerousSQL(tokenize(stmtSql));
      if (dangerous) throw new Error(`SQL statement blocked by security policy: ${dangerous}`);
      // 破坏性语句（DROP / DROP INDEX / TRUNCATE / DELETE / UPDATE 无 WHERE）。
      // { allowWrites: true } 是仅放行写入/DDL 的细粒度逃生阀；注释、多语句与
      // dangerous 向量（INTO OUTFILE / LOAD_FILE / SLEEP 等）仍受守卫，全量关闭
      // 检查才用 { safety: false }。
      // audit17 U8-04：{ allowWrites: true } 只放行显式写入/索引类 DDL（如 DROP INDEX，见 #662），
      // 不能把无 WHERE 的全表 UPDATE/DELETE、TRUNCATE、DROP TABLE/DATABASE 的破坏性守卫
      // 一并绕过；全量放行必须显式 { safety: false }。
      // audit16 D-02：READ ONLY 事务内的写语句/DDL 必须优先报 1792（即使传了
      // allowWrites:true，RO 事务也不允许写）；与 SQLExecutor/引擎侧 RO 守卫口径一致。
      if (engine && engine._txReadOnly && ['insert', 'update', 'delete', 'createTable',
          'dropTable', 'truncate', 'alterTable', 'createIndex', 'dropIndex',
          'createDatabase', 'dropDatabase'].includes(guardStmt.type)) {
        throw createError('ER_TRANSACTION_READ_ONLY');
      }
      const destructive = findDestructiveSQL(guardStmt);
      if (destructive && !(opts.allowWrites === true && guardStmt.type === 'dropIndex')) {
        // audit17 U3-12：安全更新（无 WHERE 的 UPDATE/DELETE、TRUNCATE、DROP）拦截按
        // MySQL 口径归 1175 ER_UPDATE_WITHOUT_KEY_IN_USE，不再兜底 1105 ER_UNKNOWN_ERROR。
        const err = new Error(`SQL statement blocked by security policy: ${destructive}`);
        err.code = 1175;
        err.codeKey = 'ER_UPDATE_WITHOUT_KEY_IN_USE';
        err.sqlState = 'HY000';
        throw err;
      }
    }
  }
  const ctx = {};
  if (opts.session) ctx.session = opts.session;
  if (opts.params) ctx.params = opts.params;   // 原生 ? 占位符（applyParams 之外的另一种用法）
  if (opts.functions && typeof opts.functions === 'object') ctx.functions = opts.functions;
  if (opts.aggregates && typeof opts.aggregates === 'object') ctx.aggregates = opts.aggregates;
  if (opts.infoSchemaProvider) ctx.infoSchemaProvider = opts.infoSchemaProvider;
  // U4-02：information_schema 需按协议方言输出 PG 口径（schema=public、PG 类型名）
  if (opts.dialect) ctx.dialect = opts.dialect;
  const executor = new SQLExecutor(engine, Object.keys(ctx).length > 0 ? ctx : null);
  const results = [];
  for (const stmtSql of statements) {
    const stmt = parseSQL(stmtSql, opts.dialect);
    // audit13 A-03：LIMIT/OFFSET 上的占位符节点在执行前按绑定参数解析为非负整数；
    // 取不到绑定值时按 #186 口径拒绝（ER_PARSE_ERROR 1064），不再被静默当成无 LIMIT。
    normalizeLimitOffset(stmt, ctx.params);
    const t0 = process.hrtime.bigint();
    let r;
    try {
      r = await executor.execute(stmt);
    } catch (err) {
      // audit16 D-08：语句失败时在活动事务上置可观测失败标记（MySQL 口径：
      // 语句级回滚、事务仍可继续；标记随 COMMIT/ROLLBACK 清除）。
      if (typeof engine.markTxFailed === 'function') engine.markTxFailed(err);
      throw err;
    }
    const durationMs = Number(process.hrtime.bigint() - t0) / 1e6;
    r = buildResultEnvelope(stmt, r, Math.round(durationMs * 1000) / 1000);
    // audit17 U3-12：无 WHERE 的 UPDATE/DELETE 警告同步进结果 warnings 与会话，
    // 供线协议 OK 包 warnings 计数与 SHOW WARNINGS 回传客户端（不再只打服务端 stdout）。
    const stmtWarnings = [];
    if ((stmt.type === 'update' || stmt.type === 'delete') && stmt.where == null) {
      const kind = stmt.type.toUpperCase();
      const tbl = stmt.table || stmt.name || '';
      stmtWarnings.push({ Level: 'Warning', Code: 1175, Message: `${kind} without WHERE clause — this will modify ALL rows in '${tbl}'` });
    }
    if (r && typeof r === 'object') {
      // 合并语句自身产生的警告（INSERT IGNORE 的 1062 等）与本语句附加告警，
      // 不覆盖引擎已经写进 r.warnings 的条目。
      const engineWarnings = Array.isArray(r.warnings) ? r.warnings : [];
      r.warnings = engineWarnings.concat(stmtWarnings);
    }
    if (ctx.session && stmt.type !== 'showWarnings') {
      ctx.session.warnings = r && Array.isArray(r.warnings) && r.warnings.length ? r.warnings : stmtWarnings;
    }
    r = finalizeResultBigInts(r);
    if (r && r.columns && r.columnTypes === undefined) {
      r.columnTypes = await inferColumnTypes(engine, stmt, r);
    }
    results.push(r);
  }
  return results.length === 1 ? results[0] : results;
}

// AST 访问与改写能力（纯新增，不改变既有导出项）
const AST = require('./ast.js');

/**
 * 保存点需要引擎侧真的能做行级快照，否则「回滚成功」是假的。
 *
 * 内置的 Database 引擎有完整实现；wasm / native 引擎的事务在 Rust 侧，
 * 目前还没有保存点 —— 那种情况必须明确报错，不能静默假装成功。
 */
function requireSavepointEngine(engine, op) {
  if (engine && typeof engine.savepoint === 'function') return;
  const who = (engine && engine.constructor && engine.constructor.name) || 'this engine';
  throw new Error(
    `${op} is not supported by ${who}: it has no savepoint support. ` +
    `The built-in Database engine (require('jsql-neo').Database) supports it; ` +
    `the wasm/native engines do not yet. ` +
    `Use ROLLBACK to abort the whole transaction instead.`
  );
}

/**
 * audit11 A/07：DCL（CREATE USER / ALTER USER / DROP USER / GRANT / REVOKE /
 * SET PASSWORD）在本引擎没有实现入口。统一抛「功能未支持」错误（SQLSTATE 0A000），
 * 不再散落到 Unsupported CREATE / Expected SQL statement / SET syntax 三种错误桶。
 */
function dclUnsupportedError(verb) {
  const err = new Error(
    `DCL statement "${verb}" is not supported; manage accounts, grants and passwords in the server \`auth\` mapping instead (see doc/mysql.md, doc/postgresql.md).`
  );
  err.sqlState = '0A000';
  err.code = 'ER_NOT_SUPPORTED';
  return err;
}

function assertDclUnsupported(sql) {
  const head = String(sql == null ? '' : sql).trim();
  const m = /^(CREATE\s+USER|ALTER\s+USER|DROP\s+USER|GRANT|REVOKE|SET\s+PASSWORD)\b/i.exec(head);
  if (m) throw dclUnsupportedError(m[1].replace(/\s+/g, ' ').toUpperCase());
}

module.exports = {
  tokenize, parseSQL, executeSQL, SQLExecutor, Parser,
  splitStatements, applyParams, escapeValue, escapeId,
  AST,
  walk: AST.walk,
  compileCheckExpr,
  transform: AST.transform,
  visit: AST.StatementVisitor,
  assertDclUnsupported, dclUnsupportedError
};
