// © Vexify 2026 All Rights Reserved.
/**
 * 绑定层（WASM / NATIVE）对象 API 过滤谓词的共享实现。
 *
 * 原生核心只把顶层键当作字段名解析，不识别 `$or` / `$and` / `$nor` 等
 * 逻辑组合算子（静默返回空集）。当过滤器携带顶层逻辑算子时，绑定层先把
 * 不含逻辑算子的字段条件交给核心收窄候选集，再在 JS 侧用本模块按纯 JS
 * 引擎（lib/table.js `_matchRow` / `_matchOperator`）的同一语义复匹配。
 *
 * 未识别的字段级算子不在此拦截（返回 true）：这些算子核心路径已处理，
 * 复匹配阶段误杀的风险高于漏判。
 */
const {
  valuesEqual, arrayIncludesValue, orAnyElement, anyElementRange,
} = require('./objectid');

const LOGICAL_KEYS = ['$or', '$and', '$nor'];

// 原生核心（Rust table.rs parse_op）识别的字段级算子。其余算子核心落
// `Cond::Never`，必须整条件交 JS 侧 matchRow 复匹配，不能直接送核心。
const CORE_OPS = new Set([
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin',
  '$between', '$exists', '$like', '$regex',
]);

// audit13 B/01：`$not` 既是顶层逻辑算子（{ $not: {...} }），也可出现在字段级
// 条件内（{ age: { $not: { $eq: 17 } } }）。递归扫描条件对象，确认是否携带 `$not`。
function _conditionHasNot(condition) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false;
  for (const [k, v] of Object.entries(condition)) {
    if (k === '$not') return true;
    if (v && typeof v === 'object' && _conditionHasNot(v)) return true;
  }
  return false;
}

function hasLogicalOperator(filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return false;
  return Object.keys(filter).some(k =>
    LOGICAL_KEYS.includes(k) || k === '$not' || _conditionHasNot(filter[k]));
}

/** 顶层字段条件值为 undefined 的字段（{ id: undefined }）。 */
function hasUndefinedField(filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return false;
  return Object.values(filter).some(v => v === undefined);
}

/**
 * 剔除值为 undefined 的字段条件：核心序列化会丢弃 undefined 键并把剩下的
 * 空对象当成「无约束」，导致整表误命中；交给 JS 复匹配路径判定为不命中。
 */
function stripUndefinedFields(filter) {
  const out = {};
  for (const [k, v] of Object.entries(filter || {})) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

// 从字段级条件里剥离 `$not` 算子，得到可交给原生核心收窄候选的条件；
// `$not` 取反语义由 JS 侧 matchRow 复匹配负责。
function _stripNotFromCondition(condition) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)
      || condition instanceof RegExp) return condition;
  const out = {};
  for (const [k, v] of Object.entries(condition)) {
    if (k === '$not') continue;
    out[k] = _stripNotFromCondition(v);
  }
  return out;
}

function resolvePath(row, field) {
  if (row === null || row === undefined) return undefined;
  if (field.includes('.') && !field.startsWith('$')) {
    let value = row;
    for (const part of field.split('.')) {
      if (value === null || value === undefined) return undefined;
      value = value[part];
    }
    return value;
  }
  return row[field];
}

function matchOperator(value, op, target) {
  switch (op) {
    case '$eq': return orAnyElement(value, el => valuesEqual(el, target));
    case '$ne': return !orAnyElement(value, el => valuesEqual(el, target));
    case '$gt': return anyElementRange(value, el => el > target);
    case '$gte': return anyElementRange(value, el => el >= target);
    case '$lt': return anyElementRange(value, el => el < target);
    case '$lte': return anyElementRange(value, el => el <= target);
    case '$in': return Array.isArray(target) && orAnyElement(value, el => arrayIncludesValue(target, el));
    case '$nin': return Array.isArray(target) && !orAnyElement(value, el => arrayIncludesValue(target, el));
    case '$between': return Array.isArray(target) && target.length === 2
      && anyElementRange(value, el => el >= target[0] && el <= target[1]);
    case '$like':
      if (typeof value !== 'string' || typeof target !== 'string') return false;
      return new RegExp('^' + target
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/%/g, '.*')
        .replace(/_/g, '.') + '$', 'i').test(value);
    case '$regex': {
      if (typeof target !== 'string') return false;
      return orAnyElement(value, el => {
        try { return new RegExp(target).test(String(el)); } catch (_) { return false; }
      });
    }
    case '$exists': return target ? value !== undefined : value === undefined;
    case '$isNull': return target ? value === null || value === undefined : value !== null && value !== undefined;
    case '$contains': return Array.isArray(value) && value.some(el => valuesEqual(el, target));
    case '$type': return target === 'array' ? Array.isArray(value) : typeof value === target;
    case '$size': return Array.isArray(value) && value.length === target;
    case '$all': return Array.isArray(target) && target.length > 0
      && target.every(t => orAnyElement(value, el => valuesEqual(el, t)));
    case '$not': return !matchRow({ _val: value }, { _val: target });
    case '$startsWith': return typeof value === 'string' && value.startsWith(target);
    case '$endsWith': return typeof value === 'string' && value.endsWith(target);
    default: return true;
  }
}

