const path = require('path');
const { executeSQL } = require('./sql');
const { createError } = require('./errors');
const bigintJson = require('./bigint_json');
const { validateDateType } = require('./date-types');
const { isKnownColumnType, columnTypeOf } = require('./column_types');
const {
  createHookRegistry, applyPlugin, buildPluginContext, registerHook,
  runHooks, getPluginApis
} = require('./plugin');
const wasmBindings = require(path.join(__dirname, '..', 'wasm', 'jsql_neo_wasm.js'));
const { applyObjectApi } = require('./engine_object_api');
const {
  hasLogicalOperator, hasJsOnlyOperator, matchRow, stripLogical, stripUnsupported,
  hasUndefinedField, stripUndefinedFields, applyFindOrder,
} = require('./binding_filter');
const { normalizeVectorString } = require('./vector');

function safeJsonParse(str) {
  try { return JSON.parse(str); } catch { return str; }
}

/**
 * 把 limit / offset / id 规范成非负整数，供 WASM jsql_find 等使用。
 * 负值/NaN/Infinity 在绑定层抛错，避免 WASM 侧把负值当 usize/i32 出问题（#35）。
 */
function toNonNeg(name, v, def) {
  if (v === undefined || v === null) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`jsql-neo: ${name} must be a finite number, got ${v}`);
  if (n < 0) throw new Error(`jsql-neo: ${name} must be non-negative, got ${v}`);
  return Math.trunc(n);
}

/**
 * 深度相等比较两个行对象（用于无主键表行匹配）。
 * 剥离内部字段（_rid, _deleted）后逐字段比较。
 */
function _wasmRowDeepEqual(a, b) {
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

/**
 * 序列化并给出可读错误。直接 JSON.stringify 遇到循环引用会抛
 * "Converting circular structure to JSON"，指向不到具体列，这里补上表/列信息。
 */
function safeStringify(value, table, column) {
  try {
    return JSON.stringify(value);
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    throw new Error(`Cannot serialize column '${column}' of table '${table}': ${msg}`);
  }
}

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

/** 插入行必须是普通对象；null/undefined/数组/基本类型在这里就被拦下 */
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

/**
 * 传给 Rust 的整数列值：BigInt / 十进制字符串 / 安全 number 转成精确值；
 * 越界或小数/布尔直接抛 1292（与 JS 引擎一致）。
 */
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

/** 按 schema 做插入/更新前的值归一（JSON 列序列化、整数列精确化）。 */
// 未声明的内部字段白名单（与纯 JS 引擎 _pruneUpdatesToSchema 对齐）。
const INTERNAL_ROW_KEYS = new Set(['_id', '_softDelete', '_deleted', '_deletedAt']);

function normalizeRowForRust(table, schema, row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    // audit14 B-05：undefined（省略/显式 undefined）列不随批次送核心，
    // 由核心按列的 NULL 默认值处理，不能把缺省列伪装成 0 / false / ""。
    if (v === undefined) continue;
    const def = schema[k];
    // A23-S12-08：未在 schema 声明的字段不送核心，与纯 JS 白名单裁剪口径一致，
    // 避免读回行形状跨引擎分叉（核心本就丢弃未声明列）。
    if (def === undefined && !INTERNAL_ROW_KEYS.has(k)) continue;
    let t = null;
    if (typeof def === 'string') t = def.toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
      // A23-S12-01：日期 / 时间戳列按列类型归一到与纯 JS 一致的形态
      // （date=YYYY-MM-DD、datetime=YYYY-MM-DD HH:MM:SS、timestamp=epoch 秒数），
      // Date 对象与日期字符串输入走同一归一入口。
      if (v !== null && v !== undefined && ['date', 'datetime', 'timestamp', 'time'].includes(t)) {
        out[k] = validateDateType(v, t, k);
        continue;
      }
      const isVector = t === 'vector' || (def && def.vectorDim != null);
      if (isVector) {
        // 与核心 table.js 口径一致：接受 JSON 数组串 / 数组 / Float32/64Array，归一为规范串；
        // 非法元素或维度不符抛 1292，不能把数组原样下送核心被当对象拒绝。
        if (v === null || v === undefined) { out[k] = v; continue; }
        try { out[k] = normalizeVectorString(v, { dim: def.vectorDim }); }
        catch (ve) { throw createError('ER_TRUNCATED_WRONG_VALUE', 'vector', v); }
        continue;
      }
      if (v !== null && ['json', 'jsonb'].includes(t) && typeof v === 'string') {
        // 与纯 JS 引擎 table.js 口径对齐：JSON 列字符串必须是合法 JSON，否则抛 1292。
        try { JSON.parse(v); } catch (_) { throw createError('ER_TRUNCATED_WRONG_VALUE', t, v); }
        out[k] = v;
      } else if (v !== null && ['json', 'array', 'object'].includes(t) && typeof v !== 'string') {
      out[k] = safeStringify(v, table, k);
    } else if (v !== null && isIntegerType(t)) {
      out[k] = normalizeIntegerInput(v, t);
    } else if (v !== null && ['float', 'double', 'number', 'numeric', 'decimal', 'real'].includes(t)) {
      // S12-04：float/decimal/number 列的字符串数值与纯 JS 引擎一致归一成 number；
      // 无法解析的非空字符串保留原样（与 table.js 的 _coerceField 口径一致）。
      if (typeof v === 'number') out[k] = v;
      else if (typeof v === 'string') {
        const n = Number(v);
        out[k] = v.trim() !== '' && Number.isFinite(n) ? n : v;
      } else out[k] = v;
    } else if ((t === 'boolean' || t === 'bool') && v !== null && v !== undefined) {
      // S12-04：与纯 JS 引擎 table.js 的布尔列归一一致（0/1、'true'/'false'/'1'/'0' → boolean）。
      if (typeof v === 'boolean') out[k] = v;
      else if (v === 0 || v === 1) out[k] = !!v;
      else if (typeof v === 'string' && ['true', 'false', '1', '0'].includes(v.toLowerCase())) {
        out[k] = v.toLowerCase() === 'true' || v === '1';
      } else {
        throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
      }
    } else if (['string', 'text', 'varchar', 'char'].includes(t) && v !== null && v !== undefined) {
      // S12-04：字符串列标量归一与纯 JS 引擎一致（number/boolean/Date → string）。
      if (typeof v === 'string') out[k] = v;
      else if (typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) out[k] = String(v);
      else if (Buffer.isBuffer(v)) out[k] = v.toString('utf8');
      else throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
    } else if (v !== null && v !== undefined && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Date)) {
      // 结构化对象/数组写进标量列（含 string/text/varchar）不允许落库为 null，
      // 与纯 JS 引擎 table.js:2777 一致地抛 1292。
      throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
    } else {
      out[k] = v;
    }
  }
  return out;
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
  // 识别 vector(n) 简写：抽出维度，类型归一为 vector（与核心 VECTOR(n) 对齐）。
  const vm = /vector\s*\(\s*(\d+)\s*\)/i.exec(def.type);
  if (vm) {
    def.vectorDim = parseInt(vm[1], 10);
    strip(/vector\s*\(\s*\d+\s*\)/i);
  } else if (/^vector\b/i.test(def.type)) {
    strip(/^vector\b/i);
  }
  if (/\bprimary\s+key\b/i.test(def.type)) { def.primaryKey = true; strip(/\bprimary\s+key\b/gi); }
  if (/\bauto_?increment\b/i.test(def.type)) { def.autoIncrement = true; strip(/\bauto_?increment\b/gi); }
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
        // audit14 B-05：普通列默认可空，缺失列落 NULL；NOT NULL / 主键列才标记非空，
      // 避免核心对缺省数值/布尔/字符串列回填类型零值（0 / false / ""）。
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

