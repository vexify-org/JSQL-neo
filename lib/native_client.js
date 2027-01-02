const path = require('path');
const os = require('os');
const { executeSQL } = require('./sql');
const { JSQL_Error, ErrorCodes, createError } = require('./errors');
const bigintJson = require('./bigint_json');
const { validateDateType } = require('./date-types');
const { isKnownColumnType, columnTypeOf } = require('./column_types');
const {
  createHookRegistry, applyPlugin, buildPluginContext, registerHook,
  runHooks, getPluginApis
} = require('./plugin');
const { applyObjectApi } = require('./engine_object_api');
const {
  hasLogicalOperator, hasJsOnlyOperator, matchRow, stripLogical, stripUnsupported,
  hasUndefinedField, stripUndefinedFields, applyFindOrder,
} = require('./binding_filter');
const { normalizeVectorString } = require('./vector');

const NATIVE_PATH = path.join(__dirname, '..', 'native', 'jsql-neo-native.node');

// 真正的纯 JS 回退：当 .node 文件不存在或加载失败时，提供 stub native 对象
// 使得纯 JS 环境（无 Rust 编译环境）也能基本运行（功能受限）。
function _loadNativeOrStub() {
  try {
    return require(NATIVE_PATH);
  } catch (e) {
    console.warn(`[jsql-neo] native module unavailable (${e.code || e.message}), using stub.`);
    console.warn('[jsql-neo] stub mode: limited functionality, install Rust + cargo build for full support.');
    // 返回一个 stub 对象，所有函数都抛 NotSupported
    const stub = new Proxy({ __jsqlStub: true }, {
      get(target, prop) {
        if (prop === '__jsqlStub') return true;
        if (prop === 'then' || prop === 'catch') return undefined; // not a thenable
        return (...args) => {
          const err = new Error(`Native function '${String(prop)}' not available in stub mode`);
          err.code = 'NATIVE_UNAVAILABLE';
          throw err;
        };
      }
    });
    return stub;
  }
}

const native = _loadNativeOrStub();
const NATIVE_AVAILABLE = native && native.__jsqlStub !== true;

// updateById / removeById 走 opBuffer + 定时批量 flush。进程直接退出（没调 stop()）
// 时定时器来不及跑，写操作会丢。这里用一个进程级 exit 钩子，在退出前同步 flush
// 所有仍然存活的实例；flush 本身是同步原生调用，可以安全地在 exit 事件里执行。
const _liveInstances = new Set();
let _exitFlushInstalled = false;
function _trackInstance(inst) {
  _liveInstances.add(inst);
  if (_exitFlushInstalled) return;
  _exitFlushInstalled = true;
  process.once('exit', () => {
    for (const db of _liveInstances) {
      try {
        db._flushOpsNow();
        // disk/hybrid 模式还有一层「脏表落盘」，同样在退出前同步补一次。
        if (db._mode !== 'memory' && db._handle !== null) db._n('jsqlFlushDirty');
      } catch (e) { /* 进程已在退出，尽力而为 */ }
    }
  });
}

const INT64_TAG = 1;

/**
 * 把可能是字符串/数字的 limit / offset / id 规范成非负整数，供原生 usize/u64 使用。
 * 负值（或 NaN/Infinity）会在绑定层直接抛错，而不是让 Rust 侧 debug panic 或
 * release 静默空结果（#35）。返回 Math.trunc(n)（对非负浮点向下取整，与 usize 语义一致）。
 */
function toNonNeg(name, v, def) {
  if (v === undefined || v === null) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`jsql-neo: ${name} must be a finite number, got ${v}`);
  if (n < 0) throw new Error(`jsql-neo: ${name} must be non-negative, got ${v}`);
  return Math.trunc(n);
}
const FLOAT_TAG = 2;
const STR_TAG = 3;
const BOOL_TAG = 4;
const INT32_TAG = 5;

function safeParse(str, fallback) {
  if (typeof str !== 'string') return fallback;
  try { return JSON.parse(str); } catch (e) { return fallback; }
}

/**
 * 把列定义（对象形式或简写字符串）归一成约束标志，供插入约束预校验使用。
 */
function defFlags(def) {
  if (def && typeof def === 'object') {
    return {
      primaryKey: !!(def.primaryKey || def.primary_key),
      unique: !!def.unique,
      required: !!def.required,
      autoIncrement: !!def.autoIncrement,
    };
  }
  const s = typeof def === 'string' ? def.toLowerCase() : '';
  return {
    primaryKey: /\bprimary\s+key\b/.test(s),
    unique: /\bunique\b/.test(s),
    required: /\bnot\s+null\b|\brequired\b/.test(s),
    autoIncrement: /\bauto_?increment\b/.test(s),
  };
}

// 插入约束校验：按 schema 缓存一份「需要检查的字段」计划。
// 旧实现每行都 Object.entries(schema) + defFlags()，百万行批量插入时
// 光这一项就要多花上秒；计划里通常为空（自增主键表）。
const CONSTRAINT_PLANS = new WeakMap();
function getConstraintPlan(schema, autoPk) {
  let entry = CONSTRAINT_PLANS.get(schema);
  if (!entry) {
    entry = {
      all: Object.entries(schema).map(([field, def]) => Object.assign({ field }, defFlags(def))),
      auto: null,
      nonauto: null,
    };
    CONSTRAINT_PLANS.set(schema, entry);
  }
  const slot = autoPk ? 'auto' : 'nonauto';
  let plan = entry[slot];
  if (!plan) {
    plan = [];
    for (const f of entry.all) {
      // 自增主键由引擎分配：空值与重复检查都不归这里管
      if (f.primaryKey && autoPk) continue;
      if (!(f.required || f.unique || f.primaryKey)) continue;
      plan.push({
        field: f.field,
        required: f.required,
        autoIncrement: f.autoIncrement,
        pkNull: f.primaryKey && !autoPk,
        key: f.primaryKey || f.unique,
      });
    }
    entry[slot] = plan;
  }
  return plan;
}

/**
 * 把原生层返回的 `"ER_XXX: message"` 还原成纯 JS 引擎同样的异常：
 * JSQL_Error、message 一致、code 为 MySQL 错误码（1062）、并带上 codeKey/errno。
 * 没有错误码前缀的消息原样透传，普通错误行为不变。
 */
function nativeError(raw, fallback) {
  const text = String(raw || fallback || 'native error');
  const m = /^(ER_[A-Z0-9_]+):\s*([\s\S]*)$/.exec(text);
  if (!m) return new Error(text);
  const codeKey = m[1];
  const t = ErrorCodes[codeKey];
  const e = new JSQL_Error(t ? t.code : codeKey, m[2] || text, { codeKey });
  e.codeKey = codeKey;
  if (t) e.errno = t.code;
  return e;
}

function throwNative(raw, fallback) { throw nativeError(raw, fallback); }

/**
 * S12-13：核心返回的表存在性违例（重复建表 / 删缺表）映射成带 SQL 错误码的
 * createError（1050 / 1146），与纯 JS Database 抛出口径一致；无法识别的消息
 * 原样透传为普通 Error。
 */
function tableViolationError(raw, name) {
  const msg = String(raw || '');
  if (/already exists|exists/i.test(msg)) return createError('ER_TABLE_EXISTS_ERROR', name);
  if (/not found|doesn't exist|no such|unknown table/i.test(msg)) return createError('ER_NO_SUCH_TABLE', name);
  return new Error(msg);
}

/**
 * 深度相等比较两个行对象（用于无主键表行匹配）。
 * 剥离内部字段（_rid, _deleted）后逐字段比较。
 */
function _nativeRowDeepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const strip = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === '_rid' || k === '_deleted') continue;
      out[k] = v;
    }
    return out;
  };
  const sa = strip(a), sb = strip(b);
  const ka = Object.keys(sa), kb = Object.keys(sb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(sb, k)) return false;
    const va = sa[k], vb = sb[k];
    if (va === vb) continue;
    if (va === null || va === undefined || vb === null || vb === undefined) return false;
    if (typeof va === 'number' && typeof vb === 'number' && va === vb) continue;
    if (String(va) !== String(vb)) return false;
  }
  return true;
}

/**
 * 序列化对象/数组字段（JSON 列）并给出可读错误。直接 JSON.stringify 遇到循环引用会抛
 * "Converting circular structure to JSON"，指向不到具体列，这里补上表/列信息。
 * 与 lib/wasm_client.js 的 safeStringify 保持一致。
 */
function safeStringify(value, table, column) {
  try {
    return JSON.stringify(value);
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    throw new Error(`Cannot serialize column '${column}' of table '${table}': ${msg}`);
  }
}

/** 插入行必须是普通对象；null/undefined/数组/基本类型在这里就被拦下（与 lib/wasm_client.js 一致） */
function assertRowObject(row, index, isBatch) {
  const ok = row !== null && row !== undefined && typeof row === 'object' &&
    !Array.isArray(row) && !(row instanceof Date);
  if (ok) return;
  const got = row === null ? 'null'
    : Array.isArray(row) ? 'array'
      : row instanceof Date ? 'Date'
        : typeof row;
  const where = isBatch ? ` at index ${index}` : '';
  throw new TypeError(`insert(): expected a row object${where}, got ${got}`);
}

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const SAFE_INT_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_INT_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const DECIMAL_INT_RE = /^[+-]?\d+$/;

function isIntegerType(t) {
  return t === 'integer' || t === 'int' || t === 'bigint';
}

/** 与 lib/table.js 的 normalizeInteger 一致（Issue #38）。 */
function normalizeInteger(v, type) {
  let b;
  if (typeof v === 'bigint') b = v;
  else {
    try { b = BigInt(String(v).trim()); } catch (_) { throw createError('ER_TRUNCATED_WRONG_VALUE', type, v); }
  }
  if (b < INT64_MIN || b > INT64_MAX) throw createError('ER_TRUNCATED_WRONG_VALUE', type, b.toString());
  return (b >= SAFE_INT_MIN && b <= SAFE_INT_MAX) ? Number(b) : b;
}

/** Rust 绑定层把 >2^53 的整数以十进制字符串返回，这里还原为 BigInt。 */
function restoreInteger(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string' && DECIMAL_INT_RE.test(v)) {
    const b = BigInt(v);
    return (b >= SAFE_INT_MIN && b <= SAFE_INT_MAX) ? Number(b) : b;
  }
  if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) return BigInt(v);
  return v;
}

function normalizeIntegerInput(v, type) {
  if (typeof v === 'bigint') return normalizeInteger(v, type);
  // 与纯 JS 引擎 table.js 口径对齐：布尔写整型列归一为 1/0（bigint 列仍严格拒绝，#38）。
  if (typeof v === 'boolean') {
    if (type === 'bigint') throw createError('ER_TRUNCATED_WRONG_VALUE', type, v);
    return v ? 1 : 0;
  }
  if (typeof v === 'number') {
    // 带小数部分的值按 MySQL 口径四舍五入取整（1.9 → 2、1.4 → 1；负数半远离零）。
    let iv = v;
    if (!Number.isInteger(iv)) iv = iv < 0 ? -Math.round(-iv) : Math.round(iv);
    if (!Number.isSafeInteger(iv)) throw createError('ER_TRUNCATED_WRONG_VALUE', type, v);
    return iv;
  }
  if (typeof v === 'string' && DECIMAL_INT_RE.test(v.trim())) return normalizeInteger(v.trim(), type);
  throw createError('ER_TRUNCATED_WRONG_VALUE', type, v);
}

