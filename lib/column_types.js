'use strict';
/**
 * 列类型词汇表与 DDL 校验共享口径。
 *
 * 纯 JS 引擎（Table）与 WASM / NATIVE 绑定层在 createTable 时对列类型做
 * 同一套识别：核心（Rust 枚举）只接受 integer / bigint / float / string /
 * boolean，其余为别名（见 wasm_client / native_client 的 NATIVE_TYPE_MAP）。
 * 未声明类型的列按 string 默认处理，不拦截。
 */

const KNOWN_COLUMN_TYPES = new Set([
  // 整数（核心 integer / bigint 及 SQL/PG 别名）
  'integer', 'int', 'bigint', 'tinyint', 'smallint', 'mediumint',
  'int2', 'int4', 'int8', 'serial', 'bigserial', 'year', 'bit',
  // 浮点 / 定点
  'float', 'double', 'number', 'numeric', 'decimal', 'real', 'float4', 'float8',
  // 字符串 / 文本（核心 string 及别名）
  'string', 'text', 'varchar', 'char', 'tinytext', 'mediumtext', 'longtext',
  'bytea', 'uuid', 'jsonb', 'xml', 'inet', 'cidr', 'money', 'point', 'interval', 'enum',
  // 布尔
  'boolean', 'bool',
  // 日期时间
  'date', 'datetime', 'timestamp', 'timestamptz', 'time',
  // 结构化 / 二进制 / 专有
  'json', 'array', 'object', 'vector', 'blob', 'tinyblob', 'mediumblob', 'longblob',
  'varbinary', 'binary', 'any',
]);

/** 从列定义（对象 / 简写字符串）取出归一后的类型名；缺省返回空串。 */
function columnTypeOf(def) {
  if (def && typeof def === 'object') {
    if (def.type === undefined || def.type === null) return '';
    return String(def.type).trim().toLowerCase();
  }
  if (typeof def === 'string') {
    const m = def.trim().match(/^([a-zA-Z_]+)/);
    return m ? m[1].toLowerCase() : '';
  }
  return '';
}

/** 列类型是否在三引擎一致接受的词汇表内；未声明类型视为默认 string。 */
function isKnownColumnType(def) {
  const t = columnTypeOf(def);
  if (t === '') return true;
  return KNOWN_COLUMN_TYPES.has(t);
}

module.exports = { KNOWN_COLUMN_TYPES, columnTypeOf, isKnownColumnType };