/**
 * #719：schema → 行还原计划缓存。
 *
 * 此前 restoreRow 对**每一行**都重新遍历 schema 推断主键列、逐列判断类型
 * （typeof / 字符串匹配 / includes），10 万行 × N 列就是几十万次重复判断。
 * 同一张表的 schema 对象在会话内稳定，按对象引用缓存还原计划，
 * 每行只做一次 Map 查找。
 */
const _restorePlanCache = new WeakMap();
function _restorePlan(schema) {
  let plan = _restorePlanCache.get(schema);
  if (plan) return plan;
  const pkCols = [];
  const kindMap = new Map();   // field -> 0=原值 / 1=JSON / 2=integer / 3=float
  for (const [k, def] of Object.entries(schema)) {
    const isPk = typeof def === 'string'
      ? /\bprimary\s+key\b/i.test(def)
      : !!(def && (def.primaryKey || def.primary_key));
    if (isPk && !(def && typeof def === 'object' && def.autoIncrement)) pkCols.push(k);
    let t = null;
    if (typeof def === 'string') t = def.toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
    let kind = 0;
    if (t && ['json', 'array', 'object'].includes(t)) kind = 1;
    else if (isIntegerType(t)) kind = 2;
    else if (t === 'float' || t === 'double' || t === 'number' || t === 'numeric' || t === 'decimal' || t === 'real') kind = 3;
    kindMap.set(k, kind);
  }
  plan = { pkCols, kindMap };
  _restorePlanCache.set(schema, plan);
  return plan;
}