// 批量插入时每行每个字段都重新解析 schema 类型（含 toLowerCase）成本很高，
// 这里按 schema 对象缓存一份「字段 → 归一化种类」计划，只在 schema 变更时失效。
const NORM_PLANS = new WeakMap();
const NORM_NONE = 0, NORM_JSON = 1, NORM_INT = 2;

function getNormPlan(schema) {
  let plan = NORM_PLANS.get(schema);
  if (plan) return plan;
  plan = Object.create(null);
  for (const k of Object.keys(schema)) {
    const def = schema[k];
    let t = null;
    if (typeof def === 'string') t = def.toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
    plan[k] = ['json', 'array', 'object'].includes(t) ? NORM_JSON
      : isIntegerType(t) ? NORM_INT : NORM_NONE;
  }
  NORM_PLANS.set(schema, plan);
  return plan;
}

/** 按 schema 做插入/更新前的值归一（JSON 列序列化、整数列精确化）。
 *  无需改动时直接返回原对象，避免为每行分配一个副本（批量插入的主要开销之一）。 */
// 未声明的内部字段白名单（与纯 JS 引擎 _pruneUpdatesToSchema / wasm 绑定层对齐）。
const INTERNAL_ROW_KEYS = new Set(['_id', '_softDelete', '_deleted', '_deletedAt']);

function normalizeRowForRust(table, schema, row) {
  const plan = getNormPlan(schema);
  const keys = Object.keys(row);
  let out = null;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = row[k];
    // audit14 B-05：undefined（省略/显式 undefined）列不送核心，按 NULL 处理。
    if (v === undefined) continue;
    const def = schema[k];
    // A23-S12-08：未在 schema 声明的字段不送核心，与纯 JS 白名单裁剪口径一致。
    if (def === undefined && !INTERNAL_ROW_KEYS.has(k)) continue;
    let nv = v;
    const kind = plan[k] || NORM_NONE;
    const t = typeof def === 'string' ? def.toLowerCase() : String((def && def.type) || '').toLowerCase();
    const isVector = t === 'vector' || (def && def.vectorDim != null);
    if (isVector) {
      // 与核心 table.js 口径一致：接受 JSON 数组串 / 数组 / Float32/64Array，归一为规范串；
      // 非法元素或维度不符抛 1292，不能把数组原样下送被当对象拒绝。
      if (v === null || v === undefined) { nv = v; }
      else {
        try { nv = normalizeVectorString(v, { dim: def.vectorDim }); }
        catch (ve) { throw createError('ER_TRUNCATED_WRONG_VALUE', 'vector', v); }
      }
      if (nv !== v) {
        if (out === null) { out = {}; for (let j = 0; j < i; j++) out[keys[j]] = row[keys[j]]; }
        out[k] = nv;
      } else if (out !== null) { out[k] = v; }
      continue;
    }
    // A23-S12-01：日期 / 时间戳列按列类型归一到与纯 JS 一致的形态
    // （date=YYYY-MM-DD、datetime=YYYY-MM-DD HH:MM:SS、timestamp=epoch 秒数）。
    if (v !== null && v !== undefined && ['date', 'datetime', 'timestamp', 'time'].includes(t)) {
      nv = validateDateType(v, t, k);
    } else if (kind === NORM_JSON) {
      if (v !== null && v !== undefined && typeof v === 'string' && ['json', 'jsonb'].includes(t)) {
        // 与纯 JS 引擎 table.js 口径对齐：JSON 列字符串必须是合法 JSON，否则抛 1292。
        try { JSON.parse(v); } catch (_) { throw createError('ER_TRUNCATED_WRONG_VALUE', t, v); }
      } else if (v !== null && v !== undefined && typeof v !== 'string') {
        nv = safeStringify(v, table, k);
      }
    } else if (kind === NORM_INT) {
      // 已是安全整数时 normalizeIntegerInput 原样返回，内联掉函数调用；
      // 非安全整数/字符串/bigint 仍走原校验并给出同样的错误码。
      if (v !== null && v !== undefined && !(typeof v === 'number' && Number.isSafeInteger(v))) {
        nv = normalizeIntegerInput(v, t);
      }
    } else if (v !== null && v !== undefined && ['float', 'double', 'number', 'numeric', 'decimal', 'real'].includes(t)) {
      // S12-04：float/decimal/number 列的字符串数值与纯 JS 引擎一致归一成 number；
      // 无法解析的非空字符串保留原样（与 table.js 的 _coerceField 口径一致）。
      if (typeof v === 'number') nv = v;
      else if (typeof v === 'string') {
        const n = Number(v);
        nv = v.trim() !== '' && Number.isFinite(n) ? n : v;
      }
    } else if ((t === 'boolean' || t === 'bool') && v !== null && v !== undefined) {
      // S12-04：与纯 JS 引擎 table.js 的布尔列归一一致（0/1、'true'/'false'/'1'/'0' → boolean）。
      if (typeof v === 'boolean') nv = v;
      else if (v === 0 || v === 1) nv = !!v;
      else if (typeof v === 'string' && ['true', 'false', '1', '0'].includes(v.toLowerCase())) {
        nv = v.toLowerCase() === 'true' || v === '1';
      } else {
        throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
      }
    } else if (['string', 'text', 'varchar', 'char'].includes(t) && v !== null && v !== undefined) {
      // S12-04：字符串列标量归一与纯 JS 引擎一致（number/boolean/Date → string）。
      if (typeof v === 'string') nv = v;
      else if (typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) nv = String(v);
      else if (Buffer.isBuffer(v)) nv = v.toString('utf8');
      else throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
    } else if (v !== null && v !== undefined && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Date)) {
      // 结构化对象/数组写进标量列（含 string/text/varchar）不落库为 null，
      // 与纯 JS 引擎 table.js:2777 一致地抛 1292。
      throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
    }
    if (out === null) out = {};
    out[k] = nv;
  }
  return out === null ? {} : out;
}

const NATIVE_TYPE_MAP = {
  text: 'string',
  varchar: 'string',
  double: 'float',
  number: 'float',
  numeric: 'float',
  decimal: 'float',
  date: 'string',
  timestamp: 'string',
  datetime: 'string',
  time: 'string',
  json: 'string',
  array: 'string',
  object: 'string',
  bool: 'boolean',
  bigint: 'bigint',
  int: 'integer',
  vector: 'string',
};

