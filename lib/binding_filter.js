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

module.exports = { hasLogicalOperator, matchRow, stripLogical, hasUndefinedField, stripUndefinedFields };