function restoreRow(row, schema) {
  if (typeof row !== 'object' || row === null) return row;
  let src = row;
  if (row.fields && typeof row.fields === 'object' && row.fields !== null) {
    src = { ...row.fields };
    if (row.id !== undefined) {
      const pkCols = schema ? _restorePlan(schema).pkCols
        : (src.id === undefined ? ['id'] : []);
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
  const plan = _restorePlan(schema);
  const kindMap = plan.kindMap;
  // schema 未声明的时间戳列不对外暴露。这些行对象是本次调用 JSON.parse 出来的
  // 临时对象，直接删键即可，不必为少两个字段把整行重建一遍。
  if (schema.created_at === undefined && 'created_at' in src) delete src.created_at;
  if (schema.updated_at === undefined && 'updated_at' in src) delete src.updated_at;
  // 普通行（字符串 / 安全整数）原样就能用：先扫一遍确认不需要改，直接返回原对象，
  // 省掉每行一次对象分配（10 万行大结果集的主要 GC 压力，见 #718/#719）。
  let needRestore = false;
  for (const field in src) {
    const kind = kindMap.get(field);
    if (kind === undefined) continue;
    const v = src[field];
    if (kind === 1) {
      if (typeof v === 'string') { needRestore = true; break; }
    } else if (kind === 2) {
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) { needRestore = true; break; }
    } else if (kind === 3) {
      if (typeof v === 'string' && !Number.isNaN(Number(v))) { needRestore = true; break; }
    }
  }
  if (!needRestore) return src;
  const out = {};
  for (const field in src) {
    // audit12 A/05：bindings 行形状与纯 JS 对齐——schema 未声明的 created_at/updated_at
    // 不进入结果行（此前 WASM 会把内部时间戳泄漏到输出）。
    if ((field === 'created_at' || field === 'updated_at') && schema[field] === undefined) continue;
    const value = src[field];
    const kind = kindMap.get(field);
    if (kind === 1) {
      if (typeof value === 'string') {
        try { out[field] = bigintJson.parse(value); } catch (e) { out[field] = value; }
      } else out[field] = value;
    } else if (kind === 2) {
      out[field] = restoreInteger(value);
    } else if (kind === 3) {
      out[field] = (typeof value === 'string' && !Number.isNaN(Number(value))) ? Number(value) : value;
    } else {
      out[field] = value;
    }
  }
  return out;
}

const INT64_TAG = 1;
const FLOAT_TAG = 2;
const STR_TAG = 3;
const BOOL_TAG = 4;
const INT32_TAG = 5;

function encodeBatch(rows) {
  if (rows.length === 0) return new Uint8Array(0);
  const fieldNames = Object.keys(rows[0]);
  const nFields = fieldNames.length;

  // Estimate buffer: header ~100 + rows * 120 bytes/row
  const est = 100 + rows.length * 120;
  const buf = Buffer.allocUnsafe(est);
  let off = 0;

  off = buf.writeUInt8(nFields, off);
  for (let fi = 0; fi < nFields; fi++) {
    const s = fieldNames[fi];
    const nlen = Buffer.byteLength(s, 'utf8');
    off = buf.writeUInt8(nlen, off);
    off += buf.write(s, off, nlen, 'utf8');
  }
  off = buf.writeUInt32LE(rows.length, off);

  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    let fi = 0;
    if (nFields >= 1) {
      const v = row[fieldNames[0]];
      if (v === null || v === undefined) { off = buf.writeUInt8(0, off); }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { if (v >= -2147483648 && v <= 2147483647) { off = buf.writeUInt8(INT32_TAG, off); off = buf.writeInt32LE(v, off); } else { off = buf.writeUInt8(INT64_TAG, off); off = buf.writeBigInt64LE(BigInt(v), off); } }
        else { off = buf.writeUInt8(FLOAT_TAG, off); off = buf.writeDoubleLE(v, off); }
      } else if (typeof v === 'string') {
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(v, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(v, off, sl, 'utf8');
      } else if (typeof v === 'boolean') {
        off = buf.writeUInt8(BOOL_TAG, off); off = buf.writeUInt8(v ? 1 : 0, off);
      } else {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(s, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(s, off, sl, 'utf8');
      }
    }
    if (nFields >= 2) {
      const v = row[fieldNames[1]];
      if (v === null || v === undefined) { off = buf.writeUInt8(0, off); }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { if (v >= -2147483648 && v <= 2147483647) { off = buf.writeUInt8(INT32_TAG, off); off = buf.writeInt32LE(v, off); } else { off = buf.writeUInt8(INT64_TAG, off); off = buf.writeBigInt64LE(BigInt(v), off); } }
        else { off = buf.writeUInt8(FLOAT_TAG, off); off = buf.writeDoubleLE(v, off); }
      } else if (typeof v === 'string') {
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(v, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(v, off, sl, 'utf8');
      } else if (typeof v === 'boolean') {
        off = buf.writeUInt8(BOOL_TAG, off); off = buf.writeUInt8(v ? 1 : 0, off);
      } else {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(s, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(s, off, sl, 'utf8');
      }
    }
    if (nFields >= 3) {
      const v = row[fieldNames[2]];
      if (v === null || v === undefined) { off = buf.writeUInt8(0, off); }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { if (v >= -2147483648 && v <= 2147483647) { off = buf.writeUInt8(INT32_TAG, off); off = buf.writeInt32LE(v, off); } else { off = buf.writeUInt8(INT64_TAG, off); off = buf.writeBigInt64LE(BigInt(v), off); } }
        else { off = buf.writeUInt8(FLOAT_TAG, off); off = buf.writeDoubleLE(v, off); }
      } else if (typeof v === 'string') {
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(v, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(v, off, sl, 'utf8');
      } else if (typeof v === 'boolean') {
        off = buf.writeUInt8(BOOL_TAG, off); off = buf.writeUInt8(v ? 1 : 0, off);
      } else {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(s, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(s, off, sl, 'utf8');
      }
    }
    if (nFields >= 4) {
      const v = row[fieldNames[3]];
      if (v === null || v === undefined) { off = buf.writeUInt8(0, off); }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { if (v >= -2147483648 && v <= 2147483647) { off = buf.writeUInt8(INT32_TAG, off); off = buf.writeInt32LE(v, off); } else { off = buf.writeUInt8(INT64_TAG, off); off = buf.writeBigInt64LE(BigInt(v), off); } }
        else { off = buf.writeUInt8(FLOAT_TAG, off); off = buf.writeDoubleLE(v, off); }
      } else if (typeof v === 'string') {
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(v, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(v, off, sl, 'utf8');
      } else if (typeof v === 'boolean') {
        off = buf.writeUInt8(BOOL_TAG, off); off = buf.writeUInt8(v ? 1 : 0, off);
      } else {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(s, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(s, off, sl, 'utf8');
      }
    }
    if (nFields >= 5) {
      const v = row[fieldNames[4]];
      if (v === null || v === undefined) { off = buf.writeUInt8(0, off); }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { if (v >= -2147483648 && v <= 2147483647) { off = buf.writeUInt8(INT32_TAG, off); off = buf.writeInt32LE(v, off); } else { off = buf.writeUInt8(INT64_TAG, off); off = buf.writeBigInt64LE(BigInt(v), off); } }
        else { off = buf.writeUInt8(FLOAT_TAG, off); off = buf.writeDoubleLE(v, off); }
      } else if (typeof v === 'string') {
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(v, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(v, off, sl, 'utf8');
      } else if (typeof v === 'boolean') {
        off = buf.writeUInt8(BOOL_TAG, off); off = buf.writeUInt8(v ? 1 : 0, off);
      } else {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(s, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(s, off, sl, 'utf8');
      }
    }
    // fallback for >5 fields
    for (let fi = 5; fi < nFields; fi++) {
      const v = row[fieldNames[fi]];
      if (v === null || v === undefined) { off = buf.writeUInt8(0, off); }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { if (v >= -2147483648 && v <= 2147483647) { off = buf.writeUInt8(INT32_TAG, off); off = buf.writeInt32LE(v, off); } else { off = buf.writeUInt8(INT64_TAG, off); off = buf.writeBigInt64LE(BigInt(v), off); } }
        else { off = buf.writeUInt8(FLOAT_TAG, off); off = buf.writeDoubleLE(v, off); }
      } else if (typeof v === 'string') {
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(v, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(v, off, sl, 'utf8');
      } else if (typeof v === 'boolean') {
        off = buf.writeUInt8(BOOL_TAG, off); off = buf.writeUInt8(v ? 1 : 0, off);
      } else {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        off = buf.writeUInt8(STR_TAG, off);
        const sl = Buffer.byteLength(s, 'utf8');
        off = buf.writeUInt32LE(sl, off);
        off += buf.write(s, off, sl, 'utf8');
      }
    }
  }

  return buf.subarray(0, off);
}

class JSQL {
  constructor(opts = {}) {
    // R18-B1：README 注释支持 new NativeJSQL('/path')；字符串等价于 { path }。
    if (typeof opts === 'string') opts = opts === ':memory:' ? {} : { path: opts };
    this._flushThreshold = opts.flushThreshold || 5000;
    this._buffer = {};
    this._bufferSize = 0;
    // 并发 insert 的等待者：table -> [{ resolve, reject }]。共享缓冲被首个 flush 排空后，
    // 其余并发调用按行序从批量 id 数组取回自己的主键，不再拿到 null。
    this._waiters = Object.create(null);
    this._drainQueued = Object.create(null);
    this._tableNames = new Set();
    this._schemas = {};
    this._txId = undefined;
    // S12-15：记录每行插入时实际提供过的列键（table -> Map<seq, Set<keys>>），
    // 读回时据此区分「显式 null」与「缺省被核心回填的 null」，保持与纯 JS 一致的行形状。
    this._rowFields = new Map();
    this._autoPlugins = opts.modules !== false;

    this._plugins = [];
    this._hooks = createHookRegistry();
    this._eventListeners = [];
    // 唯一键索引：table -> field -> Set<string>，避免逐条插入时每次全表扫描。
    this._keyIndex = new Map();
    if (this._autoPlugins) {
      const { ModuleManager } = require('./mod');
      new ModuleManager().applyTo(this);
    }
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
    wasmBindings.jsql_reset();
    // #294：stop→start 后底层表已清空，JS 侧元数据必须同步清掉
    this._tableNames.clear();
    this._schemas = {};
    this._buffer = {};
    this._bufferSize = 0;
    this._keyIndex = new Map();
    this._rowFields = new Map();
    this._txId = undefined;
    await this._runHooks('onStart', []);
    this._emit('start', {});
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
   * 唯一键/显式主键的内存索引（table -> field -> Set<key>），按需全量构建一次。
   * 旧实现每次插入都调用 jsql_find 全表扫描，逐条插入是 O(n²)
   * （20k 行 unique 列实测 2.2s）。索引命中时仍会用 jsql_find 复核一次，
   * 避免删除/更新后残留键造成误报。
   */
  _keySet(table, field) {
    if (!this._keyIndex) this._keyIndex = new Map();
    let fields = this._keyIndex.get(table);
    if (!fields) {
      fields = new Map();
      this._keyIndex.set(table, fields);
    }
    let set = fields.get(field);
    if (set) return set;
    set = new Set();
    const all = safeJsonParse(wasmBindings.jsql_find(table, '{}', 2147483647, 0));
    if (Array.isArray(all)) {
      for (const r of all) {
        const v = r[field];
        if (v !== undefined && v !== null) set.add(String(v));
      }
    }
    fields.set(field, set);
    return set;
  }

  /** 成功落库后把新键并入索引（索引尚未构建时跳过，构建时会全量扫描覆盖）。 */
  _indexAdd(table, rows) {
    const fields = this._keyIndex && this._keyIndex.get(table);
    if (!fields) return;
    const schema = this._schemas[table];
    if (!schema) return;
    const autoPk = this._pkAutoIncrement(table);
    const composite = this._pkCols(table).length >= 2;
    for (const [field, def] of Object.entries(schema)) {
      const flags = defFlags(def);
      if (!(flags.primaryKey || flags.unique)) continue;
      if (flags.primaryKey && (autoPk || composite)) continue;
      const set = fields.get(field);
      if (!set) continue;
      for (const row of rows) {
        const v = row[field];
        if (v !== undefined && v !== null) set.add(String(v));
      }
    }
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

  _invalidateKeys(table) {
    if (!this._keyIndex) return;
    if (table === undefined) this._keyIndex.clear();
    else this._keyIndex.delete(table);
  }

  /**
   * 插入前在绑定层预校验主键 / 唯一列 / 必填列约束，与纯 JS 引擎
   * （lib/table.js）口径一致：违反即拒绝，绝不静默落库。原生核心对象 API
   * 插入路径不做这三类校验，缺口在绑定层补齐。
   */
  _validateInsertConstraints(table, rows) {
    const schema = this._schemas[table];
    if (!schema) return;
    const autoPk = this._pkAutoIncrement(table);
    const pkCols = this._pkCols(table);
    const composite = pkCols.length >= 2;
    const batchSeen = {};
    const batchTuple = composite ? new Set() : null;
    for (const row of rows) {
      // A23-S12-05：复合主键按 (a,b) 元组判重，不得只取首列把第二列不同的行误判为重复。
      if (composite) {
        const tuple = pkCols.map(c => row[c]);
        if (tuple.some(v => v === undefined || v === null)) {
          throw createError('ER_BAD_NULL_ERROR', pkCols.find(c => row[c] === undefined || row[c] === null));
        }
        const tkey = tuple.map(v => String(v)).join('\u001f');
        if (batchTuple.has(tkey)) throw createError('ER_DUP_ENTRY', tkey, pkCols.join(','));
        const probeFilter = {};
        pkCols.forEach((c, i) => { probeFilter[c] = tuple[i]; });
        const probe = safeJsonParse(wasmBindings.jsql_find(table, bigintJson.stringify(probeFilter), 1, 0));
        if (Array.isArray(probe) && probe.length > 0) {
          throw createError('ER_DUP_ENTRY', tkey, pkCols.join(','));
        }
        batchTuple.add(tkey);
      }
      for (const [field, def] of Object.entries(schema)) {
        const flags = defFlags(def);
        const v = row[field];
        const missing = v === undefined || v === null;
        if (flags.required && missing && !(flags.autoIncrement && v === undefined)) {
          throw createError('ER_BAD_NULL_ERROR', field);
        }
        if (flags.primaryKey && !autoPk && v === null) {
          throw createError('ER_BAD_NULL_ERROR', field);
        }
        // 复合主键成员不在单列维度参与唯一判重（元组已在上一步校验）。
        const isKey = flags.unique || (flags.primaryKey && !composite);
        if (!isKey || missing) continue;
        // 自增主键由引擎分配；行内显式带了主键值时仍需查重（延迟缓冲路径在 flush 前
        // 看不到 _insertBatch 显式值分支，否则重复主键要拖到下一次读才抛）。
        const k = String(v);
        if (!batchSeen[field]) batchSeen[field] = new Set();
        if (batchSeen[field].has(k)) throw createError('ER_DUP_ENTRY', String(v), field);
        batchSeen[field].add(k);
        const keys = this._keySet(table, field);
        // 自增主键不进内存键集合（_indexAdd 跳过），显式主键值直接回核心查重；
        // 唯一键先看内存索引，命中再用引擎复核，防止删除/更新后残留键误报。
        if (keys.has(k) || flags.primaryKey) {
          const probe = safeJsonParse(wasmBindings.jsql_find(table, bigintJson.stringify({ [field]: v }), 1, 0));
          if (Array.isArray(probe) && probe.length > 0) {
            throw createError('ER_DUP_ENTRY', String(v), field);
          }
          keys.delete(k);
        }
      }
    }
  }

  /**
   * audit12 A/01：缓冲中待落盘行的主键 / 唯一键集合。
   * `_validateInsertConstraints` 用 jsql_find 只能查到已落盘行；defer 缓冲里的行
   * 必须靠这个集合判重，否则「插一行 → 再插同主键」要到 flush 才报错。
   * flush 取出缓冲时整体清空（成功由 jsql_find 兜底，失败行已丢弃不回写）。
   */
  _trackBufferKeys(table, row) {
    const schema = this._schemas[table];
    if (!schema) return;
    if (!this._bufferKeys) this._bufferKeys = new Map();
    let tmap = this._bufferKeys.get(table);
    if (!tmap) { tmap = new Map(); this._bufferKeys.set(table, tmap); }
    const pkCols = this._pkCols(table);
    const composite = pkCols.length >= 2;
    // A23-S12-05：复合主键按元组入缓冲判重。
    if (composite) {
      const tuple = pkCols.map(c => row[c]);
      if (tuple.some(v => v === undefined || v === null)) return;
      const tkey = tuple.map(v => String(v)).join('\u001f');
      let tupleSet = tmap.get('__pk_tuple__');
      if (!tupleSet) { tupleSet = new Set(); tmap.set('__pk_tuple__', tupleSet); }
      if (tupleSet.has(tkey)) throw createError('ER_DUP_ENTRY', tkey, pkCols.join(','));
      tupleSet.add(tkey);
    }
    for (const [field, def] of Object.entries(schema)) {
      const flags = defFlags(def);
      if (!(flags.primaryKey || flags.unique)) continue;
      // 复合主键成员不参与单列缓冲键判重。
      if (flags.primaryKey && composite) continue;
      // 自增主键行内显式带值时也要进缓冲键集合，供缓冲内重复主键判重。
      const v = row[field];
      if (v === undefined || v === null) continue;
      const k = String(v);
      let set = tmap.get(field);
      if (!set) { set = new Set(); tmap.set(field, set); }
      if (set.has(k)) throw createError('ER_DUP_ENTRY', k, field);
      set.add(k);
    }
  }

  _coercePkId(table, id) {
    const schema = this._schemas[table];
    const pk = this._pkOf(table);
    if (!schema || !pk) return id;
    const def = schema[pk];
    let t = null;
    if (typeof def === 'string') t = def.toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
    if (isIntegerType(t)) {
      try { return normalizeIntegerInput(id, t); } catch (_) { return id; }
    }
    return id;
  }

  _findRawById(table, id) {
    const pk = this._pkOf(table);
    if (pk) {
      // 显式拒绝负 id：自增主键场景下会落到 jsql_find(filter) 或 u64 参数，统一语义（issue #35）。
      const nid = Number(id);
      if (Number.isFinite(nid) && nid < 0) throw new Error('id must be a non-negative number');
      const filter = {};
      filter[pk] = this._coercePkId(table, id);
      const r = safeJsonParse(wasmBindings.jsql_find(table, bigintJson.stringify(filter), 1, 0));
      if (r && r.error) return r;
      return Array.isArray(r) && r.length > 0 ? r[0] : null;
    }
    // 无主键表：id 是 1-based 行号（BigInt 序列）。#35：负数/NaN 会被 WASM 的
    // u64 参数静默回绕，绑定层显式拒绝（与 native 端校验对齐）。
    return safeJsonParse(wasmBindings.jsql_find_by_id(table, BigInt(toNonNeg('id', id, 0))));
  }

  _seqIdByPk(table, id) {
    // 负 id 会被后续 BigInt(seq) -> u64 静默回绕（updateById/removeById 等），显式拒绝（issue #35）。
    const nid0 = Number(id);
    if (Number.isFinite(nid0) && nid0 < 0) throw new Error('id must be a non-negative number');
    const pkCols = this._pkCols(table);
    // A23-S12-05：复合主键按元组定位。
    if (pkCols.length >= 2) {
      const probeFilter = {};
      for (const c of pkCols) probeFilter[c] = (id && typeof id === 'object') ? id[c] : id;
      const r = safeJsonParse(wasmBindings.jsql_find(table, bigintJson.stringify(probeFilter), 1, 0));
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
      const filter = {};
      filter[pk] = this._coercePkId(table, id);
      const r = safeJsonParse(wasmBindings.jsql_find(table, bigintJson.stringify(filter), 1, 0));
      if (Array.isArray(r) && r.length > 0) return r[0].id;
      return null;
    }
    // 无主键表：id 应是 1-based 行号（数字）。
    // 但 sql.js DELETE 对无主键表传的是行对象（find() 返回的浅拷贝），
    // Number(obj) = NaN → JSON.stringify([NaN]) = "[null]" → 静默失效。
    // 这里对对象 id 做深度相等匹配，找到对应行的序列号。
    if (typeof id === 'number') return id;
    if (id && typeof id === 'object') {
      const all = safeJsonParse(wasmBindings.jsql_find(table, '{}', 1000000, 0));
      if (Array.isArray(all)) {
        for (const r of all) {
          // 候选只取行字段，不带核心内部序列号 r.id，避免键集合不一致导致深度相等恒为 false。
          const cand = r.fields ? { ...r.fields } : { ...r };
          if (_wasmRowDeepEqual(cand, id)) return r.id;
        }
      }
    }
    return null;
  }

  async _insertBatch(table, rows) {
    // schema-aware 转换：JSON 列用 safeStringify 给出可读错误（环形对象等）
    const schema = this._schemas[table];
    if (schema) {
      rows = rows.map(row => normalizeRowForRust(table, schema, row));
    }
    this._validateInsertConstraints(table, rows);
    const rawJson = bigintJson.stringify(rows);
    const pk = this._pkOf(table);
    const isAutoPk = this._pkAutoIncrement(table);
    // #36：旧 WASM 二进制对自增主键表按「保留区间 [next_id, next_id+n)」批量分配 id，
    // 若某行带了落在该区间内的显式主键，会与另一行的自动 id 冲突、覆盖 pk_index
    // 遮蔽原行，且返回的 id 列表恒为保留区间（错）。
    // 解决：显式主键逐行插入（单行批不会与自身保留区间冲突），并把返回 id 映射回
    // 显式主键值；无显式主键时保持原有批量路径。
    const hasExplicitPk = isAutoPk && pk && rows.some(row => row[pk] !== undefined && row[pk] !== null);
    if (hasExplicitPk) {
      // 旧 WASM 二进制缺重复主键检查：显式插入已存在的主键会覆盖 pk_index
      // 遮蔽原行。绑定层先查一遍，已存在则报重复主键错（与 add_rows 语义一致）。
      const seen = new Set();
      const ids = [];
      for (const row of rows) {
        const explicitPk = row[pk] !== undefined && row[pk] !== null ? row[pk] : null;
        if (explicitPk !== null) {
          const key = String(explicitPk);
          if (seen.has(key)) throw new Error(`ER_DUP_ENTRY: Duplicate entry '${explicitPk}' for key '${pk}'`);
          seen.add(key);
          const existing = this._findRawById(table, explicitPk);
          if (existing && !existing.error) {
            throw new Error(`ER_DUP_ENTRY: Duplicate entry '${explicitPk}' for key '${pk}'`);
          }
        }
        const r = safeJsonParse(wasmBindings.jsql_insert_json(table, bigintJson.stringify([row])));
        if (r && r.error) throw new Error(r.error);
        this._indexAdd(table, [row]);
        const seq = explicitPk !== null ? explicitPk : (Array.isArray(r) ? r[0] : undefined);
        this._recordRowFields(table, [row], [seq]);
        ids.push(seq);
      }
      return ids;
    }
    const r = safeJsonParse(wasmBindings.jsql_insert_json(table, rawJson));
    if (r && r.error) throw new Error(r.error);
    this._indexAdd(table, rows);
    this._recordRowFields(table, rows, r);
    // 把返回的序列 id 映射回显式主键（若行内带了主键值），保证返回值正确。
    if (r && Array.isArray(r) && pk) {
      return r.map((seq, i) => {
        const row = rows[i];
        return (row && row[pk] !== undefined && row[pk] !== null) ? row[pk] : seq;
      });
    }
    return r;
  }

  async _flush() {
    if (!(await this._runHooks('beforeFlush', []))) return null;
    // 先把整个 buffer 原子取出再写入。
    // 旧写法是遍历 this._buffer 然后在 await 之后才清空 —— 这期间其他协程会继续
    // 往同一个数组 push，导致同一批行被多个 flush 重复写（并发 insert 行数暴涨）。
    const pending = this._buffer;
    this._buffer = {};
    this._bufferSize = 0;
    // audit12 A/01：缓冲已整体取出，键集合同步清空（成功落盘后由 jsql_find 兜底；
    // 失败时行已丢弃、不回写 buffer，键集合也不应残留）。
    this._bufferKeys = new Map();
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
      // 部分行可能已落库：唯一键索引可能不完整，整体失效，下次判重时重建。
      for (const t of Object.keys(pending)) this._invalidateKeys(t);
      // 坏行绝不回写 buffer：否则 stop() 二次 flush 会再抛同一个错，进程 exit 1。
      // 但也不能静默丢数据 —— 记到 _flushErrors 供排查（见 lastFlushErrors()）。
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

  async flush() {
    await this._flush();
  }

  // audit11 C/02：内存引擎写入时缓冲已随 insert 排出，无需额外合并刷盘屏障。
  scheduleFlush() {
    // no-op：行数据在 insert 路径已进入绑定层。
  }

  async insert(table, data) {
    // 入参校验：null / undefined / 非对象会在下游 Object.entries() 处炸成
    // 难以定位的 "Cannot convert undefined or null to object"，这里直接给明确 TypeError
    const arr = Array.isArray(data) ? data : [data];
    arr.forEach((row, i) => assertRowObject(row, i, arr.length > 1 || Array.isArray(data)));
    // JSON / JSONB 列：字符串形式必须是合法 JSON（{bad json 这类会被 JSON.parse 拒绝）
    const schema = this._schemas[table];
    if (schema) {
      for (const row of arr) {
        for (const [f, def] of Object.entries(schema)) {
          if (def && def.jsonType && typeof row[f] === 'string') {
            try { JSON.parse(row[f]); }
            catch (e) { throw new Error(`Truncated incorrect object value: '${row[f]}'`); }
          }
        }
      }
    }
    // #303 契约：beforeInsert 钩子可返回改写后的数组；runHooks 把返回值原地
    // 写回 hookArgs[1]，这里必须读回写回后的数组再落库（此前局部 arr 仍指向
    // 原数组，改写结果被丢弃）。
    const hookArgs = [table, arr];
    if (!(await this._runHooks('beforeInsert', hookArgs))) return [];
    const rows = Array.isArray(hookArgs[1]) ? hookArgs[1] : arr;
    if (rows.length > 1) {
      await this._flush();
      let result;
      for (let i = 0; i < rows.length; i += this._flushThreshold) {
        const chunk = rows.slice(i, i + this._flushThreshold);
        const r = await this._insertBatch(table, chunk);
        if (r && r.error) throw new Error(r.error);
        if (!result) result = r;
      }
      this._emit('insert', { table, count: rows.length, ids: result });
      await this._runHooks('afterInsert', [table, rows, result]);
      return result;
    }
    // 落盘前先按 schema 归一化校验：环形 JSON、整数越界等错误必须在 insert() 当次抛出，
    // 与缓冲前的即时 flush 语义一致；归一化后的行随缓冲保存，批量 flush 不会二次破坏。
    let buffered = rows[0];
    if (schema) buffered = normalizeRowForRust(table, schema, rows[0]);
    // audit12 A/01：defer 前先做约束预校验——重复主键 / 唯一列 / 缺必填列必须在
    // insert 当次抛出，而不是拖到下一次 flush 才由 _insertBatch 检出
    //（纯 JS / NATIVE 都是即时拒绝）。
    this._validateInsertConstraints(table, [buffered]);
    // 缓冲中尚未落盘的行 jsql_find 查不到，用键集合补一层判重。
    this._trackBufferKeys(table, buffered);
    if (!this._buffer[table]) this._buffer[table] = [];
    this._buffer[table].push(buffered);
    this._bufferSize++;
    // audit13 B/02：显式主键行的 id 可直接回显；自增/无主键行的 seq 要落盘后才由
    // 核心分配，缓冲 deferred 期间拿不到生成键。
    const pk = this._pkOf(table);
    const explicitPk = pk && rows[0][pk] !== undefined && rows[0][pk] !== null;
    if (explicitPk) {
      const deferredId = [rows[0][pk]];
      this._emit('insert', { table, count: rows.length, ids: deferredId });
      await this._runHooks('afterInsert', [table, rows, deferredId]);
      return deferredId;
    }
    // audit11 C/05：单行写入先入缓冲，达到阈值再批量落盘；未达阈值时由 microtask
    // 合并一次 flush，读路径（find/findById/...）与 stop() 都会先 _flush 保证可见。
    if (this._bufferSize >= this._flushThreshold) {
      const flushed = await this._flush();
      const result = flushed && flushed[table] ? flushed[table] : null;
      this._emit('insert', { table, count: rows.length, ids: result });
      await this._runHooks('afterInsert', [table, rows, result]);
      return result;
    }
    // 并发场景：共享缓冲被首个 flush 排空后，其余调用按行序从批量 id 数组取回自己的主键。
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
      this._emit('insert', { table, count: rows.length, ids: result });
      await this._runHooks('afterInsert', [table, rows, result]);
      return result;
    });
  }

  async insertMany(table, data) {
    const arr = Array.isArray(data) ? data : [data];
    const ids = await this.insert(table, data);
    // A23-S12-09：与纯 JS Database.insertMany 对齐——回插入后的行对象数组。
    // 纯 JS 返回 prepared 行副本（入参键序 + 主键回填），绑定层按同一形状组装。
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
   * 列式写入（与 native_client.JSQL.insertColumns 同语义）：
   *   - 数值列：TypedArray（Int8/Uint8/Int16/Uint16/Int32/Uint32/Float32/Float64/BigInt64）
   *   - 字符串列：{ offsets: Uint32Array, data: Uint8Array|Buffer }，按 UTF-8 字节偏移切片
   * 无原生层时展开成行，走批量 insert 路径。
   */
  async insertColumns(table, columns, opts = {}) {
    if (!columns || typeof columns !== 'object') {
      throw new TypeError('insertColumns: columns must be an object');
    }
    const names = Object.keys(columns);
    if (names.length === 0) throw new TypeError('insertColumns: columns must not be empty');
    let rows = -1;
    for (const name of names) {
      const col = columns[name];
      if (ArrayBuffer.isView(col) && !(col instanceof DataView)) {
        if (rows === -1) rows = col.length;
        else if (col.length !== rows) throw new Error(`insertColumns: column '${name}' has ${col.length} rows, expected ${rows}`);
      } else if (col && col.offsets instanceof Uint32Array && ArrayBuffer.isView(col.data)) {
        const n = col.offsets.length - 1;
        if (n < 0) throw new Error(`insertColumns: column '${name}' has invalid offsets`);
        if (rows === -1) rows = n;
        else if (n !== rows) throw new Error(`insertColumns: column '${name}' has ${n} rows, expected ${rows}`);
      } else {
        throw new TypeError(`insertColumns: column '${name}' must be a TypedArray or { offsets, data }`);
      }
    }
    if (rows <= 0) return [];
    const out = new Array(rows);
    for (let i = 0; i < rows; i++) {
      const row = {};
      for (const name of names) {
        const col = columns[name];
        if (ArrayBuffer.isView(col) && !(col instanceof DataView)) {
          row[name] = col[i];
        } else {
          const a = col.offsets[i], b = col.offsets[i + 1];
          row[name] = Buffer.from(col.data.buffer, col.data.byteOffset, col.data.byteLength)
            .subarray(a, b).toString('utf8');
        }
      }
      out[i] = row;
    }
    return this.insertMany(table, out, opts);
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
    const r = safeJsonParse(wasmBindings.jsql_create_table(name, JSON.stringify(mapNativeSchema(schema))));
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
    const r = safeJsonParse(wasmBindings.jsql_add_column(table, name, JSON.stringify(mapped)));
    if (r && r.ok === false) throw new Error(r.error || 'add column failed');
    if (!this._schemas[table]) this._schemas[table] = {};
this._schemas[table][name] = normalizedDef;
    // 加了列，按 schema 缓存的还原计划失效（新列可能是 JSON / 整数）
    _restorePlanCache.delete(this._schemas[table]);
    this._emit('addColumn', { table, name, def: mapped });
    return r;
  }

  async dropTable(name) {
    await this._flush();
    if (!(await this._runHooks('beforeDropTable', [name]))) return null;
    const r = safeJsonParse(wasmBindings.jsql_drop_table(name));
    if (r && r.ok === false) throw tableViolationError(r.error, name);
    this._tableNames.delete(name);
    delete this._schemas[name];
    this._invalidateKeys(name);
    if (this._rowFields) this._rowFields.delete(name);
    this._emit('dropTable', { name });
    await this._runHooks('afterDropTable', [name]);
    return r;
  }

  async findById(table, id) {
    await this._flush();
    if (!(await this._runHooks('beforeFind', [table, { id }]))) return null;
    const r = this._findRawById(table, id);
    if (r && r.error) throw new Error(r.error);
    await this._runHooks('afterFind', [table, { id }, r]);
    const schema = this._schemas[table];
    if (schema && r && typeof r === 'object') {
      const row = restoreRow(r, schema);
      this._omitNullDefaults(table, [row]);
      return row;
    }
    return r;
  }

  async find(table, filter, opts = {}) {
    await this._flush();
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
      const raw = safeJsonParse(wasmBindings.jsql_find(table, bigintJson.stringify(coreFilter), 1e9, 0));
      if (raw && raw.error) throw new Error(raw.error);
      const restored = Array.isArray(raw) ? raw.map(row => restoreRow(row, schema)) : [];
      rows = applyFindOrder(restored.filter(row => matchRow(row, filter)), opts).slice(off, off + lim);
    } else {
      const filterStr = filter ? bigintJson.stringify(filter) : '';
      const r = safeJsonParse(wasmBindings.jsql_find(table, filterStr, lim, off));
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
    await this._flush();
    // S12-03：缺表必须与 find/insert 等对象 API 一样抛 ER_NO_SUCH_TABLE(1146)，
    // 不得把「表不存在」误报成空表 0 行。
    if (!this.hasTable(table)) throw createError('ER_NO_SUCH_TABLE', table);
    await this._runHooks('beforeCount', [table]);
    const r = parseInt(wasmBindings.jsql_count(table), 10);
    const n = isNaN(r) ? 0 : r;
    await this._runHooks('afterCount', [table, n]);
    return n;
  }

  /**
   * S12-06：与 NATIVE 客户端对称的聚合包装。核心已导出 jsql_aggregate，
   * 这里复用同一导出做 SUM/AVG/MIN/MAX/COUNT；旧二进制缺导出时返回 null。
   */
  async aggregate(table, op, field) {
    await this._flush();
    if (!this.hasTable(table)) throw createError('ER_NO_SUCH_TABLE', table);
    if (typeof wasmBindings.jsql_aggregate !== 'function') return null;
    const r = safeJsonParse(wasmBindings.jsql_aggregate(table, String(op).toUpperCase(), String(field)));
    if (r && r.error) throw new Error(r.error);
    return r;
  }

  /**
   * #717：WASM 绑定没有索引子系统，`CREATE INDEX` 此前直接抛「引擎不支持」，
   * 同一句 DDL 在 disk 成功、在 memory 失败，建索引脚本无法在两模式复用。
   *
   * 这里在会话内登记索引定义（表 / 列 / 名称），使 CREATE / DROP INDEX 的
   * DDL 口径与 disk 模式一致。注意：WASM 侧没有索引结构，查询仍走全表扫描
   * —— 这是**能力对齐**，不是性能加速承诺；需要索引加速请用 disk 目录模式。
   * UNIQUE 索引明确拒绝：避免用户误以为唯一约束在 memory 模式生效。
   */
  async createIndex(table, columns, opts = {}) {
    if (opts && opts.unique) {
      throw new Error(
        'CREATE UNIQUE INDEX is not supported by the memory (WASM) engine; ' +
        'unique constraints require the disk engine'
      );
    }
    const cols = Array.isArray(columns) ? columns.slice() : [columns];
    if (!this._indexDefs) this._indexDefs = new Map();
    const name = String((opts && opts.name) || cols.join('_'));
    this._indexDefs.set(name.toLowerCase(), { table, columns: cols, name });
    return { table, columns: cols, name };
  }

  /** #717：删除 createIndex 登记的会话内索引定义。 */
  async dropIndex(table, name) {
    if (!this._indexDefs) return { dropped: false };
    const lower = String(name).toLowerCase();
    if (this._indexDefs.has(lower)) {
      this._indexDefs.delete(lower);
      return { dropped: true };
    }
    // 兼容「索引名即列名」的用法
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
      await this._assertNoKeyConflict(table, id, data, seq);
      pairs.push([seq, schema ? normalizeRowForRust(table, schema, data) : data]);
    }
    if (!(await this._runHooks('beforeUpdate', [table, pairs]))) return;
    await this._flush();
    const r = safeJsonParse(wasmBindings.jsql_update_by_ids(table, bigintJson.stringify(pairs)));
    if (r && r.error) throw new Error(r.error);
    this._invalidateKeys(table);
    this._emit('update', { table, entries: pairs, result: r });
    await this._runHooks('afterUpdate', [table, pairs, r]);
    return r;
  }

  async removeByIds(table, ids) {
    if (!(await this._runHooks('beforeDelete', [table, ids]))) return;
    await this._flush();
    const seqs = ids.map(id => this._seqIdByPk(table, id)).filter(s => s !== null);
    const r = safeJsonParse(wasmBindings.jsql_remove_by_ids(table, JSON.stringify(seqs)));
    if (r && r.error) throw new Error(r.error);
    this._invalidateKeys(table);
    this._emit('delete', { table, ids: seqs, result: r });
    await this._runHooks('afterDelete', [table, ids, r]);
    return r;
  }

  async findByIds(table, ids) {
    await this._flush();
    if (!(await this._runHooks('beforeFind', [table, { ids }]))) return null;
    let r;
    if (this._pkOf(table)) {
      r = ids.map(id => this._findRawById(table, id)).filter(x => x !== null && !(x && x.error));
    } else {
      r = safeJsonParse(wasmBindings.jsql_find_by_ids(table, JSON.stringify(ids)));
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

  async updateById(table, id, data) {
    const hookArgs = [table, id, data];
    if (!(await this._runHooks('beforeUpdate', hookArgs))) return { ok: false, error: 'aborted' };
    data = hookArgs[2]; // 钩子返回的改写 data 回写（与纯 JS 路径对齐）
    await this._flush();
    const seq = this._seqIdByPk(table, id);
    // #658：与 Native / 纯 JS 引擎统一返回 { ok:false, error:'not found' }，
    // 不再返回 null —— 调用方读 r.ok 会直接崩。
    if (seq === null) return { ok: false, error: 'not found' };
    // 改主键 / UNIQUE 列前先查冲突。
    // 此前直接调 jsql_update_by_id，导致
    //   UPDATE t SET id = 1 WHERE id = 2   （t 已有 id=1）
    // 静默产生两行同主键 —— 主键索引只留一个，索引与实际行数组不一致。
    // MySQL / SQLite 都会报 UNIQUE constraint failed。
    await this._assertNoKeyConflict(table, id, data, seq);
    const schema = this._schemas[table];
    const payload = schema ? normalizeRowForRust(table, schema, data) : data;
    const r = safeJsonParse(wasmBindings.jsql_update_by_id(table, BigInt(seq), bigintJson.stringify(payload)));
    if (r && r.ok === false) throw new Error(r.error || 'update failed');
    this._invalidateKeys(table);
    this._emit('update', { table, id, data });
    await this._runHooks('afterUpdate', [table, id, data, r]);
    return r;
  }

  /**
   * 校验 UPDATE 后的主键 / UNIQUE 值不与其它行冲突。
   * 逐行比对（未建索引也正确）；值未变化时跳过。
   *
   * 6.5.5 性能修复（对齐 native_client.js 的 6.4.8 修复，那次漏了 wasm 侧）：
   *   旧写法无条件 `this.find(table, {}, {limit: 1e9})` 把整张表导出成 JSON，
   *   再逐字段 find/some。updateById 于是在 10 万行的表上要 ~590ms/次 ——
   *   比读整张表还贵，而它本来只需要定位一行。
   *     UPDATE t SET age = 30 WHERE id = 1   ← age 不是键，不可能冲突，却付了全表钱
   *
   * 新逻辑（性能从 O(表行数) 降回 O(1)）：
   *   1. 只筛出 pk + unique 列，且**确实出现在 updateData 里**的（touched）；
   *      一个都没碰 → 直接 return，整张表一个字都不读；
   *   2. 先用主键把**自己那一行**取回来（一条走 pk 的 find，limit 1，O(1)）。
   *      所有 touched 列的新值都和现值相同 → 值没变，同样直接 return
   *      （幂等更新不误报，也不再触发全表扫描）；
   *   3. 真的动了键，才退化成整表扫描逐字段比对（正确性优先）。
   */
  async _assertNoKeyConflict(table, id, data, selfSeq) {
    const schema = this._schemas[table];
    if (!schema) return;
    const fields = Object.keys(schema).filter(f => schema[f] && (schema[f].primaryKey || schema[f].unique));
    if (!fields.length) return;
    // 只在**确实要改主键 / UNIQUE 列**时才做冲突检查。
    const touched = fields.filter(f => Object.prototype.hasOwnProperty.call(data, f));
    if (!touched.length) return;

    // 自己那一行：走主键的 find(limit 1)，不整表导出。
    let self = null;
    try {
      const pk = this._pkOf(table);
      if (pk) {
        const one = await this.find(table, { [pk]: this._coercePkId(table, id) }, { limit: 1, offset: 0 });
        self = Array.isArray(one) ? (one[0] || null) : null;
      }
    } catch (_) {
      self = null;   // 取不到就走下面的全量比对
    }
    // 所有 touched 列的值都没变 → 幂等更新，不可能产生新冲突，无需扫表。
    if (self && touched.every(f => self[f] === data[f])) return;

    let rows;
    try {
      rows = await this.find(table, {}, { limit: 1e9, offset: 0 });
    } catch (_) {
      return;   // 读不到就不拦，交给底层报错
    }
    if (!Array.isArray(rows)) return;
    // 把自己那一行找出来并从比对中排除。注意：self 来自上一次 find，
    // 与 rows 里的对象不是同一个引用，所以必须按 id 重新定位，不能直接 r !== self。
    const selfRow = self || rows.find(r => r && String(r.id) === String(id)) || null;
    for (const f of fields) {
      if (!Object.prototype.hasOwnProperty.call(data, f)) continue;
      const nv = data[f];
      if (selfRow && selfRow[f] === nv) continue;       // 值没变
      if (rows.some(r => r && r !== selfRow && r[f] === nv)) {
        const e = new Error(`Duplicate entry '${nv}' for key '${f}'`);
        e.code = 'ER_DUP_ENTRY';
        e.errno = 1062;
        throw e;
      }
    }
  }

  async removeById(table, id) {
    if (!(await this._runHooks('beforeDelete', [table, id]))) return { ok: false, error: 'aborted' };
    await this._flush();
    const seq = this._seqIdByPk(table, id);
    if (seq === null) return { ok: false, error: 'not found' };
    const r = safeJsonParse(wasmBindings.jsql_remove_by_id(table, BigInt(seq)));
    if (r && r.ok === false) throw new Error(r.error || 'remove failed');
    this._invalidateKeys(table);
    this._emit('delete', { table, id });
    await this._runHooks('afterDelete', [table, id, r]);
    return r;
  }

  async beginTx() {
    // S12-01：与纯 JS Database.beginTx 守卫对齐——已有活动事务时再开启必须抛
    // ER_TRANSACTION_ACTIVE(1568)，不得覆写外层 _txId 遗弃外层事务快照。
    if (this._txId !== undefined) throw createError('ER_TRANSACTION_ACTIVE');
    await this._flush();
    const r = safeJsonParse(wasmBindings.jsql_begin_tx());
    if (r && r.ok === false) throw new Error(r.error || 'begin transaction failed');
    this._txId = r.txId;
    return r.txId;
  }

  async commitTx(txId) {
    const r = safeJsonParse(wasmBindings.jsql_commit_tx(String(txId)));
    if (r && r.ok === false) throw new Error(r.error || 'commit transaction failed');
    return true;
  }

  async rollbackTx(txId) {
    const r = safeJsonParse(wasmBindings.jsql_rollback_tx(String(txId)));
    if (r && r.ok === false) throw new Error(r.error || 'rollback transaction failed');
    return true;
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
    // 提交前先把事务期间滞留缓冲的行落到绑定层，再统一提交。
    await this._flush();
    const r = await this.commitTx(this._txId);
    this._txId = undefined;
    return r;
  }

  async rollback() {
    if (this._txId === undefined) throw createError('ER_NO_TRANSACTION');
    // 回滚：丢弃事务期间滞留在缓冲、尚未落绑定层的行；否则后续 count/find
    // 的先 flush 会把已回滚行重新写回绑定层，造成回滚未生效。
    this._buffer = {};
    this._bufferSize = 0;
    const r = await this.rollbackTx(this._txId);
    this._txId = undefined;
    return r;
  }

  // 与 Database / NativeJSQL 保持同步契约（返回布尔/数组，而非 Promise）：
  // lib/sql.js 的 SHOW TABLES 会直接对 getTables() 结果调用 .map()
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
    await this._flush();
    await this._runHooks('onStop', []);
    this._emit('stop', {});
  }
}

applyObjectApi(JSQL.prototype);

module.exports = { JSQL };