function parseShorthandSchema(str) {
  const def = { type: String(str) };
  const strip = (re) => {
    def.type = def.type.replace(re, '').trim();
  };
  // 识别 vector(n) 简写：抽出维度，类型归一为 vector。
  const vm = /vector\s*\(\s*(\d+)\s*\)/i.exec(def.type);
  if (vm) {
    def.vectorDim = parseInt(vm[1], 10);
    strip(/vector\s*\(\s*\d+\s*\)/i);
  } else if (/^vector\b/i.test(def.type)) {
    strip(/^vector\b/i);
  }
  if (/\bprimary\s+key\b/i.test(def.type)) { def.primaryKey = true; strip(/\bprimary\s+key\b/gi); }
  let explicitNoAuto = false;
  if (/\b(auto_?increment\s*=\s*false|not\s+auto_?increment)\b/i.test(def.type)) {
    explicitNoAuto = true;
    strip(/\b(auto_?increment\s*=\s*false|not\s+auto_?increment)\b/gi);
  }
  if (/\bauto_?increment\b/i.test(def.type)) { def.autoIncrement = true; strip(/\bauto_?increment\b/gi); }
  // MySQL 的整型 PRIMARY KEY 等价于 ROWID：内部行 id 与主键值一致。
  // 默认推断为自增，让 findById 走 O(1) 的 jsqlFindById，而非全表扫描（#123）。
  if (def.primaryKey && !explicitNoAuto && def.autoIncrement === undefined
      && /^(big)?int(eger)?$/i.test(def.type.trim())) {
    def.autoIncrement = true;
  }
  if (/\bnot\s+null\b/i.test(def.type)) { def.required = true; strip(/\bnot\s+null\b/gi); }
  if (/\bunique\b/i.test(def.type)) { def.unique = true; strip(/\bunique\b/gi); }
  if (/\bdefault\s+(\S+)/i.test(def.type)) {
    const m = def.type.match(/\bdefault\s+(\S+)/i);
    def.default = m[1].replace(/^['"]|['"]$/g, '');
    strip(/\bdefault\s+\S+/gi);
  }
  if (def.vectorDim != null) def.type = 'vector';
  else if (!def.type) def.type = 'string';
  return def;
}

function parseSchemaString(str) {
  const out = {};
  for (const seg of str.split(',')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts.shift();
    const def = parseShorthandSchema(parts.join(' ').toLowerCase().trim());
    if (def.type.length === 0) def.type = 'string';
    out[name] = def;
  }
  return out;
}

/**
 * 把用户传入的 schema（字符串简写 / 对象）统一归一成「列定义对象」。
 * executeSQL 依赖 schema[col].primaryKey 定位主键行；此前 createTable 对
 * 对象形式 schema 原样存放，列定义可能仍是 'integer primary key' 字符串，
 * 导致 pkCols 为空、SQL UPDATE/DELETE 拿整行对象当 id 传给 updateById /
 * removeById，写入被静默丢弃（affectedRows 却返回 1）。
 */
function normalizeClientSchema(schema) {
  if (typeof schema === 'string') schema = parseSchemaString(schema);
  const out = {};
  for (const [field, def] of Object.entries(schema || {})) {
    if (typeof def === 'string') {
      const parsed = parseShorthandSchema(def.toLowerCase().trim());
      if (!parsed.type) parsed.type = 'string';
      out[field] = { ...parsed };
    } else if (def && typeof def === 'object') {
      const o = { ...def };
      o.type = String(o.type || 'string').toLowerCase();
      if (o.primary_key !== undefined && o.primaryKey === undefined) { o.primaryKey = o.primary_key; delete o.primary_key; }
      if (o.auto_increment !== undefined && o.autoIncrement === undefined) { o.autoIncrement = o.auto_increment; delete o.auto_increment; }
      out[field] = o;
    } else {
      out[field] = { type: 'string' };
    }
  }
  return out;
}

function mapNativeSchema(schema) {
  if (typeof schema === 'string') schema = parseSchemaString(schema);
  const mapped = {};
  for (const [field, def] of Object.entries(schema || {})) {
    if (typeof def === 'string') {
      const parsed = parseShorthandSchema(def.toLowerCase().trim());
      if (parsed.type.length === 0) parsed.type = 'string';
      // audit14 B-05：普通列默认可空，缺失列落 NULL，不回填 0 / false / ""。
      parsed.nullable = !parsed.required;
      mapped[field] = { ...parsed, type: NATIVE_TYPE_MAP[parsed.type] || parsed.type };
    } else if (def && typeof def === 'object') {
      const t = (def.type || 'string').toLowerCase();
      const out = { ...def, type: NATIVE_TYPE_MAP[t] || t };
      if (out.primary_key !== undefined && out.primaryKey === undefined) { out.primaryKey = out.primary_key; delete out.primary_key; }
      if (out.auto_increment !== undefined && out.autoIncrement === undefined) { out.autoIncrement = out.auto_increment; delete out.auto_increment; }
      out.nullable = !(out.required || out.primaryKey);
      mapped[field] = out;
    } else {
      mapped[field] = { type: 'string', nullable: true };
    }
  }
  return mapped;
}

function restoreRow(row, schema) {
  if (typeof row !== 'object' || row === null) return row;
  let src = row;
  if (row.fields && typeof row.fields === 'object' && row.fields !== null) {
    src = { ...row.fields };
    if (row.id !== undefined) {
      const pkCols = [];
      if (schema) {
        for (const [k, def] of Object.entries(schema)) {
          if (def && typeof def === 'object' && def.autoIncrement) continue;
          const isPk = typeof def === 'string'
            ? /\bprimary\s+key\b/i.test(def)
            : !!(def && (def.primaryKey || def.primary_key));
          if (isPk) pkCols.push(k);
        }
      } else if (src.id === undefined) {
        pkCols.push('id');
      }
      for (const c of pkCols) {
        const v = src[c];
        // 仅当主键确为缺失（undefined/null）时回补内部行 id；合法 falsy 主键
        // （0 / '' / false）必须原样保留，不能被内部序号覆写。
        if (v === undefined || v === null) src[c] = row.id;
      }
    }
    // 仅当 schema 显式声明了时间戳列才回拷；未声明时不向对象 API 行结果注入
    // created_at / updated_at（与纯 JS 引擎行形状保持一致）。
    if (row.created_at !== undefined && schema && schema.created_at !== undefined) src.created_at = row.created_at;
    if (row.updated_at !== undefined && schema && schema.updated_at !== undefined) src.updated_at = row.updated_at;
  }
  if (!schema) return src;
  const out = {};
  for (const [field, value] of Object.entries(src)) {
    if ((field === 'created_at' || field === 'updated_at') && schema[field] === undefined) continue;
    const colDef = schema[field];
    let t = null;
    if (typeof colDef === 'string') t = colDef.toLowerCase();
    else if (colDef && typeof colDef === 'object' && colDef.type) t = String(colDef.type).toLowerCase();
    if (['json', 'array', 'object'].includes(t) && typeof value === 'string') {
      try { out[field] = bigintJson.parse(value); } catch (e) { out[field] = value; }
    } else if (isIntegerType(t)) {
      out[field] = restoreInteger(value);
    } else if ((t === 'float' || t === 'double' || t === 'number' || t === 'numeric' || t === 'decimal' || t === 'real') && typeof value === 'string' && !Number.isNaN(Number(value))) {
      out[field] = Number(value);
    } else {
      out[field] = value;
    }
  }
  return out;
}

function _encodedFieldSize(v) {
  if (v === null || v === undefined) return 1;
  if (typeof v === 'bigint') return 1 + 8;
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return (v >= -2147483648 && v <= 2147483647) ? 1 + 4 : 1 + 8;
    return 1 + 8;
  }
  if (typeof v === 'boolean') return 1 + 1;
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return 1 + 4 + Buffer.byteLength(s, 'utf8');
}

// 浮点编码复用同一块 8 字节视图，避免每个值都分配/调用 Buffer 原生方法。
const F64 = new Float64Array(1);
const F64_BYTES = new Uint8Array(F64.buffer);
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function writeU32(buf, off, n) {
  buf[off] = n & 0xff;
  buf[off + 1] = (n >>> 8) & 0xff;
  buf[off + 2] = (n >>> 16) & 0xff;
  buf[off + 3] = (n >>> 24) & 0xff;
}

function encodeField(buf, off, v) {
  if (v === null || v === undefined) {
    buf[off] = 0; return off + 1;
  }
  const t = typeof v;
  if (t === 'number') {
    if (Number.isInteger(v)) {
      if (v >= -2147483648 && v <= 2147483647) {
        buf[off] = INT32_TAG;
        buf[off + 1] = v & 0xff;
        buf[off + 2] = (v >>> 8) & 0xff;
        buf[off + 3] = (v >>> 16) & 0xff;
        buf[off + 4] = (v >>> 24) & 0xff;
        return off + 5;
      }
      // 64 位整数拆成高低 32 位写入（Number 在此已是安全整数）
      buf[off] = INT64_TAG;
      const lo = v >>> 0;
      const hi = Math.floor(v / 4294967296) & 0xffffffff;
      buf[off + 1] = lo & 0xff; buf[off + 2] = (lo >>> 8) & 0xff;
      buf[off + 3] = (lo >>> 16) & 0xff; buf[off + 4] = (lo >>> 24) & 0xff;
      buf[off + 5] = hi & 0xff; buf[off + 6] = (hi >>> 8) & 0xff;
      buf[off + 7] = (hi >>> 16) & 0xff; buf[off + 8] = (hi >>> 24) & 0xff;
      return off + 9;
    }
    buf[off] = FLOAT_TAG;
    if (IS_LE) {
      F64[0] = v;
      buf[off + 1] = F64_BYTES[0]; buf[off + 2] = F64_BYTES[1];
      buf[off + 3] = F64_BYTES[2]; buf[off + 4] = F64_BYTES[3];
      buf[off + 5] = F64_BYTES[4]; buf[off + 6] = F64_BYTES[5];
      buf[off + 7] = F64_BYTES[6]; buf[off + 8] = F64_BYTES[7];
    } else {
      buf.writeDoubleLE(v, off + 1);
    }
    return off + 9;
  }
  if (t === 'string') {
    // 直接写入再回填长度：只做一次 UTF-8 编码，省掉 byteLength 的重复扫描。
    buf[off] = STR_TAG;
    const sl = buf.write(v, off + 5, 'utf8');
    writeU32(buf, off + 1, sl);
    return off + 5 + sl;
  }
  if (t === 'bigint') {
    buf[off] = INT64_TAG; buf.writeBigInt64LE(v, off + 1); return off + 9;
  }
  if (t === 'boolean') {
    buf[off] = BOOL_TAG; buf[off + 1] = v ? 1 : 0; return off + 2;
  }
  const s = JSON.stringify(v);
  buf[off] = STR_TAG;
  const sl = buf.write(s, off + 5, 'utf8');
  writeU32(buf, off + 1, sl);
  return off + 5 + sl;
}

/**
 * 二进制批量编码（单遍）：schema 归一化 + 形状校验 + 写入缓冲区一次完成。
 * 按首行估算容量，后续不足时倍增；遇到不支持的形状返回 null，
 * 调用方回退到 JSON 路径。空数组沿用旧的空 buffer 语义。
 */
function encodeBatch(table, schema, rows) {
  if (rows.length === 0) return new Uint8Array(0);
  const first = rows[0];
  if (!first || typeof first !== 'object') return null;
  const fieldNames = Object.keys(first);
  const nFields = fieldNames.length;
  if (nFields === 0) return null;
  const plan = schema ? getNormPlan(schema) : null;

  let header = 1 + 4;
  for (const s of fieldNames) header += 1 + Buffer.byteLength(s, 'utf8');
  // 用首行/中间行/末行的最大行宽估算容量（字符串长度常随数据递增），
  // 避免大 batch 写到一半才发现容量不足而复制整个缓冲区。
  let rowMax = 0;
  for (const si of [0, rows.length >> 1, rows.length - 1]) {
    const r = rows[si];
    if (!r || typeof r !== 'object') continue;
    let s = 0;
    for (let fi = 0; fi < nFields; fi++) s += _encodedFieldSize(r[fieldNames[fi]]);
    if (s > rowMax) rowMax = s;
  }
  let buf = Buffer.allocUnsafe(Math.max(64, header + rowMax * rows.length));
  let off = 0;

  buf[off++] = nFields;
  for (let fi = 0; fi < nFields; fi++) {
    const s = fieldNames[fi];
    // 字段名长度 <= 255（编码格式规定单字节）
    const nlen = Buffer.byteLength(s, 'utf8');
    buf[off++] = nlen;
    off += buf.write(s, off, nlen, 'utf8');
  }
  writeU32(buf, off, rows.length);
  off += 4;

  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    if (!row || typeof row !== 'object') return null;
    // 无需分配 Object.keys：for-in 只用于比较字段数（多出来的键会导致列错位）
    let count = 0;
    for (const _k in row) count++;
    if (count !== nFields) return null;
    for (let fi = 0; fi < nFields; fi++) {
      const k = fieldNames[fi];
      let v = row[k];
      if (v === undefined) return null;
      const kind = plan ? (plan[k] || NORM_NONE) : NORM_NONE;
      if (kind === NORM_JSON) {
        if (v !== null && typeof v !== 'string') v = safeStringify(v, table, k);
      } else if (kind === NORM_INT) {
        if (v !== null && !(typeof v === 'number' && Number.isSafeInteger(v))) {
          const def = schema[k];
          const t = typeof def === 'string' ? def.toLowerCase() : String((def && def.type) || '').toLowerCase();
          v = normalizeIntegerInput(v, t);
        }
      } else if (v instanceof Date) {
        v = v.toISOString();
      }
      // JSON.stringify 会把 NaN/Infinity 变成 null，二进制会原样写入浮点值。
      if (typeof v === 'number' && !Number.isFinite(v)) return null;
      // 非 JSON 列的对象/数组走 JSON 路径，保持 Rust 侧原有语义。
      if (v !== null && typeof v === 'object') return null;
      // 字符串按最大 UTF-8 字节数（3 字节/码元）预留，省掉一次 byteLength 扫描
      const need = typeof v === 'string' ? 5 + v.length * 3 : 9;
      if (off + need > buf.length) {
        let cap = buf.length * 2;
        while (cap < off + need) cap *= 2;
        const grown = Buffer.allocUnsafe(cap);
        buf.copy(grown, 0, 0, off);
        buf = grown;
      }
      off = encodeField(buf, off, v);
    }
  }

  return buf.subarray(0, off);
}

/** TypedArray → memex 列类型。 */
function viewKind(v) {
  if (v instanceof Int8Array) return 'i8';
  if (v instanceof Uint8Array || v instanceof Uint8ClampedArray) return 'u8';
  if (v instanceof Int16Array) return 'i16';
  if (v instanceof Uint16Array) return 'u16';
  if (v instanceof Int32Array) return 'i32';
  if (v instanceof Uint32Array) return 'u32';
  if (v instanceof Float32Array) return 'f32';
  if (v instanceof Float64Array) return 'f64';
  if (v instanceof BigInt64Array) return 'i64';
  return null;
}

/**
 * 把列式数据展开成行对象数组 —— 仅用于缺少原生 jsqlInsertColumns 的旧二进制，
 * 或 _disk 持久化后端。正常路径不调用（零拷贝直达 Rust）。
 */
function columnsToRows(names, columns, rows) {
  const out = new Array(rows);
  const numeric = {};
  const strings = {};
  for (const name of names) {
    const col = columns[name];
    if (ArrayBuffer.isView(col) && !(col instanceof DataView)) numeric[name] = col;
    else strings[name] = col;
  }
  for (let i = 0; i < rows; i++) {
    const row = {};
    for (const name of names) {
      if (numeric[name]) {
        // R18-B4：BigInt64Array 的 64 位整数必须以 bigint 保留；转 Number 会丢失
        // > 2^53 精度（9007199254740993n → ...992），引擎回 1292 截断错误。
        row[name] = numeric[name][i];
      } else {
        const s = strings[name];
        const a = s.offsets[i];
        const b = s.offsets[i + 1];
        row[name] = s.data.subarray(a, b).toString('utf8');
      }
    }
    out[i] = row;
  }
  return out;
}