function matchRow(row, query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return true;
  for (const [field, condition] of Object.entries(query)) {
    if (field === '$or') {
      if (!Array.isArray(condition) || !condition.some(sub => matchRow(row, sub))) return false;
      continue;
    }
    if (field === '$and') {
      if (!Array.isArray(condition) || !condition.every(sub => matchRow(row, sub))) return false;
      continue;
    }
    if (field === '$nor') {
      if (!Array.isArray(condition) || condition.some(sub => matchRow(row, sub))) return false;
      continue;
    }
    if (field === '$not') {
      if (matchRow(row, condition)) return false;
      continue;
    }

    const value = resolvePath(row, field);
    if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)
        && !(condition instanceof RegExp)) {
      const keys = Object.keys(condition);
      const isOperator = keys.length > 0 && keys.every(k => k.startsWith('$'));
      if (isOperator) {
        for (const [op, target] of Object.entries(condition)) {
          if (!matchOperator(value, op, target)) return false;
        }
      } else if (value !== null && typeof value === 'object') {
        if (!matchRow(value, condition)) return false;
      } else {
        return false;
      }
    } else if (!orAnyElement(value, el => valuesEqual(el, condition))) {
      return false;
    }
  }
  return true;
}

/** 条件是否含核心不理解的算子 / 嵌套对象等值 / 点路径（须 JS 侧复匹配）。 */
function _isJsOnlyCondition(condition) {
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)
      || condition instanceof RegExp) return false;
  const keys = Object.keys(condition);
  if (keys.length === 0) return false;
  const allOps = keys.every(k => k.startsWith('$'));
  if (!allOps) return true;   // 嵌套对象等值：核心只对标量 FieldValue 做 Eq
  return keys.some(k => !CORE_OPS.has(k));
}

/** 过滤器是否携带核心无法解析、必须交 JS 复匹配的字段条件。 */
function hasJsOnlyOperator(filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return false;
  for (const [field, condition] of Object.entries(filter)) {
    if (LOGICAL_KEYS.includes(field) || field === '$not') continue;
    if (field.includes('.') && !field.startsWith('$')) return true;
    if (_isJsOnlyCondition(condition)) return true;
  }
  return false;
}

/** 从过滤器中剥离核心不理解的算子/字段，只保留可交给核心收窄候选的条件。 */
function stripUnsupported(filter) {
  const out = {};
  for (const [field, condition] of Object.entries(filter || {})) {
    if (LOGICAL_KEYS.includes(field) || field === '$not'
        || (field.includes('.') && !field.startsWith('$'))) continue;
    if (condition === null || typeof condition !== 'object' || Array.isArray(condition)
        || condition instanceof RegExp) {
      out[field] = condition;
      continue;
    }
    const keys = Object.keys(condition);
    const allOps = keys.length > 0 && keys.every(k => k.startsWith('$'));
    if (!allOps) continue;   // 嵌套对象等值 → 整字段交 JS
    const kept = {};
    for (const [op, target] of Object.entries(condition)) {
      if (CORE_OPS.has(op)) kept[op] = target;
    }
    if (Object.keys(kept).length) out[field] = kept;
  }
  return out;
}

/**
 * 解析 find() 的排序选项为 [{ field, dir }]。支持 `sort`（nedb 风格）与
 * `orderBy`（+ `order` 方向）。与 lib/database.js `_normalizeFindOrder` 同口径。
 */
function normalizeFindOrder(opts) {
  const order = [];
  const push = (field, dir) => {
    if (!field || typeof field !== 'string') return;
    const d = String(dir || '').toLowerCase() === 'desc' ? 'desc' : 'asc';
    order.push({ field, dir: d });
  };
  if (opts && opts.sort && typeof opts.sort === 'object' && !Array.isArray(opts.sort)) {
    for (const [k, v] of Object.entries(opts.sort)) push(k, v < 0 ? 'desc' : 'asc');
  }
  if (opts && opts.orderBy != null) {
    const dir = opts.order;
    if (Array.isArray(opts.orderBy)) opts.orderBy.forEach(f => push(f, dir));
    else push(opts.orderBy, dir);
  }
  return order;
}

/** 按解析出的排序键排序（NULL：ASC 最前、DESC 最后，对齐 SQL ORDER BY）。 */
function applyFindOrder(rows, opts) {
  const order = normalizeFindOrder(opts);
  if (order.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const { field, dir } of order) {
      const va = a[field];
      const vb = b[field];
      const aNull = va === null || va === undefined;
      const bNull = vb === null || vb === undefined;
      if (aNull && bNull) continue;
      if (aNull) return dir === 'asc' ? -1 : 1;
      if (bNull) return dir === 'asc' ? 1 : -1;
      if (va < vb) return dir === 'asc' ? -1 : 1;
      if (va > vb) return dir === 'asc' ? 1 : -1;
      if (va === vb) continue;
    }
    return 0;
  });
}

/** 去掉顶层逻辑算子，得到可交给原生核心的字段条件过滤器。 */
function stripLogical(filter) {
  const out = {};
  for (const [k, v] of Object.entries(filter || {})) {
    if (LOGICAL_KEYS.includes(k) || k === '$not') continue;
    const stripped = _stripNotFromCondition(v);
    // 条件剥光 `$not` 后为空对象（如 { age: { $not: {...} } }）：不要再把
    // 空条件交给核心，避免核心按空对象误判为永不命中；整字段交 JS 侧复匹配。
    if (stripped && typeof stripped === 'object' && !Array.isArray(stripped)
        && !(stripped instanceof RegExp) && Object.keys(stripped).length === 0) continue;
    out[k] = stripped;
  }
  return out;
}

module.exports = {
  hasLogicalOperator, hasJsOnlyOperator, matchRow, stripLogical, stripUnsupported,
  normalizeFindOrder, applyFindOrder, hasUndefinedField, stripUndefinedFields,
};