class JSQL {
  constructor(opts = {}) {
    // R18-B1：README 注释支持 new NativeJSQL('/path')；字符串等价于 { path }。
    if (typeof opts === 'string') opts = opts === ':memory:' ? {} : { path: opts };
    this._flushThreshold = opts.flushThreshold || 5000;
    this._buffer = {};
    this._bufferSize = 0;
    // 并发 insert 的等待者：table -> [{ resolve, reject }]，按行序回填各自主键。
    this._waiters = Object.create(null);
    this._drainQueued = Object.create(null);
    this._opBuffer = { remove: {}, update: {} };
    this._opTimer = null;
    this._opFlushInterval = opts.opFlushInterval || 50;
    this._tableNames = new Set();
    this._schemas = {};
    this._txId = undefined;
    // S12-15：记录每行插入时实际提供过的列键（table -> Map<seq, Set<keys>>）。
    this._rowFields = new Map();
    this._autoPlugins = opts.modules !== false;

    // 持久化模式: 'memory' | 'hybrid' | 'disk'
    this._path = opts.path && opts.path !== ':memory:' ? opts.path : null;
    this._mode = opts.mode || (this._path ? 'hybrid' : 'memory');
    this._memReserveMB = opts.memReserveMB !== undefined ? opts.memReserveMB : 512;
    this._flushInterval = opts.flushInterval !== undefined
      ? opts.flushInterval
      : (this._mode === 'disk' ? 50 : 200);
    this._evictInterval = opts.evictInterval !== undefined ? opts.evictInterval : 1000;
    this._diskFlushTimer = null;
    this._evictTimer = null;

    this._plugins = [];
    this._hooks = createHookRegistry();
    // native 引擎：钩子内再次调用引擎方法会触发 N-API 重入崩溃，需显式防护
    this._forbidReentry = true;
    this._eventListeners = [];

    // 每个 Database 实例分配独立的 native 引擎句柄。
    // 旧版 native 层是进程级单例，导致 new Database(dirA) 后再 new Database(dirB)
    // 会把 dirA 的表全部清空（见 HybridEngine::open 的 clear()）。
    // 6.3.4 起 native 层改为句柄注册表，同进程可并存多个独立数据库。
    // 若加载到的是旧版预编译二进制（无 jsqlInstanceNew），则回退到单实例行为。
    this._handle = null;
    this._multiInstance = NATIVE_AVAILABLE && typeof native.jsqlInstanceNew === 'function';
    if (this._multiInstance) {
      this._handle = native.jsqlInstanceNew();
    }
    if (this._autoPlugins) {
      const { ModuleManager } = require('./mod');
      new ModuleManager().applyTo(this);
    }
    _trackInstance(this);
  }

  /**
   * 调用 native 引擎，自动带上本实例的句柄。
   *
   * 句柄版函数名 = 原名 + 'H'（jsqlFind -> jsqlFindH）。
   * 加载到旧版二进制（无句柄 API）时自动回退到无句柄调用，
   * 保证新版本 JS 能配旧二进制、不会因缺少导出而崩。
   */
  _n(name, ...args) {
    if (this._multiInstance && this._handle !== null) {
      const fn = native[name + 'H'];
      if (typeof fn === 'function') return fn(this._handle, ...args);
    }
    return native[name](...args);
  }

  use(plugin, opts) {
    return applyPlugin(this, plugin, opts);
  }

  _buildCtx(plugin) {
    return buildPluginContext(this, plugin);
  }

  on(event, fn) {
    return registerHook(this, event, fn);
  }

  onEvent(fn) {
    this._eventListeners.push(fn);
    return this;
  }

  /** 广播事件（插件上下文 / 外部均可调用） */
  emit(eventName, data) {
    this._emit(eventName, data);
    return this;
  }

  /** 主动触发一个钩子（含插件自定义钩子） */
  runHook(hookName, ...args) {
    return this._runHooks(hookName, args);
  }

  /** 取插件对外暴露的 API（由 plugin.api 声明） */
  plugin(name) {
    return getPluginApis(this).get(name) || null;
  }

  _emit(eventName, data) {
    for (const fn of this._eventListeners) {
      try { fn(eventName, data); } catch (e) { /* ignore */ }
    }
  }

  _runHooks(hookName, args) {
    return runHooks(this, hookName, args);
  }

  async start() {
    if (this._mode !== 'memory') {
      if (!this._path) throw new Error('hybrid/disk mode requires a directory path');
      let r;
      try {
        r = safeParse(this._n('jsqlOpen', this._path, this._mode));
      } catch (e) {
        throw new Error('failed to open native storage: ' + e.message);
      }
      if (r && r.ok === false) throw new Error(r.error || 'open storage failed');
      if (r && Array.isArray(r.tables)) {
        this._tableNames = new Set(r.tables);
        if (r.schemas) this._schemas = r.schemas;
      }
    } else {
      try {
        JSON.parse(this._n('jsqlOpen', '', 'memory'));
      } catch (e) {
        throw new Error('failed to open native memory storage: ' + e.message);
      }
    }
    if (this._mode !== 'memory') {
      if (this._flushInterval > 0) {
        this._diskFlushTimer = setInterval(() => {
          try { this._n('jsqlFlushDirty'); } catch (e) { /* ignore */ }
        }, this._flushInterval);
        if (this._diskFlushTimer.unref) this._diskFlushTimer.unref();
      }
      this._evictTimer = setInterval(() => {
        try { this._checkMemory(); } catch (e) { /* ignore */ }
      }, this._evictInterval);
      if (this._evictTimer.unref) this._evictTimer.unref();
    }
    await this._runHooks('onStart', []);
    this._emit('start', {});
  }

  _checkMemory() {
    const total = os.totalmem();
    if (!total) return;
    const budget = total - this._memReserveMB * 1024 * 1024;
    if (budget <= 0) return;
    if (process.memoryUsage().rss <= budget) return;
    for (let i = 0; i < 16; i++) {
      let r;
      try { r = JSON.parse(this._n('jsqlEvict')); } catch (e) { return; }
      if (r.ok === false || !r.evicted || r.remaining === 0) return;
      if (process.memoryUsage().rss <= budget) return;
    }
  }

  /** A23-S12-05：全部主键列（复合主键返回多列，按 schema 顺序）。 */
  _pkCols(table) {
    const schema = this._schemas[table];
    if (!schema) return [];
    const cols = [];
    for (const [k, def] of Object.entries(schema)) {
      const isPk = (typeof def === 'string' && /\bprimary\s+key\b/i.test(def))
        || !!(def && typeof def === 'object' && (def.primaryKey || def.primary_key));
      if (isPk) cols.push(k);
    }
    return cols;
  }

  _pkOf(table) {
    // 向后兼容：单列主键返回该列名；复合主键仍取首列，元组判重走 _pkCols。
    return this._pkCols(table)[0] || null;
  }

  _pkAutoIncrement(table) {
    const schema = this._schemas[table];
    const pkCols = this._pkCols(table);
    // 复合主键不存在自增序列（与纯 JS 引擎口径一致）。
    if (!schema || pkCols.length !== 1) return false;
    const pk = pkCols[0];
    const def = schema[pk];
    if (typeof def === 'string') return /\bauto_?increment\b/i.test(def);
    return !!(def && def.autoIncrement);
  }

  /**
   * 插入前在绑定层预校验主键 / 唯一列 / 必填列约束，与纯 JS 引擎
   * （lib/table.js）口径一致：违反即拒绝，绝不静默落库。原生核心对象 API
   * 插入路径不做这三类校验，缺口在绑定层补齐。
   */
  _validateInsertConstraints(table, rows) {
    const schema = this._schemas[table];
    if (!schema) return;
    const pkCols = this._pkCols(table);
    const composite = pkCols.length >= 2;
    // A23-S12-05：复合主键按 (a,b) 元组判重，不得只取首列把第二列不同的行误判为重复。
    const batchTuple = composite ? new Set() : null;
    for (let ri = 0; ri < rows.length; ri++) {
      const row = rows[ri];
      if (composite) {
        const tuple = pkCols.map(c => row[c]);
        const nullIdx = tuple.findIndex(v => v === undefined || v === null);
        if (nullIdx >= 0) throw createError('ER_BAD_NULL_ERROR', pkCols[nullIdx]);
        const tkey = tuple.map(v => String(v)).join('\u001f');
        if (batchTuple.has(tkey)) throw createError('ER_DUP_ENTRY', tkey, pkCols.join(','));
        const probeFilter = {};
        pkCols.forEach((c, i) => { probeFilter[c] = tuple[i]; });
        const probe = safeParse(this._n('jsqlFind', table, bigintJson.stringify(probeFilter), 1, 0));
        if (Array.isArray(probe) && probe.length > 0) {
          throw createError('ER_DUP_ENTRY', tkey, pkCols.join(','));
        }
        batchTuple.add(tkey);
      }
    }
    const plan = getConstraintPlan(schema, this._pkAutoIncrement(table));
    if (plan.length === 0) return;
    let batchSeen = null;
    for (let ri = 0; ri < rows.length; ri++) {
      const row = rows[ri];
      for (let pi = 0; pi < plan.length; pi++) {
        const c = plan[pi];
        // 复合主键成员不在单列维度参与唯一判重（元组已在上一步校验）。
        if (c.pkNull && composite) continue;
        const v = row[c.field];
        const missing = v === undefined || v === null;
        if (c.required && missing && !(c.autoIncrement && v === undefined)) {
          throw createError('ER_BAD_NULL_ERROR', c.field);
        }
        if (c.pkNull && v === null) {
          throw createError('ER_BAD_NULL_ERROR', c.field);
        }
        if (!c.key || missing) continue;
        const k = String(v);
        if (batchSeen === null) batchSeen = Object.create(null);
        if (!batchSeen[c.field]) batchSeen[c.field] = new Set();
        if (batchSeen[c.field].has(k)) throw createError('ER_DUP_ENTRY', String(v), c.field);
        batchSeen[c.field].add(k);
        const probe = safeParse(this._n('jsqlFind', table, bigintJson.stringify({ [c.field]: v }), 2, 0));
        if (Array.isArray(probe) && probe.length > 0) {
          throw createError('ER_DUP_ENTRY', String(v), c.field);
        }
      }
    }
  }

  _coercePkId(table, id) {
    const schema = this._schemas[table];
    const pk = this._pkOf(table);
    if (!schema || !pk) return id;
    const def = schema[pk];
    let t = null;
    if (typeof def === 'string') t = def.trim().split(/\s+/)[0].toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
    if (isIntegerType(t)) {
      try { return normalizeIntegerInput(id, t); } catch (_) { return id; }
    }
    return id;
  }

  /**
   * 自增整型主键时，内部行 id 与主键值一致，可直接走 O(1) 的 jsqlFindById；
   * 非自增主键（如字符串主键）才退化为 filter 查询。
   */
  _isAutoIntPk(table) {
    if (!this._pkAutoIncrement(table)) return false;
    const def = this._schemas[table][this._pkOf(table)];
    // 简写字符串 schema（如 'integer primary key auto_increment'）取首个 token 作为类型；
    // 对象 schema 直接读 def.type。二者都必须精确匹配整数类型，否则负 id 校验不生效（issue #35）。
    let t = '';
    if (typeof def === 'string') t = def.trim().split(/\s+/)[0].toLowerCase();
    else if (def && def.type) t = String(def.type).toLowerCase();
    return ['integer', 'int', 'bigint'].includes(t);
  }

  _findRawById(table, id) {
    const pk = this._pkOf(table);
    if (pk) {
      if (this._isAutoIntPk(table)) {
        const n = toNonNeg('id', id, NaN);
        if (typeof id !== 'bigint' && Number.isSafeInteger(n)) {
          // 负 id 会被原生层 `i64 -> u64` 静默回绕成 usize::MAX，导致
          // findById 误报 not found（行明明存在却取不到）。在此显式拒绝。
          if (n < 0) throw new Error('id must be a non-negative number');
          const r = safeParse(this._n('jsqlFindById', table, n));
          if (r && r.error) return r;
          return r || null;
        }
      }
      const filter = {};
      filter[pk] = this._coercePkId(table, id);
      const r = safeParse(this._n('jsqlFind', table, bigintJson.stringify(filter), 1, 0));
      if (r && r.error) return r;
      return Array.isArray(r) && r.length > 0 ? r[0] : null;
    }
    return safeParse(this._n('jsqlFindById', table, toNonNeg('id', id, NaN)));
  }

  _seqIdByPk(table, id) {
    const pkCols = this._pkCols(table);
    // A23-S12-05：复合主键按元组定位。
    if (pkCols.length >= 2) {
      const probeFilter = {};
      for (const c of pkCols) probeFilter[c] = (id && typeof id === 'object') ? id[c] : id;
      const r = safeParse(this._n('jsqlFind', table, bigintJson.stringify(probeFilter), 1, 0));
      if (Array.isArray(r) && r.length > 0) {
        const cand = r[0];
        const fields = cand.fields || cand;
        const tupleMatch = pkCols.every(c => String(fields[c]) === String((id && typeof id === 'object') ? id[c] : id));
        if (tupleMatch) return cand.id;
      }
      return null;
    }
    const pk = pkCols[0];
    if (pk) {
      if (this._isAutoIntPk(table)) {
        const n = toNonNeg('id', id, NaN);
        if (typeof id !== 'bigint' && Number.isSafeInteger(n)) {
          // 负 id 在原生层回绕为 usize::MAX 后静默 not found，update/remove
          // 会无提示地什么都不做 —— 这里显式拒绝（见 issue #35）。
          if (n < 0) throw new Error('id must be a non-negative number');
          const r = safeParse(this._n('jsqlFindById', table, n));
          if (r && !r.error && r.id !== undefined) return r.id;
        }
        return null;
      }
      const filter = {};
      filter[pk] = this._coercePkId(table, id);
      const r = safeParse(this._n('jsqlFind', table, bigintJson.stringify(filter), 1, 0));
      if (Array.isArray(r) && r.length > 0) return r[0].id;
      return null;
    }
    // 无主键表：id 应是 1-based 行号（数字）。
    // 但 sql.js DELETE 对无主键表传的是行对象（find() 返回的浅拷贝），
    // Number(obj) = NaN → JSON.stringify([NaN]) = "[null]" → 静默失效。
    // 这里对对象 id 做深度相等匹配，找到对应行的序列号。
    if (typeof id === 'number') return id;
    if (id && typeof id === 'object') {
      const all = safeParse(this._n('jsqlFind', table, '{}', 1000000, 0));
      if (Array.isArray(all)) {
        for (const r of all) {
          // 候选只取行字段，不带核心内部序列号 r.id，避免键集合不一致导致深度相等恒为 false。
          const cand = r.fields ? { ...r.fields } : { ...r };
          if (_nativeRowDeepEqual(cand, id)) return r.id;
        }
      }
    }
    return null;
  }

  /** S12-15：记录每行落库时实际提供过的列键（按核心返回的序列 id 索引）。 */
  _recordRowFields(table, rows, ids) {
    if (!this._rowFields) this._rowFields = new Map();
    let tmap = this._rowFields.get(table);
    if (!tmap) { tmap = new Map(); this._rowFields.set(table, tmap); }
    const idList = Array.isArray(ids) ? ids : (ids === undefined || ids === null ? [] : [ids]);
    rows.forEach((row, i) => {
      const seq = idList[i];
      if (seq === undefined || seq === null) return;
      tmap.set(seq, new Set(Object.keys(row)));
    });
  }

  /**
   * S12-15：读回行形状与纯 JS 对齐——schema 声明但插入时未提供、且无默认值的
   * 列，核心回填了 null，这里从结果行中剔除该键；显式传入 null 的列保留 null。
   */
  _omitNullDefaults(table, rows) {
    const schema = this._schemas[table];
    if (!schema || !Array.isArray(rows)) return rows;
    const tmap = this._rowFields && this._rowFields.get(table);
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const provided = tmap ? tmap.get(row.id) : null;
      for (const col of Object.keys(schema)) {
        if (row[col] !== null) continue;
        const def = schema[col];
        const hasDefault = def && typeof def === 'object' && def.default !== undefined;
        if (hasDefault) continue;
        if (provided && provided.has(col)) continue;
        delete row[col];
      }
    }
    return rows;
  }

  async _insertBatch(table, rows) {
    // 超大 batch 内部按 10 万行分块：单次 50MB+ 缓冲区会带来明显的分配/GC 压力，
    // 实测 100 万行单批 0.95M/s vs 分块 1.3M/s。约束已在每块内校验（见下方）。
    if (rows.length > 100000) {
      const ids = [];
      for (let i = 0; i < rows.length; i += 100000) {
        const part = await this._insertBatch(table, rows.slice(i, i + 100000));
        if (Array.isArray(part)) for (let j = 0; j < part.length; j++) ids.push(part[j]);
      }
      return ids;
    }
    // 直接传 JSON 字符串，让 Rust 处理 schema 映射和插入
    // 消除 JS encodeBatch 二进制序列化和 Rust 解码的开销
    const schema = this._schemas[table];
    // 无论是否存在唯一/必填约束，都先按 schema 归一（布尔/字符串标量归一、
    // JSON 校验、整数精确化）；encodeBatch 二进制快路径不再旁路归一，否则
    // 无约束表会把非法标量原样落库，与纯 JS / WASM 引擎口径不一致。
    let normalized = false;
    if (schema) {
      rows = rows.map(row => normalizeRowForRust(table, schema, row));
      normalized = true;
    }
    this._validateInsertConstraints(table, rows);
    // 批量插入优先走二进制格式：整批只在 JS 侧 encode 一次，Rust 直接按
    // tag 解析成 FieldValue，省掉「JS JSON.stringify → Rust serde 解析 →
    // HashMap 再转 FieldValue」这一整条链路。20 万行实测约 2× 于 JSON 路径。
    // 只有「所有行列集合一致且无 undefined」时才可用（二进制头只带一份字段名，
    // 且 undefined 在 JSON 里是省略键、在二进制里是 null，语义不同）。
    let r;
    const buf = typeof native.jsqlInsertBuf === 'function' ? encodeBatch(table, schema, rows) : null;
    if (buf !== null) {
      r = safeParse(this._n('jsqlInsertBuf', table, buf));
    } else if (typeof native.jsqlInsertRaw === 'function') {
      if (schema && !normalized) rows = rows.map(row => normalizeRowForRust(table, schema, row));
      r = safeParse(this._n('jsqlInsertRaw', table, bigintJson.stringify(rows)));
    } else {
      r = safeParse(this._n('jsqlInsertBuf', table, encodeBatch(table, schema, rows)));
    }
    if (r && r.error) throwNative(r.error);
    this._recordRowFields(table, rows, r);
    if (r && Array.isArray(r) && !this._pkAutoIncrement(table)) {
      const pk = this._pkOf(table);
      if (pk) {
        return r.map((seq, i) => {
          const row = rows[i];
          return (row && row[pk] !== undefined && row[pk] !== null) ? row[pk] : seq;
        });
      }
    }
    return r;
  }

  _scheduleOpFlush() {
    if (this._opTimer) return;
    this._opTimer = setTimeout(() => {
      this._opTimer = null;
      this._flushOps();
    }, this._opFlushInterval);
  }

  _flushOps() {
    var remove = this._opBuffer.remove;
    var update = this._opBuffer.update;
    for (var table in remove) {
      var ids = remove[table];
      if (ids.size === 0) continue;
      var idsArr = Array.from(ids);
      var r = safeParse(this._n('jsqlRemoveByIds', table, JSON.stringify(idsArr)));
      this._emit('delete', { table, ids: idsArr, result: r });
    }
    for (var table in update) {
      var entries = update[table];
      if (entries.length === 0) continue;
      var r = safeParse(this._n('jsqlUpdateByIds', table, bigintJson.stringify(entries)));
      this._emit('update', { table, entries, result: r });
    }
    this._opBuffer = { remove: {}, update: {} };
  }

  async _flush() {
    this._flushOpsNow();
    if (!(await this._runHooks('beforeFlush', []))) return null;
    // 先把整个 buffer 原子取出再写入。
    // 旧写法是遍历 this._buffer、await 之后才清空 —— 期间其他协程继续往同一个数组
    // push，同一批行会被多个 flush 重复写入（并发 insert 行数暴涨/丢行）。
    // 与 lib/wasm_client.js 的修法保持一致。
    const pending = this._buffer;
    this._buffer = {};
    this._bufferSize = 0;
    // 并发 insert 的等待者一并取出，按行序回填各自主键。
    const waiters = this._waiters;
    this._waiters = Object.create(null);
    const flushed = {};
    try {
      for (const [table, rows] of Object.entries(pending)) {
        if (rows.length === 0) continue;
        flushed[table] = await this._insertBatch(table, rows);
      }
    } catch (e) {
      // 坏行不回写 buffer：否则 stop() 二次 flush 会再抛同一个错导致进程 exit 1
      if (!this._flushErrors) this._flushErrors = [];
      this._flushErrors.push({
        at: Date.now(),
        message: (e && e.message) ? e.message : String(e),
        tables: Object.keys(pending),
        rowCounts: Object.fromEntries(Object.entries(pending).map(([t, r]) => [t, r.length])),
      });
      for (const list of Object.values(waiters)) {
        for (const w of list) w.reject(e);
      }
      throw e;
    }
    for (const [table, list] of Object.entries(waiters)) {
      const ids = flushed[table];
      list.forEach((w, i) => {
        const id = Array.isArray(ids) ? ids[i] : ids;
        w.resolve([id]);
      });
    }
    await this._runHooks('afterFlush', []);
    return flushed;
  }

  /** 返回历次 flush 失败的记录（坏行不会回写 buffer，只能从这里查） */
  lastFlushErrors() {
    return (this._flushErrors || []).slice();
  }

  _flushOpsNow() {
    if (this._opTimer) {
      clearTimeout(this._opTimer);
      this._opTimer = null;
    }
    this._flushOps();
  }

  async flush() {
    await this._flush();
    this._flushOpsNow();
    if (this._mode !== 'memory') {
      try { this._n('jsqlFlushDirty'); } catch (e) { /* ignore */ }
    }
  }

  async insert(table, data) {
    // 入参校验：null / undefined / 非对象会在下游 Object.entries() 处炸成
    // 难以定位的 "Cannot convert undefined or null to object"，这里直接给明确 TypeError
    // （与 lib/wasm_client.js 的 assertRowObject 保持一致）
    const arr = Array.isArray(data) ? data : [data];
    arr.forEach((row, i) => assertRowObject(row, i, arr.length > 1 || Array.isArray(data)));
    // #303 契约：beforeInsert 钩子可返回改写后的数组；runHooks 把返回值原地
    // 写回 hookArgs[1]，这里必须读回写回后的数组再落库（此前局部 filtered 仍
    // 指向原数组，改写结果被丢弃）。
    const hookArgs = [table, arr];
    if (!(await this._runHooks('beforeInsert', hookArgs))) return [];
    var filtered = Array.isArray(hookArgs[1]) ? hookArgs[1] : arr;
    if (filtered.length > 1) {
      await this._flush();
      let result;
      for (let i = 0; i < filtered.length; i += this._flushThreshold) {
        const chunk = filtered.slice(i, i + this._flushThreshold);
        const r = await this._insertBatch(table, chunk);
        if (r && r.error) throwNative(r.error);
        if (!result) result = r;
      }
      this._emit('insert', { table, count: filtered.length, ids: result });
      await this._runHooks('afterInsert', [table, filtered, result]);
      return result;
    }
    if (!this._buffer[table]) this._buffer[table] = [];
    this._buffer[table].push(filtered[0]);
    this._bufferSize++;
    // 达到阈值同步落盘；未达阈值由 microtask 合并 flush。并发场景下共享缓冲被首个
    // flush 排空后，其余调用按行序从批量 id 数组取回自己的主键，不再拿到 null。
    if (this._bufferSize >= this._flushThreshold) {
      const flushed = await this._flush();
      const result = flushed && flushed[table] ? flushed[table] : null;
      this._emit('insert', { table, count: filtered.length, ids: result });
      await this._runHooks('afterInsert', [table, filtered, result]);
      return result;
    }
    return new Promise((resolve, reject) => {
      if (!this._waiters[table]) this._waiters[table] = [];
      this._waiters[table].push({ resolve, reject });
      if (!this._drainQueued[table]) {
        this._drainQueued[table] = true;
        queueMicrotask(() => {
          this._drainQueued[table] = false;
          this._flush().catch(reject);
        });
      }
    }).then(async (result) => {
      this._emit('insert', { table, count: filtered.length, ids: result });
      await this._runHooks('afterInsert', [table, filtered, result]);
      return result;
    });
  }

  /** 批量插入别名，对齐 Database / WASM 引擎的 `insertMany(table, rows)` 入口。 */
  async insertMany(table, data) {
    const arr = Array.isArray(data) ? data : [data];
    const ids = await this.insert(table, data);
    // A23-S12-09：与纯 JS Database.insertMany 对齐——回插入后的行对象数组
    // （纯 JS 返回 prepared 行副本：入参键序 + 主键回填）。
    const pk = this._pkOf(table);
    if (pk && Array.isArray(ids) && ids.length === arr.length) {
      return arr.map((row, i) => {
        const out = { ...row };
        if (ids[i] !== undefined && ids[i] !== null) out[pk] = ids[i];
        return out;
      });
    }
    // 无主键 / 回包对不齐：按落盘顺序读回。
    return this.find(table, {}, { limit: 1000000, offset: 0 });
  }

  /**
   * 列式批量插入：数值列传 TypedArray，字符串列传 { offsets: Uint32Array, data: Uint8Array }。
   * 缓冲区直接以零拷贝方式交给 Rust（vmemex / 外部 ArrayBuffer 皆可）。
   * 返回插入的 id 数组；原生二进制过旧时回退为行式插入。
   */
  async insertColumns(table, columns, opts = {}) {
    if (!columns || typeof columns !== 'object') {
      throw new TypeError('insertColumns: columns must be an object');
    }
    const names = Object.keys(columns);
    if (names.length === 0) {
      throw new TypeError('insertColumns: columns must not be empty');
    }

    const buffers = [];
    const specCols = [];
    let rows = -1;
    for (const name of names) {
      const col = columns[name];
      const meta = { name };

      if (ArrayBuffer.isView(col) && !(col instanceof DataView)) {
        const kind = viewKind(col);
        if (!kind) {
          throw new TypeError(`insertColumns: unsupported column type for '${name}'`);
        }
        if (rows === -1) rows = col.length;
        else if (col.length !== rows) {
          throw new Error(
            `insertColumns: column '${name}' has ${col.length} rows, expected ${rows}`
          );
        }
        // Buffer.from(arrayBuffer, byteOffset, length) 共享底层内存，不复制。
        buffers.push(Buffer.from(col.buffer, col.byteOffset, col.byteLength));
        meta.kind = kind;
        meta.buf = buffers.length - 1;
      } else if (col && col.offsets instanceof Uint32Array && ArrayBuffer.isView(col.data)) {
        const n = col.offsets.length - 1;
        if (n < 0) throw new Error(`insertColumns: column '${name}' has invalid offsets`);
        if (rows === -1) rows = n;
        else if (n !== rows) {
          throw new Error(`insertColumns: column '${name}' has ${n} rows, expected ${rows}`);
        }
        buffers.push(
          Buffer.from(col.offsets.buffer, col.offsets.byteOffset, col.offsets.byteLength)
        );
        meta.kind = 'str';
        meta.buf = buffers.length - 1;
        buffers.push(Buffer.from(col.data.buffer, col.data.byteOffset, col.data.byteLength));
        meta.blob = buffers.length - 1;
      } else {
        throw new TypeError(
          `insertColumns: column '${name}' must be a TypedArray or { offsets, data }`
        );
      }
      specCols.push(meta);
    }

    if (rows <= 0) return [];

    const hasH = typeof native.jsqlInsertColumnsH === 'function';
    const hasPlain = typeof native.jsqlInsertColumns === 'function';
    const canNative = this._multiInstance && this._handle !== null ? hasH : hasPlain;
    if (!canNative || opts.fallback === true) {
      // 旧二进制 / 显式回退：展开成行，仍走现有批量路径。
      return this.insertMany(table, columnsToRows(names, columns, rows), opts);
    }

    const r = safeParse(
      this._n('jsqlInsertColumns', table, JSON.stringify({ rows, cols: specCols }), buffers)
    );
    if (r && r.error) throwNative(r.error);

    let ids = Array.isArray(r) ? r : [];
    const pk = !this._pkAutoIncrement(table) ? this._pkOf(table) : null;
    const pkCol = pk && columns[pk];
    if (ids.length && pkCol && ArrayBuffer.isView(pkCol) && !(pkCol instanceof DataView)) {
      ids = ids.map((seq, i) => {
        const v = pkCol[i];
        return v === undefined || v === null ? seq : typeof v === 'bigint' ? Number(v) : v;
      });
    }
    this._emit('insert', { table, count: rows, ids });
    return ids;
  }

  async createTable(name, schema) {
    await this._flush();
    if (typeof schema === 'string') schema = parseSchemaString(schema);
    const normalized = normalizeClientSchema(schema);
    // A23-S12-06：列类型词汇表与纯 JS 引擎一致，未知类型在建表期即拒绝（核心 Rust 枚举同样拒绝）。
    for (const [field, def] of Object.entries(normalized)) {
      if (!isKnownColumnType(def)) {
        throw createError('ER_PARSE_ERROR', `unknown column type '${columnTypeOf(def)}' in column '${field}'`);
      }
    }
    if (!(await this._runHooks('beforeCreateTable', [name, schema]))) return null;
    const r = safeParse(this._n('jsqlCreateTable', name, JSON.stringify(mapNativeSchema(schema))));
    if (r && r.ok === false) throw tableViolationError(r.error, name);
    this._tableNames.add(name);
    this._schemas[name] = normalized;
    this._emit('createTable', { name, schema });
    await this._runHooks('afterCreateTable', [name, schema]);
    return r;
  }

  async addColumn(table, name, def) {
    await this._flush();
    const normalizedDef = normalizeClientSchema({ [name]: def })[name];
    if (!isKnownColumnType(normalizedDef)) {
      throw createError('ER_PARSE_ERROR', `unknown column type '${columnTypeOf(normalizedDef)}' in column '${name}'`);
    }
    const mapped = mapNativeSchema({ [name]: normalizedDef })[name];
    const r = safeParse(this._n('jsqlAddColumn', table, name, JSON.stringify(mapped)));
    if (r && r.ok === false) throw new Error(r.error || 'add column failed');
    if (!this._schemas[table]) this._schemas[table] = {};
    this._schemas[table][name] = normalizedDef;
    // schema 变了，归一化 / 约束计划缓存失效
    NORM_PLANS.delete(this._schemas[table]);
    CONSTRAINT_PLANS.delete(this._schemas[table]);
    this._emit('addColumn', { table, name, def: mapped });
    return r;
  }

  async dropTable(name) {
    await this._flush();
    if (!(await this._runHooks('beforeDropTable', [name]))) return null;
    const r = safeParse(this._n('jsqlDropTable', name));
    if (r && r.ok === false) throw tableViolationError(r.error, name);
    this._tableNames.delete(name);
    delete this._schemas[name];
    if (this._rowFields) this._rowFields.delete(name);
    this._emit('dropTable', { name });
    await this._runHooks('afterDropTable', [name]);
    return r;
  }

  async findById(table, id) {
    this._flushOpsNow();
    if (!(await this._runHooks('beforeFind', [table, { id }]))) return null;
    const raw = this._findRawById(table, id);
    if (raw && raw.error) throw new Error(raw.error);
    await this._runHooks('afterFind', [table, { id }, raw]);
    const schema = this._schemas[table];
    if (schema && raw && typeof raw === 'object') {
      const row = restoreRow(raw, schema);
      this._omitNullDefaults(table, [row]);
      return row;
    }
    return raw;
  }

  async findByIds(table, ids) {
    this._flushOpsNow();
    if (!(await this._runHooks('beforeFind', [table, { ids }]))) return null;
    let r;
    if (this._isAutoIntPk(table) && ids.every(id => typeof id !== 'bigint' && Number.isSafeInteger(Number(id)))) {
      // 自增主键：内部 id 即主键值，一次批量调用即可，避免 N 次往返。
      // #35：负 id 在原生层 `i64 -> u64` 回绕成 usize::MAX，静默 not found；
      // NaN/Infinity 同样不允许。绑定层先校验，绝不把非法值传给原生模块。
      const nums = ids.map(id => toNonNeg('id', id, 0));
      r = safeParse(this._n('jsqlFindByIds', table, JSON.stringify(nums)));
    } else if (this._pkOf(table)) {
      r = ids.map(id => this._findRawById(table, id)).filter(x => x !== null && !(x && x.error));
    } else {
      r = safeParse(this._n('jsqlFindByIds', table, JSON.stringify(ids)));
    }
    if (r && r.error) throw new Error(r.error);
    await this._runHooks('afterFind', [table, { ids }, r]);
    const schema = this._schemas[table];
    if (schema && Array.isArray(r)) {
      const rows = r.map(row => restoreRow(row, schema));
      this._omitNullDefaults(table, rows);
      return rows;
    }
    return r;
  }

  findByIdsRaw(table, ids) {
    return this.findByIds(table, ids);
  }

  async find(table, filter, opts = {}) {
    this._flushOpsNow();
    if (!(await this._runHooks('beforeFind', [table, { filter, opts }]))) return [];
    const { limit, offset = 0 } = opts;
    // S12-09：显式 limit=0 与未传 limit 同口径（不截断，回落 1e9 哨兵）；
    // 负数 / NaN / Infinity 仍由 toNonNeg 拒绝。
    const lim = limit === 0 ? 1e9 : toNonNeg('limit', limit, 1e9);
    const off = toNonNeg('offset', offset, 0);
    const schema = this._schemas[table];
    const needsRematch = hasLogicalOperator(filter) || hasJsOnlyOperator(filter) || hasUndefinedField(filter);
    let rows;
    if (needsRematch) {
      // 原生核心不解析顶层 $or/$and/$nor，也不识别 $contains/$size/$all 等字段算子与
      // 嵌套/点路径等值；{field: undefined} 也会被序列化丢弃成空约束。先用剥离逻辑算子、
      // 核心不支持算子与 undefined 字段后的条件收窄候选，再在 JS 侧按纯 JS 引擎同一语义
      // 复匹配，最后排序并应用 limit/offset。
      let coreFilter = stripUnsupported(stripLogical(filter));
      if (hasUndefinedField(filter)) coreFilter = stripUndefinedFields(coreFilter);
      const raw = safeParse(this._n('jsqlFind', table, bigintJson.stringify(coreFilter), 1e9, 0));
      if (raw && raw.error) throw new Error(raw.error);
      const restored = Array.isArray(raw) ? raw.map(row => restoreRow(row, schema)) : [];
      rows = applyFindOrder(restored.filter(row => matchRow(row, filter)), opts).slice(off, off + lim);
    } else {
      const filterStr = filter ? bigintJson.stringify(filter) : '';
      const r = safeParse(this._n('jsqlFind', table, filterStr, lim, off));
      if (r && r.error) throw new Error(r.error);
      rows = r;
      if (schema && Array.isArray(r)) rows = r.map(row => restoreRow(row, schema));
      rows = applyFindOrder(rows, opts);
    }
    this._omitNullDefaults(table, rows);
    await this._runHooks('afterFind', [table, { filter, opts }, rows]);
    return rows;
  }

  async count(table) {
    this._flushOpsNow();
    // S12-03：缺表必须与 find/insert 等对象 API 一样抛 ER_NO_SUCH_TABLE(1146)，
    // 不得把「表不存在」误报成空表 0 行。
    if (!this.hasTable(table)) throw createError('ER_NO_SUCH_TABLE', table);
    await this._runHooks('beforeCount', [table]);
    const r = parseInt(this._n('jsqlCount', table), 10);
    const n = isNaN(r) ? 0 : r;
    await this._runHooks('afterCount', [table, n]);
    return n;
  }

  /**
   * #126：SUM/AVG/MIN/MAX 直接走 Rust 列式聚合，避免整表拉回 JS。
   * 旧版二进制没有导出时返回 null，调用方可回退到 SQL 聚合路径。
   */
  async aggregate(table, op, field) {
    this._flushOpsNow();
    if (!this.hasTable(table)) throw createError('ER_NO_SUCH_TABLE', table);
    const has = this._multiInstance && this._handle !== null
      ? typeof native.jsqlAggregateH === 'function'
      : typeof native.jsqlAggregate === 'function';
    if (!has) return null;
    const r = safeParse(this._n('jsqlAggregate', table, String(op).toUpperCase(), String(field)));
    if (r && r.error) throw new Error(r.error);
    return r;
  }

  /**
   * S12-07：与 WASM 客户端对称的对象 API 索引登记。原生侧无独立索引子系统，
   * 这里在会话内登记索引定义（表 / 列 / 名称）；查询仍走既有路径，能力对齐
   * 而非性能承诺。UNIQUE 索引明确拒绝，避免误以为唯一约束在内存模式生效。
   */
  async createIndex(table, columns, opts = {}) {
    if (opts && opts.unique) {
      throw new Error(
        'CREATE UNIQUE INDEX is not supported by this engine; ' +
        'unique constraints require the disk engine'
      );
    }
    const cols = Array.isArray(columns) ? columns.slice() : [columns];
    if (!this._indexDefs) this._indexDefs = new Map();
    const name = String((opts && opts.name) || cols.join('_'));
    this._indexDefs.set(name.toLowerCase(), { table, columns: cols, name });
    return { table, columns: cols, name };
  }

  /** S12-07：删除 createIndex 登记的会话内索引定义。 */
  async dropIndex(table, name) {
    if (!this._indexDefs) return { dropped: false };
    const lower = String(name).toLowerCase();
    if (this._indexDefs.has(lower)) {
      this._indexDefs.delete(lower);
      return { dropped: true };
    }
    for (const [k, v] of this._indexDefs) {
      if (v.table === table && v.columns.some(c => String(c).toLowerCase() === lower)) {
        this._indexDefs.delete(k);
        return { dropped: true };
      }
    }
    return { dropped: false };
  }

  async updateByIds(table, entries) {
    const schema = this._schemas[table];
    const pairs = [];
    for (const [id, data] of entries) {
      const seq = this._seqIdByPk(table, id);
      if (seq === null) continue;
      // 与单行 updateById 一致：改主键 / UNIQUE 列前先查冲突，避免批量更新静默
      // 产生重复唯一值（1062）。
      this._assertNoKeyConflictSync(table, id, data);
      pairs.push([seq, schema ? normalizeRowForRust(table, schema, data) : data]);
    }
    if (!(await this._runHooks('beforeUpdate', [table, pairs]))) {
      // S12-06：与纯 JS / WASM 引擎对齐返回 { ok, count }，不能返回 undefined。
      return { ok: false, count: 0, error: 'aborted' };
    }
    if (!this._opBuffer.update[table]) this._opBuffer.update[table] = [];
    for (const __e of pairs) this._opBuffer.update[table].push(__e);
    this._scheduleOpFlush();
    // 与纯 JS / WASM 引擎对齐：更新完成后触发 afterUpdate 后置钩子。
    await this._runHooks('afterUpdate', [table, pairs, null]);
    return { ok: true, count: pairs.length };
  }

  async removeByIds(table, ids) {
    if (!(await this._runHooks('beforeDelete', [table, ids]))) {
      // S12-06：与纯 JS / WASM 引擎对齐返回 { ok, count }，不能返回 undefined。
      return { ok: false, count: 0, error: 'aborted' };
    }
    const seqs = [];
    if (!this._opBuffer.remove[table]) this._opBuffer.remove[table] = new Set();
    for (const id of ids) {
      const seq = this._seqIdByPk(table, id);
      if (seq !== null) { this._opBuffer.remove[table].add(seq); seqs.push(seq); }
    }
    this._scheduleOpFlush();
    // 与纯 JS / WASM 引擎对齐：删除完成后触发 afterDelete 后置钩子。
    await this._runHooks('afterDelete', [table, ids, null]);
    return { ok: true, count: seqs.length };
  }

  async updateById(table, id, data) {
    const hookArgs = [table, id, data];
    if (!(await this._runHooks('beforeUpdate', hookArgs))) return { ok: false, error: 'aborted' };
    data = hookArgs[2]; // 钩子返回的改写 data 回写（与纯 JS 路径对齐）
    // #658：先落掉此前缓冲的写操作，再同步调用原生单行更新。与纯 JS Database /
    // WASM 引擎一致地返回 { ok: ... } 结果对象；原先只入缓冲、函数无返回值，
    // 调用方拿到 undefined，读 r.ok 会直接抛 Cannot read properties of undefined。
    this._flushOpsNow();
    const seq = this._seqIdByPk(table, id);
    if (seq === null) return { ok: false, error: 'not found' };
    // 改主键 / UNIQUE 列前先查冲突（同步版，与 lib/database.js 的修复对齐）。
    // 此前直接写入，导致 UPDATE t SET id = 1 WHERE id = 2 静默产生两行同主键。
    this._assertNoKeyConflictSync(table, id, data);
    const schema = this._schemas[table];
    const payload = schema ? normalizeRowForRust(table, schema, data) : data;
    const r = safeParse(this._n('jsqlUpdateById', table, seq, bigintJson.stringify(payload)));
    if (r && r.ok === false) throw new Error(r.error || 'update failed');
    this._emit('update', { table, id, data: payload });
    await this._runHooks('afterUpdate', [table, id, payload, r]);
    return r || { ok: true };
  }

  /** UPDATE 后的主键 / UNIQUE 值是否与其它行冲突（同步检查） */
  _assertNoKeyConflictSync(table, id, data) {
    const schema = this._schemas && this._schemas[table];
    if (!schema) return;
    const fields = Object.keys(schema).filter(f => schema[f] && (schema[f].primaryKey || schema[f].unique));
    if (!fields.length) return;
    // 只在**确实要改主键 / UNIQUE 列**时才做冲突检查。
    //   UPDATE t SET age = 30 WHERE id = 1 —— age 不是主键，不可能造成键冲突。
    //
    // 此前先把整表 jsqlFind 一遍（limit 1000000 = 20 万行全量 JSON 化），再进
    // 循环逐字段 find/some。updateById 于是在 20 万行的表上要 250~500ms ——
    // 比读整张表还贵，而它本来只需要定位一行。
    const touched = fields.filter(f => Object.prototype.hasOwnProperty.call(data, f));
    if (!touched.length) return;
    // 只取回被更新的这一行（自增主键下 O(1)），逐字段与现值比较；
    // 不再把整张表导出成 JSON 到 JS 里做全量比对。
    const self = this._findRawById(table, id);
    if (!self || self.error) return;
    const pk = this._pkOf(table) || 'id';
    const valOf = (r, f) => (r && r.fields && typeof r.fields === 'object' ? r.fields[f] : r ? r[f] : undefined);
    const idOf = (r) => (r && r.fields ? valOf(r, pk) : r ? r[pk] : undefined);
    for (const f of touched) {
      const nv = data[f];
      if (valOf(self, f) === nv) continue;                            // 值没变
      // 只需知道「是否还存在另一行占用了这个键值」：limit 2 让原生层命中即停，
      // 输出量恒定，不随表规模增长。
      const probe = safeParse(this._n('jsqlFind', table, bigintJson.stringify({ [f]: nv }), 2, 0));
      if (!Array.isArray(probe)) continue;
      if (probe.some(r => String(idOf(r)) !== String(id))) {
        const e = new Error(`Duplicate entry '${nv}' for key '${f}'`);
        e.code = 'ER_DUP_ENTRY';
        e.errno = 1062;
        throw e;
      }
    }
  }

  async removeById(table, id) {
    if (!(await this._runHooks('beforeDelete', [table, id]))) return { ok: false, error: 'aborted' };
    // #658：同步调用原生单行删除并返回 { ok: ... } 结果对象，与纯 JS Database /
    // WASM 引擎形状一致；未命中返回 { ok: false, error: 'not found' }，不再是
    // undefined，也不会静默成功。
    this._flushOpsNow();
    const seq = this._seqIdByPk(table, id);
    if (seq === null) return { ok: false, error: 'not found' };
    const r = safeParse(this._n('jsqlRemoveById', table, seq));
    if (r && r.ok === false) throw new Error(r.error || 'remove failed');
    this._emit('delete', { table, id });
    await this._runHooks('afterDelete', [table, id, r]);
    return r || { ok: true };
  }

  hasTable(name) {
    return this._tableNames.has(name);
  }

  getTables() {
    return Array.from(this._tableNames);
  }

  getTableSchema(name) {
    return this._schemas[name] || null;
  }

  /**
   * 直接执行原生 SQL 语句。本实例自身即充当 engine，
   * 支持 SELECT / INSERT / UPDATE / DELETE / CREATE TABLE 等常用语句。
   * @example
   * const rows = await db.query("SELECT * FROM users WHERE age > ?", [21]);
   * await db.query("UPDATE users SET age = age + 1 WHERE name = 'A'");
   */
  async query(sql, paramsOrOpts, opts) {
    if (!(await this._runHooks('beforeQuery', [sql, paramsOrOpts, opts]))) return null;
    const result = await executeSQL(this, sql, paramsOrOpts, opts);
    await this._runHooks('afterQuery', [sql, paramsOrOpts, opts, result]);
    return result;
  }

  async exists(table, filter = {}) {
    const rows = await this.find(table, filter, { limit: 1 });
    return Array.isArray(rows) && rows.length > 0;
  }

  prepare(sql) {
    return require('./prepared').createPrepared(this, sql);
  }

  async stop() {
    this._flushOpsNow();
    await this._flush();
    if (this._diskFlushTimer) { clearInterval(this._diskFlushTimer); this._diskFlushTimer = null; }
    if (this._evictTimer) { clearInterval(this._evictTimer); this._evictTimer = null; }
    if (this._mode !== 'memory') {
      try { JSON.parse(this._n('jsqlClose')); } catch (e) { /* ignore */ }
    }
    // 释放本实例的引擎句柄，避免 native 侧内存泄漏
    // （多实例下不释放会一直占用，直到进程退出）
    if (this._handle !== null) {
      try {
        if (typeof native.jsqlInstanceFree === 'function') {
          JSON.parse(native.jsqlInstanceFree(this._handle));
        }
      } catch (e) { /* ignore */ }
      this._handle = null;
    }
    _liveInstances.delete(this);
    await this._runHooks('onStop', []);
    this._emit('stop', {});
  }

  async beginTx() {
    // S12-01：已有活动事务时再开启必须抛 ER_TRANSACTION_ACTIVE(1568)，
    // 不得覆写外层 _txId 遗弃外层事务状态。
    if (this._txId !== undefined) throw createError('ER_TRANSACTION_ACTIVE');
    this._flushOpsNow();
    const r = safeParse(this._n('jsqlBeginTx'));
    if (r && r.ok === false) throw new Error(r.error || 'begin transaction failed');
    this._txId = r.txId;
    return r.txId;
  }

  async beginTransaction() {
    return this.beginTx();
  }

  /** 与 Database.begin() 对齐的事务入口别名（文档事务示例使用 `db.begin()`）。 */
  async begin() {
    return this.beginTx();
  }

  async commit() {
    // S12-02：无活动事务时 commit/rollback 与纯 JS 一致抛 ER_NO_TRANSACTION(1569)，
    // 不再静默返回 true。
    if (this._txId === undefined) throw createError('ER_NO_TRANSACTION');
    const r = await this.commitTx(this._txId);
    this._txId = undefined;
    return r;
  }

  async rollback() {
    if (this._txId === undefined) throw createError('ER_NO_TRANSACTION');
    const r = await this.rollbackTx(this._txId);
    this._txId = undefined;
    return r;
  }

  async commitTx(txId) {
    const r = safeParse(this._n('jsqlCommitTx', String(txId)));
    if (r && r.ok === false) throw new Error(r.error || 'commit transaction failed');
    return true;
  }

  async rollbackTx(txId) {
    const r = safeParse(this._n('jsqlRollbackTx', String(txId)));
    if (r && r.ok === false) throw new Error(r.error || 'rollback transaction failed');
    return true;
  }
}

applyObjectApi(JSQL.prototype);

// 没有原生模块时不要构造一个「所有属性都是函数」的假 native：
// 直接回退到 WASM/JS 引擎，保持 API 可用（性能较低但功能完整）。
let ExportedJSQL = JSQL;
let DiskFallbackJSQL = null;
let WasmJSQL = null;
try {
  WasmJSQL = require('./wasm_client').JSQL;
} catch (e) {
  console.warn('[jsql-neo] WASM fallback unavailable:', e.message);
}
if (WasmJSQL) {
    // #247：WASM/JS 引擎本身是纯内存实现。带 path 且非 memory 模式时，
    // 改由纯 JS 的 Database 承载，保证 stop()/重启后数据真正落盘。
    DiskFallbackJSQL = class DiskFallbackJSQL extends WasmJSQL {
      constructor(opts = {}) {
        if (typeof opts === 'string') opts = opts === ':memory:' ? {} : { path: opts };
        const wantDisk = !!opts.path && opts.path !== ':memory:'
          && (opts.mode || 'disk') !== 'memory';
        const superOpts = wantDisk ? Object.assign({}, opts, { modules: false }) : opts;
        super(superOpts);
        if (wantDisk) {
          const Database = require('./database');
          // 纯 JS 回退：Database 需要显式目录模式（hybrid/disk）才按目录落盘，
          // 否则会当单文件读写目录而 EISDIR（R18-B1）。
          this._disk = new Database(opts.path, Object.assign({ mode: opts.mode || 'hybrid' }, opts));
        }
      }
      async start() {
        if (!this._disk) return super.start();
        await this._disk.start();
        this._runHooks('onStart', []);
        this._emit('start', {});
      }
      async stop() {
        if (!this._disk) return super.stop();
        await this._disk.stop();
        this._runHooks('onStop', []);
        this._emit('stop', {});
      }
      async createTable(name, schema) {
        return this._disk ? this._disk.createTable(name, schema) : super.createTable(name, schema);
      }
      async addColumn(table, name, def) {
        return this._disk ? this._disk.addColumn(table, name, def) : super.addColumn(table, name, def);
      }
      async dropTable(name) {
        return this._disk ? this._disk.dropTable(name) : super.dropTable(name);
      }
      async insert(table, data) {
        return this._disk ? this._disk.insert(table, data) : super.insert(table, data);
      }
      async insertMany(table, data) {
        return this._disk ? this._disk.insertMany(table, data) : super.insertMany(table, data);
      }
      async insertColumns(table, columns, opts = {}) {
        if (!this._disk) return super.insertColumns(table, columns, opts);
        // 持久化后端（Database）暂不接受列式入参：展开成行后写入。
        const names = Object.keys(columns || {});
        let rows = 0;
        for (const name of names) {
          const col = columns[name];
          const n = ArrayBuffer.isView(col) && !(col instanceof DataView)
            ? col.length
            : col && col.offsets instanceof Uint32Array ? col.offsets.length - 1 : -1;
          if (n < 0) throw new TypeError(`insertColumns: unsupported column for '${name}'`);
          if (rows === 0) rows = n;
          else if (n !== rows) throw new Error(`insertColumns: column '${name}' length mismatch`);
        }
        return this._disk.insertMany(table, columnsToRows(names, columns, rows));
      }
      async find(table, filter, opts) {
        return this._disk ? this._disk.find(table, filter, opts) : super.find(table, filter, opts);
      }
      get _supportsCiIndex() {
        return this._disk ? this._disk._supportsCiIndex === true : false;
      }
      // 对象 API（update / removeWhere / truncate / stats）经 _pkOf 取主键；
      // 继承 WasmJSQL 的实现读的是空壳的 this._schemas，自定义主键表会拿到 null，
      // 退化成 row.id 找不到行：返回假成功却一行没改/没删。主键元数据在 _disk 上。
      _pkOf(table) {
        if (!this._disk) return super._pkOf(table);
        const tbl = this._disk._tables && this._disk._tables[table];
        return tbl ? this._disk._pkOf(tbl) : null;
      }
      // A23-S12-05：复合主键列同样从 _disk 表元数据读取，不能读空壳的 this._schemas。
      _pkCols(table) {
        if (!this._disk) return super._pkCols(table);
        const tbl = this._disk._tables && this._disk._tables[table];
        if (!tbl) return [];
        return Array.isArray(tbl._primaryKeys) ? tbl._primaryKeys.slice() : [];
      }
      _pkAutoIncrement(table) {
        if (!this._disk) return super._pkAutoIncrement(table);
        const tbl = this._disk._tables && this._disk._tables[table];
        if (!tbl) return false;
        const pk = this._disk._pkOf(tbl);
        const def = pk && tbl._schema ? tbl._schema[pk] : null;
        if (!def) return false;
        return typeof def === 'string'
          ? /\bauto_?increment\b/i.test(def)
          : !!(def && def.autoIncrement);
      }
      async findById(table, id) {
        return this._disk ? this._disk.findById(table, id) : super.findById(table, id);
      }
      async findByIds(table, ids) {
        return this._disk ? this._disk.findByIds(table, ids) : super.findByIds(table, ids);
      }
      findByIdsRaw(table, ids) {
        return this._disk ? this._disk.findByIdsRaw(table, ids) : super.findByIdsRaw(table, ids);
      }
      // 纯 JS 回退引擎（_disk）完整支持保存点，不能继承 WASM 侧的「不支持」抛错实现。
      savepoint(name) { return this._disk ? this._disk.savepoint(name) : super.savepoint(name); }
      rollbackTo(name) { return this._disk ? this._disk.rollbackTo(name) : super.rollbackTo(name); }
      releaseSavepoint(name) { return this._disk ? this._disk.releaseSavepoint(name) : super.releaseSavepoint(name); }
      listSavepoints() { return this._disk ? this._disk.listSavepoints() : super.listSavepoints(); }
      // 插件 / 钩子 / 事件注册转发给真正承载数据的 _disk；否则挂在空的 WASM 壳上，
      // 写入经 _disk 时钩子永远不触发。
      use(plugin, opts) { return this._disk ? this._disk.use(plugin, opts) : super.use(plugin, opts); }
      unuse(name) { return this._disk ? this._disk.unuse(name) : false; }
      on(event, fn) { return this._disk ? this._disk.on(event, fn) : super.on(event, fn); }
      onEvent(fn) { return this._disk ? this._disk.onEvent(fn) : super.onEvent(fn); }
      runHook(hookName, ...args) { return this._disk ? this._disk.runHook(hookName, ...args) : super.runHook(hookName, ...args); }
      plugin(name) { return this._disk ? this._disk.plugin(name) : super.plugin(name); }
      async updateById(table, id, data) {
        return this._disk ? this._disk.updateById(table, id, data) : super.updateById(table, id, data);
      }
      async updateByIds(table, entries) {
        return this._disk ? this._disk.updateByIds(table, entries) : super.updateByIds(table, entries);
      }
      async removeById(table, id) {
        return this._disk ? this._disk.removeById(table, id) : super.removeById(table, id);
      }
      async removeByIds(table, ids) {
        return this._disk ? this._disk.removeByIds(table, ids) : super.removeByIds(table, ids);
      }
      async count(table) {
        return this._disk ? this._disk.count(table) : super.count(table);
      }
      getTables() {
        return this._disk ? this._disk.getTables() : super.getTables();
      }
      hasTable(name) {
        return this._disk ? this._disk.hasTable(name) : super.hasTable(name);
      }
      getTableSchema(name) {
        return this._disk ? this._disk.getTableSchema(name) : super.getTableSchema(name);
      }
      async query(sql, paramsOrOpts, opts) {
        return this._disk ? this._disk.query(sql, paramsOrOpts, opts) : super.query(sql, paramsOrOpts, opts);
      }
      async exists(table, filter) {
        return this._disk ? this._disk.exists(table, filter) : super.exists(table, filter);
      }
      async flush() {
        return this._disk ? this._disk.flush() : super.flush();
      }
      scheduleFlush() {
        if (this._disk) return this._disk.scheduleFlush();
        super.scheduleFlush();
      }
      // audit12 A/06：磁盘回退引擎的写入都委托给内部 _disk Database，事务也必须走 _disk；
      // 此前 beginTx/commitTx/rollbackTx 只做透传，外层 _txId 不随 _disk 同步，
      // 第二次 begin 被旧 _txId 判定为事务进行中、commit/rollback 清不掉内部事务槽位，状态失同步。
      async beginTx() {
        if (!this._disk) return super.beginTx();
        const id = await this._disk.beginTx();
        this._txId = id;
        return id;
      }
      async commitTx(id) {
        if (!this._disk) return super.commitTx(id);
        await this._disk.commitTx();
        this._txId = undefined;
        return true;
      }
      async rollbackTx(id) {
        if (!this._disk) return super.rollbackTx(id);
        await this._disk.rollbackTx();
        this._txId = undefined;
        return true;
      }
    }
}
if (!NATIVE_AVAILABLE) {
  console.warn('[jsql-neo] NativeJSQL unavailable; falling back to the WASM/JS engine.');
  ExportedJSQL = DiskFallbackJSQL || WasmJSQL || JSQL;
}

module.exports = { JSQL: ExportedJSQL, _nativeAvailable: NATIVE_AVAILABLE, _DiskFallbackJSQL: DiskFallbackJSQL };