// © Vexify 2026 All Rights Reserved.
/**
 * MySQL 协议服务端 — TCP 3306
 * 实现 MySQL 握手/认证/命令循环，任何 mysql/mysql2 客户端可直接连接。
 */

const net = require('net');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { executeSQL, parseSQL, splitStatements, applyParams, assertDclUnsupported } = require('./sql');
const { createError } = require('./errors');
const Database = require('./database');

/**
 * 词法扫描 SQL，将字符串字面量和注释中的字符替换为空格（保持长度不变）。
 * 这样在替换时可以通过检查对应位置是否为空格来判断是否在字符串/注释中。
 */
function _maskStringsAndComments(sql) {
  const chars = sql.split('');
  let i = 0;
  while (i < chars.length) {
    const c = chars[i];
    // 单引号字符串
    if (c === "'") {
      i++;
      while (i < chars.length && chars[i] !== "'") {
        if (chars[i] === '\\' && i + 1 < chars.length) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
        } else {
          chars[i] = ' ';
          i++;
        }
      }
      if (i < chars.length) i++; // skip closing quote
      continue;
    }
    // 双引号字符串
    if (c === '"') {
      i++;
      while (i < chars.length && chars[i] !== '"') {
        if (chars[i] === '\\' && i + 1 < chars.length) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
        } else {
          chars[i] = ' ';
          i++;
        }
      }
      if (i < chars.length) i++; // skip closing quote
      continue;
    }
    // 单行注释 --
    if (c === '-' && chars[i + 1] === '-') {
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }
    // 多行注释 /* */
    if (c === '/' && chars[i + 1] === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        chars[i] = ' ';
        i++;
      }
      if (i < chars.length) {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    i++;
  }
  return chars.join('');
}

const SERVER_VERSION = '8.0.0-jsql-neo';
const CLIENT_PROTOCOL_41 = 0x00000001 << 9;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
// CLIENT_LONG_PASSWORD 已废弃但保留协议兼容性（客户端可能发送此标志）
const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_MULTI_STATEMENTS = 0x00010000;
const CLIENT_MULTI_RESULTS = 0x00020000;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_DEPRECATE_EOF = 0x01000000;
const CLIENT_SSL = 0x00000800; // #425
const UNIQUE_KEY_FLAG = 0x0004; // #490
const BLOB_FLAG = 0x0010; // #491
const BINARY_FLAG = 0x0080; // 二进制列（VARBINARY/BINARY）
const ENUM_FLAG = 0x0100; // audit15 D-01：ENUM 列标志位
const SERVER_STATUS_AUTOCOMMIT = 0x0002;
const SERVER_STATUS_IN_TRANS = 0x0001; // #372
const SERVER_MORE_RESULTS_EXISTS = 0x0008;
const CHARSET_UTF8 = 0x2d;   // #212: 45 = utf8mb4_general_ci（33 是 utf8mb3/cesu8）
const CHARSET_LATIN1 = 0x08; // latin1_swedish_ci
const CHARSET_BINARY = 0x3f; // 63 = binary：驱动据此把列值按原始字节（Buffer）解析
const PARAM_UNSIGNED_FLAG = 0x0020; // COM_STMT_EXECUTE 参数块 flags 高字节无符号位

// 会话字符集名 → 列定义通告的 collation/charsetNr（#393）
function charsetNrByName(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'latin1') return CHARSET_LATIN1;
  return CHARSET_UTF8;
}

const MYSQL_TYPE_TINY = 1, MYSQL_TYPE_SHORT = 2, MYSQL_TYPE_LONG = 3,
  MYSQL_TYPE_FLOAT = 4, MYSQL_TYPE_DOUBLE = 5, MYSQL_TYPE_TIMESTAMP = 7,
  MYSQL_TYPE_LONGLONG = 8, MYSQL_TYPE_INT24 = 9, MYSQL_TYPE_DATE = 10,
  MYSQL_TYPE_YEAR = 13, MYSQL_TYPE_NEWDATE = 14, MYSQL_TYPE_DATETIME = 12,
  MYSQL_TYPE_STRING = 254, MYSQL_TYPE_VAR_STRING = 253,
  MYSQL_TYPE_BLOB = 252, MYSQL_TYPE_JSON = 245, MYSQL_TYPE_NULL = 6,
  MYSQL_TYPE_TIME = 11, MYSQL_TYPE_BIT = 16,
  MYSQL_TYPE_NEWDECIMAL = 246;

// audit11 A/09：这些语句类型对只读账号拒绝执行
const MYSQL_WRITE_STMT_TYPES = new Set([
  'insert', 'update', 'delete', 'replace', 'createTable', 'dropTable', 'alterTable',
  'createIndex', 'dropIndex', 'truncate', 'createView', 'dropView',
  'createDatabase', 'dropDatabase', 'grant', 'revoke', 'renameTable'
]);

function encodeLenenc(value) {
  if (value === null || value === undefined) return Buffer.from([0xfb]);
  // audit12 C/02：保留 BigInt / 数字字符串的 64 位精度；先转 Number 会在 >2^53 时低位舍入
  let big;
  if (typeof value === 'bigint') big = value;
  else if (typeof value === 'number') big = BigInt(Math.trunc(value));
  else if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value)) big = BigInt(value.trim());
  else big = 0n; // 非数值（如字符串主键）不能进入长度编码路径，按 0 兜底，避免裸 BigInt() SyntaxError
  if (big < 0n) big = 0n;
  if (big < 0xfb) return Buffer.from([Number(big)]);
  if (big <= 0xffffn) {
    const b = Buffer.alloc(3);
    b[0] = 0xfc; b.writeUInt16LE(Number(big), 1);
    return b;
  }
  if (big <= 0xffffffn) {
    const b = Buffer.alloc(4);
    b[0] = 0xfd; b.writeUIntLE(Number(big), 1, 3);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = 0xfe;
  // audit12 C/02：8 字节分支必须先拆低/高 32 位；整值写进低 32 位槽位会抛 RangeError
  b.writeUInt32LE(Number(big & 0xffffffffn), 1);
  b.writeUInt32LE(Number(big >> 32n), 5);
  return b;
}

function encodeLenencString(str) {
  const buf = Buffer.from(String(str), 'utf8');
  return Buffer.concat([encodeLenenc(buf.length), buf]);
}

// 把 insertId 归一为无符号 64 位序号；非数值（字符串主键等）兜底 0。
function sanitizeInsertId(value) {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'bigint') return value < 0n ? 0n : value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const b = BigInt(Math.trunc(value));
    return b < 0n ? 0n : b;
  }
  if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value)) {
    try { const b = BigInt(value.trim()); return b < 0n ? 0n : b; } catch (_) { return 0n; }
  }
  return 0n;
}

// OK 包 insertId：仅回传服务端 AUTO_INCREMENT 自动分配的序号；
// 客户端显式给自增列赋值时不刷新 last_insert_id，回传 0。
function okPacketInsertId(r) {
  if (r && r.type === 'insert' && r.autoIncrementGenerated === false) return 0n;
  return sanitizeInsertId(r && r.insertId);
}

// 原始字节版 lenenc 串：BLOB 二进制列必须按字节下发，不能走 UTF-8 编码
// （否则 0xff 会被编成 c3bf，往返即损坏）。
function encodeLenencBuffer(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  return Buffer.concat([encodeLenenc(raw.length), raw]);
}

function encodeLenencBytes(buf) {
  return Buffer.concat([encodeLenenc(buf.length), buf]);
}

// audit21 S4-03：把 SQL LIKE 模式（% 多字符、_ 单字符）转成大小写不敏感正则。
function likeToRegex(pattern) {
  const esc = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc.replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
}

// audit21 S4-05：OK 包 AUTOCOMMIT 状态位必须反映会话当前 autocommit 模式，
// 关闭后（sysvars.autocommit=0/off/false）清除该位，不再恒置位。
function autocommitStatusBit(session) {
  const ac = session && session.sysvars ? session.sysvars.autocommit : undefined;
  if (ac == null) return SERVER_STATUS_AUTOCOMMIT;
  const v = String(ac).toLowerCase();
  const off = Number(ac) === 0 || v === '0' || v === 'off' || v === 'false';
  return off ? 0 : SERVER_STATUS_AUTOCOMMIT;
}

// R18-D5：BINARY/VARBINARY 引擎内保存为 latin1 字节串（X'..'/Buffer 参数），
// 普通 Unicode 字符串才按 UTF-8 编码；输出必须按原始字节回传，不能二次 UTF-8 转码。
function binaryRawValueToBuffer(v) {
  if (Buffer.isBuffer(v)) return v;
  if (v && v.bytes && Buffer.isBuffer(v.bytes)) return v.bytes;
  const s = String(v);
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) return Buffer.from(s, 'utf8');
  }
  return Buffer.from(s, 'latin1');
}

function parseLenenc(buf, offset) {
  const first = buf[offset];
  if (first < 0xfb) return { value: first, size: 1 };
  if (first === 0xfb) return { value: null, size: 1 };
  if (first === 0xfc) return { value: buf.readUInt16LE(offset + 1), size: 3 };
  if (first === 0xfd) return { value: buf.readUIntLE(offset + 1, 3), size: 4 };
  // 0xfe: 8-byte int64
  if (first === 0xfe) {
    const low = buf.readUInt32LE(offset + 1);
    const high = buf.readUInt32LE(offset + 5);
    return { value: low + high * 4294967296, size: 9 };
  }
  return { value: buf.readUInt32LE(offset + 1), size: 5 };
}

function readLenenc(buf, offset) {
  const { value, size } = parseLenenc(buf, offset);
  if (value === null) return { value: null, off: offset + size };
  const str = buf.slice(offset + size, offset + size + value).toString('utf8');
  return { value: str, off: offset + size + value };
}

// BLOB 类绑定参数必须保留原始字节：按 UTF-8 解码会把非法字节替换成 U+FFFD，
// 二进制落库损坏（audit14 A/06）。文本/十进制仍走 readLenenc 的字符串口径。
function readLenencRaw(buf, offset) {
  const { value, size } = parseLenenc(buf, offset);
  if (value === null) return { value: null, off: offset + size };
  const bytes = Buffer.from(buf.slice(offset + size, offset + size + value));
  return { value: bytes, off: offset + size + value };
}

class PacketBuilder {
  constructor() {
    this.bufs = [];
  }
  byte(v) { this.bufs.push(Buffer.from([v & 0xff])); return this; }
  int16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); this.bufs.push(b); return this; }
  int32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.bufs.push(b); return this; }
  raw(buf) { this.bufs.push(buf); return this; }
  string(str) { this.bufs.push(Buffer.from(str, 'utf8')); return this; }
  nul(str) { this.bufs.push(Buffer.concat([Buffer.from(String(str), 'utf8'), Buffer.from([0])])); return this; }
  bytes(list) { this.bufs.push(Buffer.from(list)); return this; }
  build() { return Buffer.concat(this.bufs); }
}

function handshakePacket(connectionId, seed) {
  const b = new PacketBuilder();
  b.byte(10);
  b.nul(SERVER_VERSION);
  b.int32(connectionId);
  b.bytes(seed.slice(0, 8));
  b.byte(0);
  const caps = CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH | CLIENT_CONNECT_WITH_DB | CLIENT_LONG_PASSWORD | CLIENT_TRANSACTIONS | CLIENT_MULTI_STATEMENTS | CLIENT_MULTI_RESULTS | CLIENT_LONG_FLAG;
  b.int16(caps & 0xffff);
  b.byte(CHARSET_UTF8);
  b.int16(SERVER_STATUS_AUTOCOMMIT);
  b.int16((caps >>> 16) & 0xffff);
  b.byte(21);
  b.bytes([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  b.bytes(seed.slice(8, 20));
  b.byte(0);
  b.nul('mysql_native_password');
  return b.build();
}

/**
 * 生成握手 seed：使用可打印 ASCII（33-126），避开 0x00。
 * 老客户端按 C 字符串读取 seed，若含 \0 会提前截断导致握手失败/断连。
 */
function genSeed(len = 20) {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    out[i] = 33 + Math.floor(Math.random() * 94);
  }
  return out;
}

function okPacket(affectedRows = 0, insertId = 0, status = SERVER_STATUS_AUTOCOMMIT, info = '', warnings = 0) {  const b = new PacketBuilder();
  b.byte(0x00);
  b.raw(encodeLenenc(affectedRows));
  b.raw(encodeLenenc(insertId));
  b.int16(status);
  b.int16(warnings);
  // audit12 D/08：OK 包尾部携带 mysql_info（Rows matched / Changed / Warnings），
  // 驱动据此解析 changedRows；未协商 SESSION_TRACK 时 info 为包尾 EOF 字符串
  if (info) b.string(info);
  return b.build();
}

function eofPacket(status = SERVER_STATUS_AUTOCOMMIT) {
  const b = new PacketBuilder();
  b.byte(0xfe);
  b.int16(0);
  b.int16(status);
  return b.build();
}

function mysqlSqlState(errno) {
  return ({
    1048: '23000', 1050: '42S01', 1054: '42S22', 1060: '42S21', 1062: '23000',
    1364: '23000',
    1047: '08S01',
    1064: '42000', 1065: '42000', 1102: '42000', 1136: '21S01', 1146: '42S02',
    1264: '22003', 1406: '22001', 3819: 'HY000',
    1452: '23000', 1451: '23000',
    1235: '0A000',
  })[errno] || 'HY000';
}

// 引擎异常 message 自带 `ER_XXX:` 内部标识符前缀；对外错误包只保留面向用户的描述文本。
function cleanErrorMessage(message) {
  return String(message == null ? '' : message).replace(/^ER_[A-Z0-9_]+:\s*/, '');
}

function errPacket(errno, message, sqlState) {
  if (!sqlState) sqlState = mysqlSqlState(errno);
  const b = new PacketBuilder();
  b.byte(0xff);
  b.int16(errno);
  b.byte(0x23);
  b.string(sqlState);
  b.string(cleanErrorMessage(message).slice(0, 200));
  return b.build();
}

// 预处理参数绑定错误：COM_STMT_EXECUTE 帧参数个数/长度与 numParams 不符时，
// 回 MySQL 1210 ER_WRONG_ARGUMENTS（HY000），不把二进制帧越界读成 JS RangeError 兜底 1105。
function stmtParamError(message) {
  const err = new Error(message);
  err.code = 1210;
  err.sqlState = 'HY000';
  return err;
}

// audit13 F/07：握手前/超限拒绝时，组一条带 4 字节包头的 ERR 包（序号 0），
// 让客户端在协议层拿到明确 errno（1040 Too many connections），而不是只见连接被掐断。
function rejectConnectionPacket(errno, message, sqlState) {
  const payload = errPacket(errno, message, sqlState);
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = 0;
  return Buffer.concat([header, payload]);
}

// 内部 ER_ 标识符 → MySQL errno（字符串 code 与消息前缀两路共用）。
const MYSQL_ERRNO_BY_CODE = {
  ER_DUP_ENTRY: 1062,
  ER_DUP_FIELDNAME: 1060,
  ER_NO_SUCH_TABLE: 1146,
  ER_TABLE_EXISTS: 1050,
  ER_TABLE_EXISTS_ERROR: 1050,
  ER_PARSE_ERROR: 1064,
  ER_BAD_FIELD_ERROR: 1054,
  ER_BAD_NULL_ERROR: 1048,
  ER_ACCESS_DENIED_ERROR: 1045,
  ER_DBACCESS_DENIED_ERROR: 1044,
  ER_BAD_DB_ERROR: 1049,
  ER_WRONG_DB_NAME: 1102,
  ER_WRONG_TABLE_NAME: 1103,
  ER_WRONG_COLUMN_NAME: 1166,
  ER_DATA_TOO_LONG: 1406,
  ER_OUT_OF_RANGE: 1264,
  ER_WARN_DATA_TRUNCATED: 1265,
  ER_VECTOR_DIMENSION: 1292,
  ER_VECTOR_INVALID: 1292,
  ER_VECTOR_METRIC: 1292,
  ER_VECTOR_K: 1292,
  ER_CHECK_CONSTRAINT: 3819,
  ER_NO_DEFAULT_FOR_FIELD: 1364,
  ER_CANT_DROP_FIELD_OR_KEY: 1091,
  ER_CANT_DROP_DATABASE: 1008,
  ER_EMPTY_QUERY: 1065,
  ER_UNKNOWN_TABLE: 1109,
  ER_NON_UNIQ_ERROR: 1052,
  ER_WRONG_FIELD_WITH_GROUP: 1055,
  ER_WRONG_VALUE_COUNT_ON_ROW: 1136,
  ER_MISSING_TABLE: 1052,
  ER_SP_DOES_NOT_EXIST: 1305,
  ER_NOT_SUPPORTED: 1235,
  ER_NOT_SUPPORTED_YET: 1235,
  ER_LOCK_DEADLOCK: 1213,
  ER_LOCK_WAIT_TIMEOUT: 1205,
  ER_UNKNOWN_COM_ERROR: 1047,
  ER_UNKNOWN_ERROR: 1105,
  ER_MULTI_STATEMENTS_DISABLED: 1172,
};

function toMysqlErrno(e) {
  if (e && typeof e.code === 'number') return e.code;
  if (e && typeof e.code === 'string' && MYSQL_ERRNO_BY_CODE[e.code]) {
    return MYSQL_ERRNO_BY_CODE[e.code];
  }
  const m = e && e.message ? String(e.message).match(/^(ER_[A-Z_]+)/) : null;
  // 引擎异常可能只有 message 没有 ER_ 前缀，补常见回退映射（#274）
  const text = String((e && e.message) || '');
  if (!m) {
    if (/no such table|table .*(doesn't|does not) exist/i.test(text)) return 1146;
    if (/no such column|unknown column/i.test(text)) return 1054;
    if (/duplicate column name/i.test(text)) return 1060;
    if (/duplicate entry|unique constraint/i.test(text)) return 1062;
    if (/cannot be null|not null constraint/i.test(text)) return 1048;
    if (/syntax error|unexpected token|expected /i.test(text)) return 1064;
  }
  if (m && MYSQL_ERRNO_BY_CODE[m[1]]) return MYSQL_ERRNO_BY_CODE[m[1]];
  return 1105;
}

// audit16 F-11：1064 语法错在内部消息基础上回贴 MySQL 口径的 near '<snippet>' at line N
// 出错位置上下文；消息里已有 near 片段时不重复拼装。
function formatSyntaxError(e, sql) {
  const base = String((e && e.message) || '');
  if (/\bnear\s+'/.test(base)) return base;
  const text = String(sql || '').replace(/\s+/g, ' ').trim();
  let snippet = text.slice(0, 32);
  let line = 1;
  if (typeof e.position === 'number' && e.position > 0 && sql) {
    const pos = Math.min(Math.max(e.position - 1, 0), String(sql).length);
    line = String(sql).slice(0, pos).split('\n').length;
    snippet = String(sql).slice(pos, pos + 32).replace(/\s+/g, ' ').trim() || snippet;
  }
  if (!snippet) snippet = 'end of statement';
  return `${base} near '${snippet}' at line ${line}`;
}

// H5-37：按表结构通告列长（column length）与标度（decimals），不再恒写 1024 / 0。
function columnMetaFromSchema(def, type) {
  const decimals = def && def.scale != null ? def.scale
    : (def && def.decimalScale != null ? def.decimalScale : 0);
  const raw = def ? String(def.rawType || '').toLowerCase() : '';
  // audit15 D-01：ENUM 列通告 MYSQL_TYPE_STRING(254)，列长为各枚举成员字符串长度之和
  if (def && Array.isArray(def.enumValues) && def.enumValues.length) {
    const sum = def.enumValues.reduce((acc, v) => acc + String(v).length, 0);
    return { length: sum, decimals: 0 };
  }
  // DECIMAL/NUMERIC：通告声明精度长度与标度（DECIMAL(p,s) 的 s 进入 decimals 字节）
  if (raw === 'decimal' || raw === 'numeric' || (def && def.numericType === 'numeric')) {
    const precision = def.length || def.decimalPrecision || def.precision || 10;
    return { length: precision, decimals };
  }
  switch (type) {
    case MYSQL_TYPE_TINY: return { length: 1, decimals: 0 };
    case MYSQL_TYPE_SHORT: return { length: 2, decimals: 0 };
    case MYSQL_TYPE_LONG: return { length: 4, decimals: 0 };
    case MYSQL_TYPE_INT24: return { length: 3, decimals: 0 };
    case MYSQL_TYPE_YEAR: return { length: 2, decimals: 0 };
    case MYSQL_TYPE_LONGLONG: return { length: 8, decimals: 0 };
    case MYSQL_TYPE_DOUBLE: return { length: 8, decimals: 0 };
    case MYSQL_TYPE_DATE: return { length: 3, decimals: 0 };
    case MYSQL_TYPE_DATETIME: return { length: 8, decimals: 0 };
    default: break;
  }
  if (def) {
    if (def.length != null && def.length > 0) return { length: def.length, decimals };
    if (def.maxLength != null && def.maxLength > 0) return { length: def.maxLength, decimals };
  }
  return { length: 1024, decimals };
}

// 从 AST 投影列节点回填原始物理列名（ORG_NAME）。表达式/聚合列没有物理来源时回退别名。
function columnOrgName(c) {
  if (c && c.scalar && c.scalar.type === 'column' && c.scalar.name) {
    const n = String(c.scalar.name);
    const dot = n.indexOf('.');
    return dot !== -1 ? n.slice(dot + 1) : n;
  }
  if (c && typeof c.expr === 'string' && c.expr !== '*') {
    const n = c.expr;
    const dot = n.indexOf('.');
    return dot !== -1 ? n.slice(dot + 1) : n;
  }
  return (c && c.alias) || '';
}

// 表引用 → 物理表名（剥掉 db. 前缀）；别名单独记录，供限定列名反查来源表。
function _tableRefOrgName(item) {
  if (!item) return '';
  const raw = item.table || '';
  const dot = String(raw).indexOf('.');
  return dot !== -1 ? String(raw).slice(dot + 1) : String(raw);
}

// 按 AST 投影列顺序产出每列的 ORG_NAME / ORG_TABLE 元数据，供结果集列定义包回填。
// JOIN 语句中第二张表的列必须回填其所属物理表，不能复用首表名。
function selectColumnMeta(stmt) {
  const cols = (stmt && stmt.columns) || [];
    const from = (stmt && stmt.from) || {};
    const refs = [];
    const pushRef = (item) => {
      const org = _tableRefOrgName(item);
      if (org) refs.push({ alias: (item && item.alias) || null, org });
    };
    (from.tables || []).forEach(pushRef);
    (from.joins || []).forEach((j) => pushRef(j && j.item));

    const resolveOrgTable = (c) => {
      let qual = '';
      if (c && c.scalar && c.scalar.type === 'column' && c.scalar.name) qual = String(c.scalar.name);
      else if (c && typeof c.expr === 'string' && c.expr !== '*') qual = c.expr;
      const dot = qual.indexOf('.');
      const prefix = dot !== -1 ? qual.slice(0, dot) : '';
      if (prefix) {
        const hit = refs.find((r) => r.alias === prefix || r.org === prefix);
        if (hit) return hit.org;
      }
      return refs.length ? refs[0].org : '';
    };
    return cols.map((c) => ({
      orgName: columnOrgName(c),
      orgTable: resolveOrgTable(c),
      // audit21 S4-10：保留聚合函数名与源列名，供结果集按 MySQL 口径通告类型码。
      aggregate: c.aggregate ? String(c.aggregate).toUpperCase() : null,
      sourceCol: (c.column && c.column.name) ? String(c.column.name)
        : (c.expr && c.expr.name ? String(c.expr.name) : null),
    }));
}

// 取语句引用的第一张表（保留调用方书写的 `db.table` 限定，用于 1146 消息回填）。
function statementTableRef(stmt) {
  if (!stmt) return '';
  if (stmt.from && stmt.from.tables && stmt.from.tables[0]) return stmt.from.tables[0].table || '';
  return stmt.table || stmt.name || '';
}

function columnDefinition(column) {
  const b = new PacketBuilder();
  b.raw(encodeLenencString('def'));
  b.raw(encodeLenencString(column.database || ''));
  b.raw(encodeLenencString(column.table || ''));
  // ORG_TABLE：原始物理表名；未回填时回退 TABLE（输出表名）
  b.raw(encodeLenencString(column.orgTable || column.table || ''));
  b.raw(encodeLenencString(column.name || ''));
  // ORG_NAME：原始物理列名；未回填时回退 NAME（输出别名）
  b.raw(encodeLenencString(column.orgName || column.name || ''));
  b.raw(encodeLenenc(0x0c));
  b.int16(column.charset || CHARSET_UTF8);
  const meta = columnMetaFromSchema(column.def, column.type !== undefined ? column.type : MYSQL_TYPE_VAR_STRING);
  b.int32(column.length || meta.length);
  b.byte(column.type !== undefined ? column.type : MYSQL_TYPE_VAR_STRING);
  b.int16(column.flags || 0);
  b.byte(meta.decimals);
  b.int16(0);
  return b.build();
}

function columnFlags(def) {
  if (!def) return 0;
  let flags = 0;
  if (def.required || def.primaryKey || def.primary_key || def.autoIncrement) flags |= 0x0001; // NOT_NULL
  if (def.primaryKey || def.primary_key) flags |= 0x0002; // PRI_KEY
  if (def.unique && !def.primaryKey && !def.primary_key) flags |= UNIQUE_KEY_FLAG; // #490 唯一键
  if (def.autoIncrement) flags |= 0x0200; // AUTO_INCREMENT
  if (def.unsigned) flags |= 0x0020; // UNSIGNED
  if (isBlobColumn(def)) flags |= BLOB_FLAG; // #491 TEXT/BLOB 列
  if (isBinaryRawColumn(def)) flags |= BINARY_FLAG; // VARBINARY/BINARY 二进制标志位
  if (Array.isArray(def.enumValues) && def.enumValues.length) flags |= ENUM_FLAG; // audit15 D-01 ENUM 标志
  return flags;
}

// #491/#554：引擎把 TEXT/TINYINT/SMALLINT 折叠成 string/integer，
// 原始声明宽度保存在 rawType/intType 中，按它细分协议类型码。
function isBlobColumn(def) {
  const raw = def && def.rawType ? String(def.rawType).toLowerCase() : '';
  return raw === 'text' || raw === 'tinytext' || raw === 'mediumtext' || raw === 'longtext'
    || raw === 'blob' || raw === 'tinyblob' || raw === 'mediumblob' || raw === 'longblob'
    || (def && def.type === 'binary');
}

// audit11 E/04：引擎 TIMESTAMP 列存 Unix 秒（与 PG 侧 #215 同口径）。
// MySQL 线协议此前把 epoch 数字串裸发，列类型却通告 DATETIME，mysql2 按日期
// 解析失败回 null。这里按秒还原成 MySQL 可解析的 'YYYY-MM-DD HH:MM:SS'
// （UTC 墙上时间，与 PG formatTimestampZone(UTC) 同值）。
function isTimestampDef(def) {
  const t = def && def.type ? String(def.type).toLowerCase() : '';
  return t === 'timestamp' || t === 'timestamptz';
}

function formatEpochToMysqlDateTime(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return String(v);
  const ms = v < 1e12 ? v * 1000 : v;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(v);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

// 二进制串列：VARBINARY/BINARY 通告 VAR_STRING(253) + BINARY_FLAG
function isBinaryRawColumn(def) {
  const raw = def && def.rawType ? String(def.rawType).toLowerCase() : '';
  return raw === 'varbinary' || raw === 'binary';
}

// audit21 S4-02：BIT 列按二进制字符集通告，驱动据此把值解析为 Buffer。
function isBitColumn(def) {
  const raw = def && def.rawType ? String(def.rawType).toLowerCase() : '';
  return raw === 'bit';
}

// 引擎 columnTypes 里的 SQL 类型名 → 线协议类型码（与 columnTypeFromSchema 口径对齐）。
// 标量函数结果（NOW()/CURDATE()/CURTIME() 等）没有物理列，靠这条映射通告正确类型。
function sqlTypeNameToMysqlType(sqlType) {
  const s = String(sqlType || '').toLowerCase();
  if (!s) return null;
  if (s === 'boolean' || s === 'bool' || s === 'tinyint(1)') return MYSQL_TYPE_TINY;
  if (s === 'int' || s === 'integer' || s === 'bigint' || s === 'smallint' || s === 'mediumint') return MYSQL_TYPE_LONGLONG;
  if (s === 'float' || s === 'double' || s === 'real' || s.startsWith('decimal') || s.startsWith('numeric')) return MYSQL_TYPE_DOUBLE;
  if (s === 'date') return MYSQL_TYPE_DATE;
  if (s === 'datetime' || s === 'timestamp') return MYSQL_TYPE_DATETIME;
  if (s === 'time') return MYSQL_TYPE_TIME;
  if (s === 'json') return MYSQL_TYPE_JSON;
  if (s.startsWith('varchar') || s === 'text' || s === 'string' || s.startsWith('char')) return MYSQL_TYPE_VAR_STRING;
  return null;
}

// BLOB 族（TINYBLOB/MEDIUMBLOB/LONGBLOB/BLOB）以及引擎的 type:'blob' 是纯二进制列：
// 线协议要通告 binary 字符集(63) + 按原始字节编码，驱动才会把值解析为 Buffer。
// TEXT 族（rawType=text/tinytext/...）不在其中，仍按 utf8mb4 文本下发。
function isBinaryBlobColumn(def) {
  const raw = def && def.rawType ? String(def.rawType).toLowerCase() : '';
  // VARBINARY/BINARY 走 253 + BINARY_FLAG，但统一按文本(varchar)编码；audit15 D-06 已钉死其值往返为字符串。
  if (raw === 'varbinary' || raw === 'binary') return false;
  if (raw === 'blob' || raw === 'tinyblob' || raw === 'mediumblob' || raw === 'longblob') return true;
  const t = def && def.type ? String(def.type).toLowerCase() : '';
  return t === 'blob';
}

function isBigintColumn(def) {
  if (!def) return false;
  const raw = def.rawType ? String(def.rawType).toLowerCase() : '';
  const type = def.type ? String(def.type).toLowerCase() : '';
  return type === 'bigint' || def.intType === 'bigint' || raw === 'bigint';
}

// BIGINT 值超出 JS 安全整数范围（>2^53-1）时，mysql2 默认仍按 LONGLONG 解析成
// Number（supportBigNumbers=false，≥14 位直接 Number(s)），低位会被舍入。
// 此时把列类型通告为 NEWDECIMAL(246)：mysql2 默认把它解析为 ASCII 字符串，
// 16-19 位整数可无损回传；仍在安全范围内的 BIGINT 保持 LONGLONG(8) 不变。
const MAX_SAFE_BIGINT = 9007199254740991n;
const MIN_SAFE_BIGINT = -9007199254740991n;
function isUnsafeBigintSample(v) {
  let b;
  if (typeof v === 'bigint') b = v;
  else if (typeof v === 'string' && /^-?\d+$/.test(v)) {
    try { b = BigInt(v); } catch { return false; }
  } else return false;
  return b > MAX_SAFE_BIGINT || b < MIN_SAFE_BIGINT;
}

// 按列定义 + 样本值决定线协议类型码。
function wireTypeForDef(def, value) {
  if (isBigintColumn(def) && isUnsafeBigintSample(value)) return MYSQL_TYPE_NEWDECIMAL;
  return columnTypeFromSchema(def);
}

function columnTypeFromSchema(def) {
  const type = def && def.type ? String(def.type).toLowerCase() : 'string';
  const raw = def && def.rawType ? String(def.rawType).toLowerCase() : '';
  // rawType 精确类型优先：TIME/BIT/CHAR/BINARY/VARBINARY 不被 integer/string 兜底分支截胡
  if (raw === 'time') return MYSQL_TYPE_TIME;
  if (raw === 'bit') return MYSQL_TYPE_BIT;
  if (raw === 'char') return MYSQL_TYPE_STRING;
  // BINARY(n) 定长二进制通告 STRING(254) + BINARY_FLAG；VARBINARY(n) 通告 VAR_STRING(253) + BINARY_FLAG
  if (raw === 'binary') return MYSQL_TYPE_STRING;
  if (raw === 'varbinary') return MYSQL_TYPE_VAR_STRING;
  // audit15 D-01：ENUM 列线协议通告 MYSQL_TYPE_STRING(254) + ENUM_FLAG
  if (def && Array.isArray(def.enumValues) && def.enumValues.length) return MYSQL_TYPE_STRING;
  if (type === 'bigint' || (def && def.intType === 'bigint') || raw === 'bigint') return MYSQL_TYPE_LONGLONG;
  if (raw === 'tinyint') return MYSQL_TYPE_TINY; // #554
  if (raw === 'smallint') return MYSQL_TYPE_SHORT; // #554
  if (raw === 'mediumint') return MYSQL_TYPE_INT24; // MEDIUMINT → INT24(9)
  if (raw === 'year' || type === 'year') return MYSQL_TYPE_YEAR; // YEAR → YEAR(13)
  if (type === 'integer' || type === 'int') return MYSQL_TYPE_LONG;
  // DECIMAL/NUMERIC：线协议必须通告 NEWDECIMAL(246)，mysql2 默认按字符串解析，
  // 金额列不经过 IEEE 754 double，避免精度/尾数丢失。
  if (raw === 'decimal' || raw === 'numeric' || type === 'decimal' || type === 'numeric'
    || (def && def.numericType === 'numeric')) return MYSQL_TYPE_NEWDECIMAL;
  if (raw === 'float') return MYSQL_TYPE_FLOAT; // FLOAT → FLOAT(4)，不被 DOUBLE 折叠
  if (type === 'number' || type === 'float' || type === 'double' || type === 'real') return MYSQL_TYPE_DOUBLE;
  if (type === 'boolean' || type === 'bool') return MYSQL_TYPE_TINY;
  if (type === 'date') return MYSQL_TYPE_DATE;
  if (type === 'timestamp') return MYSQL_TYPE_TIMESTAMP; // TIMESTAMP → TIMESTAMP(7)，与 DATETIME 分开
  if (type === 'datetime') return MYSQL_TYPE_DATETIME;
  if (type === 'object' || type === 'array') return MYSQL_TYPE_JSON;
  if (isBlobColumn(def)) return MYSQL_TYPE_BLOB; // #491
  return MYSQL_TYPE_VAR_STRING;
}

// audit21 S4-10：聚合列按 MySQL 口径通告类型：AVG→DECIMAL，COUNT→BIGINT，
// SUM 跟随源列数值类型（整数→BIGINT，decimal/float→DECIMAL），MAX/MIN 沿用源列类型。
function aggregateMysqlType(agg, sourceDef) {
  switch (agg) {
    case 'AVG': return MYSQL_TYPE_NEWDECIMAL;
    case 'COUNT': return MYSQL_TYPE_LONGLONG;
    case 'SUM': {
      if (!sourceDef) return MYSQL_TYPE_LONGLONG;
      const t = columnTypeFromSchema(sourceDef);
      return (t === MYSQL_TYPE_DOUBLE || t === MYSQL_TYPE_NEWDECIMAL) ? t : MYSQL_TYPE_LONGLONG;
    }
    case 'MAX':
    case 'MIN':
      return sourceDef ? columnTypeFromSchema(sourceDef) : null;
    default: return null;
  }
}

function resultSetPacket(result, tableSchema, baseSeq, rawRow, status = SERVER_STATUS_AUTOCOMMIT, charsetNr = CHARSET_UTF8, columnMeta = null) {
  const packets = [];
  let sequence = baseSeq || 0;
  const push = (buf) => { // #408: 单个包超过 16MB 时切分为 0xffffff 的续传分片
    let off = 0;
    do {
      const part = buf.slice(off, off + 0xffffff);
      const header = Buffer.alloc(4);
      header.writeUIntLE(part.length, 0, 3);
      header[3] = sequence;
      sequence = (sequence + 1) & 0xff;
      packets.push(header);
      packets.push(part);
      off += part.length;
    } while (off < buf.length);
  };

  const inferType = (name, value, ci) => {
    if (tableSchema && tableSchema[name]) return wireTypeForDef(tableSchema[name], value);
    if (Array.isArray(result.columnTypes) && result.columnTypes[ci] != null) {
      const mapped = sqlTypeNameToMysqlType(result.columnTypes[ci]);
      if (mapped != null) return mapped;
    }
    if (value === null || value === undefined) return MYSQL_TYPE_NULL;
    if (typeof value === 'number') return Number.isInteger(value) ? MYSQL_TYPE_LONGLONG : MYSQL_TYPE_DOUBLE;
    if (typeof value === 'boolean') return MYSQL_TYPE_TINY;
    if (typeof value === 'object') return MYSQL_TYPE_JSON;
    return MYSQL_TYPE_VAR_STRING;
  };

  push(encodeLenenc((result.columns || []).length));
  const sampleRow = (result.rows && result.rows[0]) || null;
  for (let ci = 0; ci < (result.columns || []).length; ci++) {
    const name = result.columns[ci];
    if (name === null || name === undefined) name = 'col_' + ci;
    let sample;
    if (sampleRow !== null) {
      if (Array.isArray(sampleRow)) sample = sampleRow[ci];
      else sample = sampleRow[name];
    }
    const meta = columnMeta && columnMeta[ci];
    const def = tableSchema && tableSchema[name];
    const sourceDef = meta && meta.sourceCol ? (tableSchema && tableSchema[meta.sourceCol]) : null;
    const effDef = sourceDef || def;
    const binaryBlob = isBinaryBlobColumn(effDef);
    // BIGINT 列：只要结果集里存在任一超过 2^53-1 的值就通告 NEWDECIMAL 按字符串回传
    let typeSample = sample;
    if (effDef && isBigintColumn(effDef) && !isUnsafeBigintSample(typeSample)) {
      for (const row of result.rows || []) {
        const val = row && (Array.isArray(row) ? row[ci] : row[name]);
        if (isUnsafeBigintSample(val)) { typeSample = val; break; }
      }
    }
    let colType = inferType(name, typeSample, ci);
    // audit21 S4-10：聚合列覆盖样本推断的类型码，按 MySQL 口径通告。
    if (meta && meta.aggregate) {
      const at = aggregateMysqlType(meta.aggregate, effDef);
      if (at != null) colType = at;
    }
    const col = {
      name: String(name),
      table: result.table || '',
      database: result.database || '',
      type: colType,
      flags: columnFlags(effDef),
      def: effDef,
      charset: (binaryBlob || isBinaryRawColumn(effDef) || isBitColumn(effDef)) ? CHARSET_BINARY : charsetNr,
      orgName: meta ? meta.orgName : '',
      orgTable: meta ? meta.orgTable : '',
    };
    push(columnDefinition(col));
  }
  push(eofPacket(status));

  for (const row of result.rows || []) {
    if (!row) continue;
    const parts = [];
    for (let i = 0; i < (result.columns || []).length; i++) {
      const v = row[i];
      const def = tableSchema && tableSchema[result.columns[i]];
      const binaryBlob = isBinaryBlobColumn(def);
      if (v === null || v === undefined) {
        parts.push(Buffer.from([0xfb]));
      } else if (isBinaryRawColumn(def)) {
        // R18-D5：BINARY/VARBINARY 原始字节（非 UTF-8 不得被替换成 U+FFFD/双重编码）。
        parts.push(encodeLenencBytes(binaryRawValueToBuffer(v)));
      } else if (binaryBlob && (Buffer.isBuffer(v) || (v && Buffer.isBuffer(v.bytes)))) {
        parts.push(encodeLenencBuffer(Buffer.isBuffer(v) ? v : v.bytes));
      } else if (binaryBlob && typeof v === 'string') {
        // 引擎把二进制值降级为 latin1 文本（BinaryValue.toString），按 latin1 还原原始字节
        parts.push(encodeLenencBuffer(Buffer.from(v, 'latin1')));
      } else if (typeof v === 'boolean') {
        parts.push(encodeLenencString(v ? '1' : '0'));
      } else if (typeof v === 'object') {
        parts.push(encodeLenencString(JSON.stringify(v)));
      } else {
        // audit11 E/04：TIMESTAMP 列的 epoch 秒先还原成 DATETIME 串再下发，
        // 不再把数字串当日期文本裸发导致驱动回 null。
        const out = isTimestampDef(def) && typeof v === 'number' ? formatEpochToMysqlDateTime(v) : v;
        parts.push(encodeLenencString(out));
      }
    }
    push(Buffer.concat(parts));
  }
  push(eofPacket(status));
  return { packets, sequence };
}

// #373: 二进制结果行编码，EXECUTE(游标) 与 COM_STMT_FETCH 共用同一套布局
function pushBinaryRows(push, rows, cols, types, encodeValue, start, count, defs) {
  const end = Math.min(start + count, rows.length);
  for (let i = start; i < end; i++) {
    const row = rows[i];
    const parts = [Buffer.from([0x00])];
    const nb = Buffer.alloc(Math.ceil((cols.length + 2) / 8));
    const encoded = [];
    for (let c = 0; c < cols.length; c++) {
      const v = Array.isArray(row) ? row[c] : row[cols[c]];
      if (v === null || v === undefined) {
        const bit = c + 2; // 二进制协议 NULL bitmap 前两位保留
        nb[Math.floor(bit / 8)] |= (1 << (bit % 8));
        encoded.push(null);
      } else {
        encoded.push(encodeValue(v, types[c], defs ? defs[c] : null));
      }
    }
    parts.push(nb);
    for (const e of encoded) if (e !== null) parts.push(e);
    push(Buffer.concat(parts));
  }
  return end;
}

function binaryResultSetPacket(result, tableSchema, baseSeq, status = SERVER_STATUS_AUTOCOMMIT, charsetNr = CHARSET_UTF8, cursor = false, columnMeta = null) {
  const packets = [];
  let sequence = baseSeq || 0;
  const push = (buf) => { // #408: 单个包超过 16MB 时切分为 0xffffff 的续传分片
    let off = 0;
    do {
      const part = buf.slice(off, off + 0xffffff);
      const header = Buffer.alloc(4);
      header.writeUIntLE(part.length, 0, 3);
      header[3] = sequence;
      sequence = (sequence + 1) & 0xff;
      packets.push(header);
      packets.push(part);
      off += part.length;
    } while (off < buf.length);
  };

  const inferType = (name, value, ci) => {
    if (tableSchema && tableSchema[name]) return wireTypeForDef(tableSchema[name], value);
    if (Array.isArray(result.columnTypes) && result.columnTypes[ci] != null) {
      const mapped = sqlTypeNameToMysqlType(result.columnTypes[ci]);
      if (mapped != null) return mapped;
    }
    if (value === null || value === undefined) return MYSQL_TYPE_NULL;
    if (typeof value === 'number') return Number.isInteger(value) ? MYSQL_TYPE_LONGLONG : MYSQL_TYPE_DOUBLE;
    if (typeof value === 'boolean') return MYSQL_TYPE_TINY;
    if (typeof value === 'object') return MYSQL_TYPE_JSON;
    return MYSQL_TYPE_VAR_STRING;
  };

  const cols = result.columns || [];
  push(encodeLenenc(cols.length));
  const sampleRow = (result.rows && result.rows[0]) || null;
  const types = [];
  for (let ci = 0; ci < cols.length; ci++) {
    let sample;
    if (sampleRow !== null) {
      if (Array.isArray(sampleRow)) sample = sampleRow[ci];
      else sample = sampleRow[cols[ci]];
    }
    const def = tableSchema && tableSchema[cols[ci]];
    const meta = columnMeta && columnMeta[ci];
    const sourceDef = meta && meta.sourceCol ? (tableSchema && tableSchema[meta.sourceCol]) : null;
    const effDef = sourceDef || def;
    let typeSample = sample;
    if (effDef && isBigintColumn(effDef) && !isUnsafeBigintSample(typeSample)) {
      for (const row of result.rows || []) {
        const val = row && (Array.isArray(row) ? row[ci] : row[cols[ci]]);
        if (isUnsafeBigintSample(val)) { typeSample = val; break; }
      }
    }
    let t = inferType(cols[ci], typeSample, ci);
    // audit21 S4-10：聚合列覆盖样本推断的类型码，按 MySQL 口径通告。
    if (meta && meta.aggregate) {
      const at = aggregateMysqlType(meta.aggregate, effDef);
      if (at != null) t = at;
    }
    types.push(t);
    push(columnDefinition({
      name: String(cols[ci]),
      table: result.table || '',
      database: result.database || '',
      type: t,
      flags: columnFlags(effDef),
      def: effDef,
      charset: (isBinaryBlobColumn(effDef) || isBinaryRawColumn(effDef) || isBitColumn(effDef)) ? CHARSET_BINARY : charsetNr,
      orgName: meta ? meta.orgName : '',
      orgTable: meta ? meta.orgTable : '',
    }));
  }
  push(eofPacket(status));

  const encodeValue = (v, type, def) => {
    if (v === null || v === undefined) return null;
    if (isBinaryRawColumn(def)) return encodeLenencBytes(binaryRawValueToBuffer(v));
    // BLOB 二进制列：按原始字节编码（引擎把二进制值降级为 latin1 文本，需还原字节）
    if (isBinaryBlobColumn(def)) {
      if (Buffer.isBuffer(v)) return encodeLenencBuffer(v);
      if (v && Buffer.isBuffer(v.bytes)) return encodeLenencBuffer(v.bytes);
      if (typeof v === 'string') return encodeLenencBuffer(Buffer.from(v, 'latin1'));
    }
    // audit11 E/04：二进制协议同样先把 TIMESTAMP epoch 秒还原成 DATETIME 串，
    // 再走下方日期包编码，避免按 8 字节整数下发 / 日期正则失配。
    if (type === MYSQL_TYPE_DATETIME && typeof v === 'number' && Number.isFinite(v)) {
      v = formatEpochToMysqlDateTime(v);
    }
    if (type === MYSQL_TYPE_LONG || type === MYSQL_TYPE_LONGLONG || type === MYSQL_TYPE_DOUBLE) {
      const num = Number(v);
      if (!Number.isFinite(num)) return encodeLenencString(String(v));
      if (type === MYSQL_TYPE_DOUBLE) {
        const b = Buffer.alloc(8); b.writeDoubleLE(num, 0); return b;
      }
      const unsigned = !!(def && def.unsigned);
      if (type === MYSQL_TYPE_LONG) {
        // 4 字节 LONG：总是写 4 字节（#32）。超出宽度范围时钳位，
        // 不能写 8 字节，否则二进制结果集的行布局被破坏（下一列错位）。
        let n = Math.trunc(num);
        if (unsigned) {
          if (n > 4294967295) n = 4294967295;
          if (n < 0) n = 0;
          const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b;
        }
        if (n > 2147483647) n = 2147483647;
        if (n < -2147483648) n = -2147483648;
        const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b;
      }
      // MYSQL_TYPE_LONGLONG：始终写 8 字节，超出宽度范围时钳位（保持行布局）。
      let bi = typeof v === 'bigint' ? v : BigInt(Math.trunc(num));
      if (unsigned) {
        const UINT64_MAX = 18446744073709551615n;
        if (bi > UINT64_MAX) bi = UINT64_MAX;
        if (bi < 0n) bi = 0n;
        const b = Buffer.alloc(8); b.writeBigUInt64LE(bi, 0); return b;
      }
      const INT64_MAX = 9223372036854775807n;
      const INT64_MIN = -9223372036854775808n;
      if (bi > INT64_MAX) bi = INT64_MAX;
      if (bi < INT64_MIN) bi = INT64_MIN;
      const b = Buffer.alloc(8); b.writeBigInt64LE(bi, 0); return b;
    }
    if (type === MYSQL_TYPE_TINY) { // #554: TINYINT 可能被声明为 TINY，按数值而非布尔编码
      let n = typeof v === 'boolean' ? (v ? 1 : 0) : Math.trunc(Number(v));
      if (!Number.isFinite(n)) n = 0;
      const unsigned = !!(def && def.unsigned);
      if (unsigned) {
        if (n > 255) n = 255;
        if (n < 0) n = 0;
        const b = Buffer.alloc(1); b.writeUInt8(n, 0); return b;
      }
      if (n > 127) n = 127;
      if (n < -128) n = -128;
      const b = Buffer.alloc(1); b.writeInt8(n, 0); return b;
    }
    if (type === MYSQL_TYPE_SHORT) { // #554: SMALLINT 声明为 SHORT，按 2 字节整数编码
      let n = Math.trunc(Number(v));
      if (!Number.isFinite(n)) n = 0;
      const unsigned = !!(def && def.unsigned);
      if (unsigned) {
        if (n > 65535) n = 65535;
        if (n < 0) n = 0;
        const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b;
      }
      if (n > 32767) n = 32767;
      if (n < -32768) n = -32768;
      const b = Buffer.alloc(2); b.writeInt16LE(n, 0); return b;
    }
    if (type === MYSQL_TYPE_INT24) { // MEDIUMINT：4 字节定宽整数（与客户端 int24 解码口径一致），不回落长度编码文本
      let n = Math.trunc(Number(v));
      if (!Number.isFinite(n)) n = 0;
      const unsigned24 = !!(def && def.unsigned);
      if (unsigned24) {
        if (n > 4294967295) n = 4294967295;
        if (n < 0) n = 0;
        const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b;
      }
      if (n > 2147483647) n = 2147483647;
      if (n < -2147483648) n = -2147483648;
      const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b;
    }
    if (type === MYSQL_TYPE_YEAR) { // YEAR：2 字节小端定宽年份，不回落长度编码文本
      let n = Math.trunc(Number(v));
      if (!Number.isFinite(n)) n = 0;
      if (n > 65535) n = 65535;
      if (n < 0) n = 0;
      const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b;
    }
    if (type === MYSQL_TYPE_DATE || type === MYSQL_TYPE_DATETIME) {
      const s = String(v);
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/);
      if (!m) return encodeLenencString(String(v));
      const hasTime = !!m[4];
      const buf = hasTime ? Buffer.alloc(8) : Buffer.alloc(5);
      let off = 0;
      buf[off++] = hasTime ? 7 : 4;
      buf.writeUInt16LE(parseInt(m[1], 10), off); off += 2;
      buf[off++] = parseInt(m[2], 10);
      buf[off++] = parseInt(m[3], 10);
      if (hasTime) {
        buf[off++] = parseInt(m[4], 10);
        buf[off++] = parseInt(m[5], 10);
        buf[off++] = parseInt(m[6], 10);
      }
      return buf;
    }
    // audit21 S4-01：MYSQL_TYPE_TIME 按二进制 TIME 结构下发（长度/符号/天/时/分/秒），
    // 不再落入长度编码文本兜底，否则 mysql2 readTime 按二进制布局解析文本字节得到乱码时长。
    if (type === MYSQL_TYPE_TIME) {
      const s = String(v == null ? '' : v).trim();
      const negative = s.startsWith('-');
      const body = s.replace(/^-/, '');
      const parts = body.split(':');
      let h = 0, m = 0, sec = 0, days = 0, micros = 0;
      if (parts.length === 3) {
        h = Number(parts[0]) || 0;
        m = Number(parts[1]) || 0;
        const dot = parts[2].split('.');
        sec = Number(dot[0]) || 0;
        if (dot[1]) micros = Number((dot[1] + '000000').slice(0, 6)) || 0;
      } else if (parts.length === 2) {
        m = Number(parts[0]) || 0;
        sec = Number(parts[1]) || 0;
      }
      if (h >= 24) { days = Math.floor(h / 24); h = h % 24; }
      const hasMicros = micros > 0;
      const bodyLen = 8 + (hasMicros ? 4 : 0);
      const buf = Buffer.alloc(bodyLen);
      buf[0] = negative ? 1 : 0;
      buf.writeUInt32LE(days, 1);
      buf[5] = h; buf[6] = m; buf[7] = sec;
      if (hasMicros) buf.writeUInt32LE(micros, 8);
      return Buffer.concat([encodeLenenc(bodyLen), buf]);
    }
    // audit21 S4-02：MYSQL_TYPE_BIT 按原始字节 Buffer 下发（大端最小宽度），
    // 不再回十进制字符串；列字符集置 binary，驱动据此返回 Buffer。
    if (type === MYSQL_TYPE_BIT) {
      let bi = typeof v === 'bigint' ? v : BigInt(Number(v) || 0);
      if (bi < 0n) bi = 0n;
      let bytes;
      if (bi === 0n) { bytes = Buffer.alloc(1); }
      else {
        const hex = bi.toString(16);
        const padded = (hex.length % 2 ? '0' : '') + hex;
        bytes = Buffer.from(padded, 'hex');
      }
      return encodeLenencBuffer(bytes);
    }
    return encodeLenencString(typeof v === 'object' ? JSON.stringify(v) : v);
  };

  const defs = cols.map(c => tableSchema && tableSchema[c]);
  if (cursor) {
    // #373: 游标 EXECUTE 只下发列元数据，数据行留给 COM_STMT_FETCH
    return { packets, sequence, cursorData: { result, cols, types, pos: 0, encodeValue, defs } };
  }
  pushBinaryRows(push, result.rows || [], cols, types, encodeValue, 0, Infinity, defs);
  push(eofPacket(status)); // #426 与文本路径/列定义 EOF 使用同一状态位
  return { packets, sequence };
}

class MysqlConnection {
  constructor(socket, server) {
    this.socket = socket;
    this.server = server;
    this.connectionId = ++server._connectionCounter;
    this.seed = genSeed(20);
    this.buffer = Buffer.alloc(0);
    this.sequence = 0;
    this._fragParts = null; // #408 入站分片重组缓冲
    this._fragLen = 0;
    this._skipBytes = 0;
    this._skipFragments = false;
    this.authenticated = false;
    this.user = null;
    this.authFails = 0;
    this.multiStatements = false;
    // #372：BEGIN/COMMIT 后状态位从不置 IN_TRANS，客户端无法判断是否处于事务
    this._inTransaction = false;
    this._stmts = new Map();
    this._stmtSeq = 0;
    this.session = {
      lastInsertId: 0,
      rowCount: 0,
      foundRows: 0,
      connectionId: server._connectionCounter,
      currentDb: null,
      user: null,
      host: '%',
      sysvars: {
        port: server.port,
        max_allowed_packet: server.maxPacketSize,
      },
      charset: 'utf8mb4',
      charsetNr: CHARSET_UTF8,
    };
    if (server.handshakeTimeout > 0) {
      this._authTimer = setTimeout(() => {
        if (!this.authenticated) {
          this.server._onSecurityEvent({ type: 'auth-timeout', user: this.user, remote: socket.remoteAddress });
          socket.destroy();
        }
      }, server.handshakeTimeout);
      this._authTimer.unref();
    }
    this.socket.on('data', chunk => this._onData(chunk));
    this.socket.on('error', () => {});
    // audit12 F/03：与 PgConnection 对齐，构造器自注册 close 监听；
    // 否则 MultiServer 路由路径下连接断开时不会回滚引擎侧未提交事务，留下孤儿事务槽位。
    this.socket.on('close', () => this._onClose());
    this._armIdleTimer();
    this._send(handshakePacket(this.connectionId, this.seed));
  }

  _onClose() {
    // audit11 A/03：会话断线时回滚引擎侧未提交的事务，避免孤儿事务槽位阻塞后续会话 BEGIN。
    this._inTransaction = false;
    try {
      // audit12 F/01/F/02：清理路径用 peek 取既有引擎，不惰性重建（避免断线逐出后又被回滚路径塞回注册表）。
      const engine = typeof this.server._peekEngine === 'function'
        ? this.server._peekEngine(this.currentDb)
        : this.server._getEngine(this.currentDb);
      Promise.resolve(engine).then(engine => {
        if (engine && typeof engine.hasActiveTx === 'function' && engine.hasActiveTx()) {
          if (typeof engine.rollbackTx === 'function') engine.rollbackTx();
          else if (typeof engine.rollback === 'function') engine.rollback();
        }
      }).catch(() => { /* 收尾失败不得影响断开流程 */ });
    } catch (e) { /* 收尾失败不得影响断开流程 */ }
  }

  _armIdleTimer() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    const ttl = this.server.idleTimeout;
    if (!this.authenticated) return;
    if (ttl <= 0) return;
    this._idleTimer = setTimeout(() => {
      this.server._onSecurityEvent({ type: 'idle-timeout', user: this.user, remote: this.socket.remoteAddress });
      this.socket.destroy();
    }, ttl);
    this._idleTimer.unref();
  }

  _send(payload) {
    if (!this.socket.writable) return;
    // #408: 出站超过 16MB 时按 0xffffff 分片，避免 3 字节长度字段被截断
    let off = 0;
    do {
      const part = payload.slice(off, off + 0xffffff);
      const header = Buffer.alloc(4);
      header.writeUIntLE(part.length, 0, 3);
      header[3] = this.sequence;
      this.sequence = (this.sequence + 1) & 0xff;
      this.socket.write(Buffer.concat([header, part]));
      off += part.length;
    } while (off < payload.length);
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this._armIdleTimer();
    while (true) {
      if (this._skipBytes > 0) { // 丢弃超限包的剩余字节（可能跨多次 data 事件）
        const n = Math.min(this._skipBytes, this.buffer.length);
        this.buffer = this.buffer.slice(n);
        this._skipBytes -= n;
        if (this._skipBytes > 0) return;
        if (!this._skipFragments) continue;
      }
      if (this._skipFragments) { // 丢弃超限消息的后续续片，不再重复报错
        if (this.buffer.length < 4) return;
        const len = this.buffer.readUIntLE(0, 3);
        if (this.buffer.length < 4 + len) return;
        this.buffer = this.buffer.slice(4 + len);
        if (len < 0xffffff) this._skipFragments = false;
        continue;
      }
      if (this.buffer.length < 4) return;
      const len = this.buffer.readUIntLE(0, 3);
      const seq = this.buffer[3];
      const accumulated = this._fragLen + len;
      // #408: 超限先回 1153 ERR_Packet，不直接销毁连接；丢弃整条（含续片）消息
      if (len > this.server.maxPacketSize || accumulated > this.server.maxPacketSize) {
        this.sequence = (seq + 1) & 0xff;
        this._send(errPacket(1153, 'Got a packet bigger than \'max_allowed_packet\' bytes'));
        this._fragParts = null;
        this._fragLen = 0;
        this._skipFragments = (len === 0xffffff);
        this._skipBytes = len + 4;
        continue;
      }
      if (this.buffer.length < 4 + len) return;
      const payload = this.buffer.slice(4, 4 + len);
      this.buffer = this.buffer.slice(4 + len);
      if (len === 0xffffff) { // 续传分片，等后续包重组
        if (!this._fragParts) { this._fragParts = []; this._fragLen = 0; }
        this._fragParts.push(payload);
        this._fragLen += payload.length;
        continue;
      }
      const full = this._fragParts && this._fragParts.length
        ? Buffer.concat(this._fragParts.concat([payload])) : payload;
      this._fragParts = null;
      this._fragLen = 0;
      this._handlePacket(full, seq);
      if (this.socket.destroyed) return;
    }
  }

  _malicious(reason) {
    this.socket.destroy();
    this.server._onSecurityEvent({ type: 'malicious', reason, user: this.user, remote: this.socket.remoteAddress });
  }

  _handlePacket(payload, cmdSeq) {
    if (!this.authenticated) {
      this.sequence = (cmdSeq + 1) & 0xff;
      this._handleAuth(payload);
      return;
    }
    this.sequence = (cmdSeq + 1) & 0xff;
    const cmd = payload[0];
    const body = payload.slice(1);
    try {
      switch (cmd) {
        case 0x01: this.socket.end(); break; // COM_QUIT
        case 0x02: { // COM_INIT_DB
          // 协议库名按 NUL 终止串解析：先截断到首个 NUL，避免残留 '\0' 进库名校验
          const db = body.toString('utf8').split('\0')[0];
          if (!this.server._safeDbName(db)) {
            // #272：非法库名回 ERR_Packet，不能直接销毁连接
            this._send(errPacket(1102, `Incorrect database name '${db}'`));
            break;
          }
          this.server._switchDb(this, db)
            .then(() => this._send(okPacket()))
            .catch(e => this._send(errPacket(e.code || 1049, e.message)));
          break;
        }
        case 0x03: {
          const sql = body.toString('utf8');
          if (sql.length === 0) {
            this._send(errPacket(1065, 'Query was empty'));
            break;
          }
          this._handleQuery(sql);
          break;
        }
        case 0x11: this._handleChangeUser(body, cmdSeq); break; // COM_CHANGE_USER
        case 0x0e: this._send(okPacket()); break; // COM_PING
        case 0x1d: { // COM_SET_OPTION：0=开启多语句，1=关闭多语句
          if (body.length < 2) { this._send(errPacket(1105, 'malformed COM_SET_OPTION')); break; }
          const option = body.readUInt16LE(0);
          if (option === 0) this.multiStatements = true;
          else if (option === 1) this.multiStatements = false;
          else { this._send(errPacket(1047, `Unsupported COM_SET_OPTION option: ${option}`)); break; }
          this._send(okPacket());
          break;
        }
        case 0x0d: { // #392 COM_PROCESS_KILL：按 connection_id 终止会话
          if (body.length < 4) { this._send(errPacket(1105, 'malformed COM_PROCESS_KILL')); break; }
          const targetId = body.readUInt32LE(0);
          const target = this.server._connections.get(targetId);
          if (!target) { this._send(errPacket(1094, `Unknown thread id: ${targetId}`)); break; }
          if (this.server.auth && target.user !== this.user) {
            this._send(errPacket(1045, 'Access denied; you need the SUPER privilege for this operation'));
            break;
          }
          this._send(okPacket());
          if (target === this) target.socket.end(); // 先冲刷 OK 再关闭自身
          else target.socket.destroy();
          break;
        }
        case 0x1f: { // COM_RESET_CONNECTION —— #457：释放预处理句柄并复位会话状态
          this._stmts.clear();
          this._stmtSeq = 0;
          this._inTransaction = false;
          this.session.lastInsertId = 0;
          this.session.rowCount = 0;
          this.session.foundRows = 0;
          this.session.sysvars = {};
          this.session.charset = 'utf8mb4';
          this.session.charsetNr = CHARSET_UTF8;
          this._send(okPacket());
          break;
        }
        case 0x16: this._handleStmtPrepare(body); break; // COM_STMT_PREPARE
        case 0x17: this._handleStmtExecute(body); break; // COM_STMT_EXECUTE
        case 0x18: this._handleStmtSendLongData(body); break; // COM_STMT_SEND_LONG_DATA
        case 0x19: this._handleStmtClose(body); break; // COM_STMT_CLOSE
        case 0x1a: this._handleStmtReset(body); break; // COM_STMT_RESET
        case 0x1c: { // #373 COM_STMT_FETCH：从游标句柄批量取行
          if (body.length < 8) { this._send(errPacket(1105, 'malformed COM_STMT_FETCH')); break; }
          const stmtId = body.readUInt32LE(0);
          const numRows = body.readUInt32LE(4);
          const stmt = this._stmts.get(stmtId);
          if (!stmt) {
            this._send(errPacket(1243, 'Unknown prepared statement handler (' + stmtId + ') given to mysqld_stmt_fetch'));
            break;
          }
          const cur = stmt.cursor;
          if (!cur) { this._send(errPacket(1105, 'No cursor is open for this statement')); break; }
          const rows = Array.isArray(cur.result.rows) ? cur.result.rows : [];
          cur.pos = pushBinaryRows((buf) => this._send(buf), rows, cur.cols, cur.types, cur.encodeValue, cur.pos, numRows, cur.defs);
          this._send(eofPacket(SERVER_STATUS_AUTOCOMMIT | (this._inTransaction ? SERVER_STATUS_IN_TRANS : 0)));
          break;
        }
        case 0x0a: { // COM_PROCESS_INFO —— 8 列进程列表（Id/User/Host/db/Command/Time/State/Info）
          // audit21 S4-04：此前硬编码单列 Id + 固定行；现按实际连接清单组装，
          // 口径与 SHOW PROCESSLIST（case showProcesslist）一致。逐包经 _send 下发，
          // 字段仍为 length-encoded string（#95 口径）。
          const procStatus = SERVER_STATUS_AUTOCOMMIT | (this._inTransaction ? SERVER_STATUS_IN_TRANS : 0);
          const colNames = ['Id', 'User', 'Host', 'db', 'Command', 'Time', 'State', 'Info'];
          const rows = [];
          for (const [id, conn] of this.server._connections) {
            const host = conn.socket && conn.socket.remoteAddress
              ? `${conn.socket.remoteAddress}:${conn.socket.remotePort || 0}` : '%';
            rows.push([
              String(id),
              conn.user || '',
              host,
              conn.currentDb || '',
              'Query',
              '0',
              '',
              (conn._curStmt && conn._curStmt.sql) || '',
            ]);
          }
          this._send(encodeLenenc(colNames.length));
          colNames.forEach((name, i) => {
            this._send(columnDefinition({ name, type: i === 0 ? MYSQL_TYPE_LONG : MYSQL_TYPE_VAR_STRING }));
          });
          this._send(eofPacket(procStatus));
          for (const row of rows) {
            for (const field of row) this._send(encodeLenencString(String(field == null ? '' : field)));
          }
          this._send(eofPacket(procStatus));
          break;
        }
        case 0x09: { // COM_STATISTICS —— 回统计字符串包，非 OK 包
          const stats = 'Uptime: ' + Math.floor(process.uptime()) +
            '  Threads: ' + this.server._sockets.size +
            '  Questions: ' + this.session.foundRows +
            '  Slow queries: 0  Opens: 0  Flush tables: 1  Open tables: 0  Queries per second avg: 0.000';
          this._send(Buffer.from(stats, 'utf8'));
          break;
        }
        case 0x04: { // #307 COM_FIELD_LIST
          (async () => {
            try {
              // audit21 S4-03：body = 表名 \0 [列名通配符]；通配符按 LIKE 过滤列。
              const nul = body.indexOf(0);
              const table = (nul === -1 ? body : body.slice(0, nul)).toString('utf8');
              const wildcard = (nul === -1 ? '' : body.slice(nul + 1).toString('utf8').replace(/\0+$/, ''));
              // H5-35：未选择默认库时回落到共享默认引擎，口径与 COM_QUERY 的 _getEngine 一致，
              // 不再绕过空库回落直接 _getDatabase(null) 抛 1049。
              const eng = await this.server._getEngine(this.currentDb);
              const schema = await eng.getTableSchema(table);
              if (!schema) { this._send(errPacket(1146, `Table '${this.currentDb}.${table}' doesn't exist`)); return; }
              const re = wildcard ? likeToRegex(wildcard) : null;
              for (const [n, d] of Object.entries(schema)) {
                if (re && !re.test(n)) continue;
                this._send(columnDefinition({ name: n, table, database: this.currentDb, type: columnTypeFromSchema(d), flags: columnFlags(d), def: d }));
              }
              this._send(eofPacket());
            } catch (e) {
              this._send(errPacket(toMysqlErrno(e), e.message));
            }
          })();
          break;
        }
        default:
          this._send(errPacket(1047, `Unsupported command: ${cmd}`));
      }
    } catch (e) {
      this._send(errPacket(toMysqlErrno(e), e.message));
    }
  }

  _handleChangeUser(body, cmdSeq) {
    (async () => {
      try {
        let pos = 0;
        const userEnd = body.indexOf(0, pos);
        if (userEnd === -1) throw new Error('malformed COM_CHANGE_USER');
        const user = body.slice(pos, userEnd).toString('utf8');
        pos = userEnd + 1;
        const lenenc = parseLenenc(body, pos);
        let authResponse = Buffer.alloc(0);
        if (lenenc.value !== null) {
          authResponse = body.slice(pos + lenenc.size, pos + lenenc.size + lenenc.value);
          pos += lenenc.size + lenenc.value;
        } else {
          pos += lenenc.size;
        }
        let db = null;
        if (pos < body.length) {
          const dbEnd = body.indexOf(0, pos);
          if (dbEnd !== -1) {
            db = body.slice(pos, dbEnd).toString('utf8');
          }
        }
        const valid = this.server._checkAuth(user, authResponse, this.seed);
        if (!valid) {
          const deny = this._denyMessage(user, authResponse);
          this._send(errPacket(1045, deny));
          return;
        }
        if (db) {
          if (!this.server._canAccessDb(user, db)) {
            this._send(errPacket(1044, `Access denied for user '${user}' to database '${db}'`));
            return;
          }
          try {
            await this.server._getDatabase(db);
          } catch (e) {
            this._send(errPacket(1049, `Unknown database '${db}'`));
            return;
          }
        }
        // 协议要求 CHANGE USER 重置该连接：关闭全部预处理语句、清会话事务与游标，
        // 与 COM_RESET_CONNECTION 的清理口径一致；否则旧 stmtId 切换后仍可 EXECUTE。
        this._stmts.clear();
        this._stmtSeq = 0;
        this._inTransaction = false;
        this.session.lastInsertId = 0;
        this.session.rowCount = 0;
        this.session.foundRows = 0;
        this.session.sysvars = {};
        this.session.charset = 'utf8mb4';
        this.session.charsetNr = CHARSET_UTF8;
        this.user = user;
        this.session.user = user;
        this.session.host = (this.socket && this.socket.remoteAddress || '').replace(/^::ffff:/, '') || '%';
        this.currentDb = db;
        this.session.currentDb = db;
        this._send(okPacket());
      } catch (e) {
        this._send(errPacket(toMysqlErrno(e), e.message));
      }
    })();
  }

  /** MySQL 8 标准 1045 报文：`Access denied for user 'u'@'h' (using password: YES/NO)`。 */
  _denyMessage(user, authResponse) {
    const host = (this.socket && this.socket.remoteAddress || '').replace(/^::ffff:/, '') || '127.0.0.1';
    const usedPassword = authResponse && authResponse.length > 0 ? 'YES' : 'NO';
    return `Access denied for user '${user}'@'${host}' (using password: ${usedPassword})`;
  }

  async _handleAuth(payload) {
    try {
      if (payload.length < 32) throw new Error('malformed handshake response');
      const caps = payload.readUInt32LE(0);
      // #425：SSLRequest 是仅含 32 字节固定头、无用户名/认证响应的包，
      // 不能按登录包解析。服务端未启用 TLS，回 ERR 并结束握手。
      if ((caps & CLIENT_SSL) && payload.length <= 32) {
        this.server._onSecurityEvent({ type: 'ssl-unsupported', remote: this.socket.remoteAddress });
        this._send(errPacket(1043, 'SSL is not supported by this server'));
        this.socket.end();
        return;
      }
      let pos = 32; // 4 caps + 4 maxpacket + 1 charset + 23 reserved
      // #393：登录包字符集字节（偏移 8）记入会话，作为初始结果集 charsetNr
      if (payload.length > 8) this.session.charsetNr = payload[8] || CHARSET_UTF8;
      const userEnd = payload.indexOf(0, pos);
      if (userEnd === -1) throw new Error('malformed handshake response: missing username');
      this.user = payload.slice(pos, userEnd).toString('utf8');
      pos = userEnd + 1;
      let authResponse = Buffer.alloc(0);
      if (caps & CLIENT_SECURE_CONNECTION) {
        const lenenc = parseLenenc(payload, pos);
        if (lenenc.value === null) { pos += lenenc.size; }
        else {
          authResponse = payload.slice(pos + lenenc.size, pos + lenenc.size + lenenc.value);
          pos += lenenc.size + lenenc.value;
        }
      } else {
        const end = payload.indexOf(0, pos);
        if (end !== -1) {
          authResponse = payload.slice(pos, end);
          pos = end + 1;
        }
      }
      let db = null;
      if (caps & CLIENT_CONNECT_WITH_DB) {
        const dbEnd = payload.indexOf(0, pos);
        if (dbEnd !== -1) {
          db = payload.slice(pos, dbEnd).toString('utf8');
          pos = dbEnd + 1;
        }
      }
      this.currentDb = db;
      this.session.currentDb = db;

      const valid = this.server._checkAuth(this.user, authResponse, this.seed);
      if (!valid) {
        this.authFails++;
        this.server._onSecurityEvent({ type: 'auth-fail', user: this.user, fails: this.authFails, remote: this.socket.remoteAddress });
        if (this.authFails >= this.server.maxAuthFails) {
          this.socket.destroy();
          return;
        }
        this._send(errPacket(1045, this._denyMessage(this.user, authResponse)));
        this.socket.end();
        return;
      }
      this.multiStatements = !!(caps & CLIENT_MULTI_STATEMENTS);
      this.authenticated = true;
      this.session.user = this.user;
      this.session.host = (this.socket && this.socket.remoteAddress || '').replace(/^::ffff:/, '') || '%';
      if (this._authTimer) { clearTimeout(this._authTimer); this._authTimer = null; }
      this._armIdleTimer();
      if (db) {
        if (!this.server._canAccessDb(this.user, db)) {
          this._send(errPacket(1044, `Access denied for user '${this.user}' to database '${db}'`));
          this.socket.end();
          return;
        }
        try {
          // #394：握手指定的库不存在时回 1049 Unknown database，不再隐式建库（与 COM_INIT_DB 一致）
          if (!this.server._dbExists(db)) {
            this._send(errPacket(1049, `Unknown database '${db}'`));
            this.socket.end();
            return;
          }
          await this.server._getDatabase(db);
          this.currentDb = db;
          this.session.currentDb = db;
        } catch (e) {
          this._send(errPacket(1049, `Unknown database '${db}'`));
          this.socket.end();
          return;
        }
      }
      this._send(okPacket());
    } catch (e) {
      this._send(errPacket(1105, 'auth failed: ' + e.message));
      this.socket.end();
    }
  }

  countPlaceholders(sql) {
    let n = 0;
    let inStr = null;
    for (let i = 0; i < sql.length; i++) {
      const c = sql[i];
      if (inStr) {
        if (c === '\\' && i + 1 < sql.length) { i++; continue; }
        if (c === inStr) inStr = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      // P2-4: countPlaceholders 不跳过注释——注释中的 ? 不应计入占位符
      if (c === '-' && sql[i + 1] === '-') {
        while (i < sql.length && sql[i] !== '\n') i++;
        continue;
      }
      if (c === '#') {
        while (i < sql.length && sql[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && sql[i + 1] === '*') {
        i += 2;
        while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (c === '?' && sql[i + 1] === '?') { i++; continue; }
      if (c === '?') n++;
    }
    return n;
  }

  _handleStmtPrepare(body) {
    const sql = body.toString('utf8');
    (async () => {
      try {
        const numParams = this.countPlaceholders(sql);
        // #273：列元数据来自真实 SQL/schema，不能再用 col1/col2 占位
        // H5-34：语法非法的 SQL 解析即抛错，由外层 catch 回 ERR 1064，不注册空句柄
        const stmt = parseSQL(sql);
        const colDefs = [];
        if (stmt && stmt.type === 'select') {
          let schema = null;
          try {
            const eng = await this.server._getDatabase(this.currentDb);
            const from = stmt.from && stmt.from.tables && stmt.from.tables[0];
            if (from && from.table && eng.getTableSchema) schema = await eng.getTableSchema(from.table);
          } catch (e) { schema = null; }
          const cols = stmt.columns || [];
          const colMeta = selectColumnMeta(stmt);
          for (let i = 0; i < cols.length; i++) {
            const c = cols[i];
            const meta = colMeta[i] || {};
            if (c.expr === '*' && schema) {
              for (const [n, d] of Object.entries(schema)) {
                colDefs.push({ name: n, orgName: n, orgTable: meta.orgTable || '', table: null, database: this.currentDb, type: columnTypeFromSchema(d), flags: columnFlags(d), def: d });
              }
              continue;
            }
            const name = c.alias || (typeof c.expr === 'string' ? c.expr : 'col' + (i + 1));
            const def = schema && schema[name];
            const sourceDef = meta.sourceCol ? (schema && schema[meta.sourceCol]) : null;
            const effDef = sourceDef || def;
            let type = columnTypeFromSchema(effDef || {});
            // audit21 S4-10：聚合列不再硬编码 DOUBLE，按 MySQL 口径通告类型码。
            if (c.aggregate) {
              const at = aggregateMysqlType(String(c.aggregate).toUpperCase(), effDef);
              if (at != null) type = at;
            }
            colDefs.push({ name, orgName: meta.orgName || '', orgTable: meta.orgTable || '', table: null, database: this.currentDb, type, flags: columnFlags(effDef), def: effDef });
          }
        }
        const numColumns = colDefs.length;
        const stmtId = ++this._stmtSeq;
        this._stmts.set(stmtId, { sql, numParams, numColumns, columnDefs: colDefs, types: null, longData: new Map(), cursor: null });

        const pkt = Buffer.alloc(12);
        let off = 0;
        pkt[off++] = 0x00;
        pkt.writeUInt32LE(stmtId, off); off += 4;
        pkt.writeUInt16LE(numColumns, off); off += 2;
        pkt.writeUInt16LE(numParams, off); off += 2;
        pkt[off++] = 0x00;
        pkt.writeUInt16LE(0, off);
        this._send(pkt);

        for (let i = 0; i < numParams; i++) {
          this._send(columnDefinition({ name: '?', type: MYSQL_TYPE_VAR_STRING }));
        }
        if (numParams > 0) this._send(eofPacket());
        for (const cd of colDefs) this._send(columnDefinition(cd));
        if (numColumns > 0) this._send(eofPacket());
      } catch (e) {
        const errno = toMysqlErrno(e);
        this._send(errPacket(errno, errno === 1064 ? formatSyntaxError(e, sql) : e.message));
      }
    })();
  }

  _handleStmtClose(body) {
    if (body.length >= 4) {
      const stmtId = body.readUInt32LE(0);
      this._stmts.delete(stmtId);
    }
  }

  // #389：COM_STMT_SEND_LONG_DATA 分片按序累积到语句参数缓冲，待下一次 EXECUTE 消费
  _handleStmtSendLongData(body) {
    if (body.length < 6) return;
    const stmtId = body.readUInt32LE(0);
    const paramNo = body.readUInt16LE(4);
    const stmt = this._stmts.get(stmtId);
    if (!stmt) return;
    const chunk = body.slice(6);
    const acc = stmt.longData.get(paramNo);
    if (acc) acc.push(chunk);
    else stmt.longData.set(paramNo, [chunk]);
    // 协议规定该命令无响应包
  }

  // #391：COM_STMT_RESET 清空参数绑定类型与累积的长数据，下一次 EXECUTE 必须重绑
  _handleStmtReset(body) {
    if (body.length >= 4) {
      const stmtId = body.readUInt32LE(0);
      const stmt = this._stmts.get(stmtId);
      if (!stmt) {
        this._send(errPacket(1243, 'Unknown prepared statement handler (' + stmtId + ') given to mysqld_stmt_reset'));
        return;
      }
      stmt.types = null;
      stmt.longData.clear();
      stmt.cursor = null; // #373
    }
    this._send(okPacket());
  }

  _handleStmtExecute(body) {
    try {
      if (body.length < 9) throw stmtParamError('malformed COM_STMT_EXECUTE');
      const stmtId = body.readUInt32LE(0);
      const stmt = this._stmts.get(stmtId);
      if (!stmt) {
        this._send(errPacket(1243, 'Unknown prepared statement handler (' + stmtId + ') given to mysqld_stmt_execute'));
        return;
      }
      const flags = body[4];
      const useCursor = (flags & 0x03) !== 0; // #373: CURSOR_TYPE_READ_ONLY / FOR_UPDATE
      if (!useCursor) stmt.cursor = null;
      const iteration = body.readUInt32LE(5);
      let values = null;
      if (stmt.numParams > 0) {
        let off = 9;
        const numParams = stmt.numParams;
        const nullBitmapLen = Math.ceil(numParams / 8);
        if (body.length < off + nullBitmapLen) {
          throw stmtParamError(`Incorrect arguments to EXECUTE: expected ${numParams} bound parameters, binding frame is incomplete`);
        }
        const nullBitmap = body.slice(off, off + nullBitmapLen);
        off += nullBitmapLen;
        if (off >= body.length) {
          throw stmtParamError(`Incorrect arguments to EXECUTE: expected ${numParams} bound parameters, binding frame is incomplete`);
        }
        const newParamsBound = body[off];
        off += 1;
        let types = stmt.types;
        if (newParamsBound & 0x01) {
          if (body.length < off + numParams * 2) {
            throw stmtParamError(`Incorrect arguments to EXECUTE: expected ${numParams} parameter types, binding frame is incomplete`);
          }
          types = [];
          for (let i = 0; i < numParams; i++) types.push(body.readUInt16LE(off + i * 2));
          stmt.types = types;
          off += numParams * 2;
        }
        if (!types) throw new Error('Parameter types unknown for prepared statement');
        if (off > body.length) {
          throw stmtParamError(`Incorrect arguments to EXECUTE: expected ${numParams} bound parameters, binding frame is incomplete`);
        }
        values = [];
        for (let i = 0; i < numParams; i++) {
          const isNull = nullBitmap[Math.floor(i / 8)] & (1 << (i % 8));
          if (isNull) { values.push(null); continue; }
          const typeWord = types[i];
          const type = typeWord & 0xff;
          const unsigned = ((typeWord >> 8) & PARAM_UNSIGNED_FLAG) !== 0;
          let parsed;
          try {
            parsed = this._readParamValue(body, off, type, unsigned);
          } catch (rangeErr) {
            throw stmtParamError(`Incorrect arguments to EXECUTE: parameter ${i + 1} exceeds the binary frame`);
          }
          if (parsed.off > body.length) {
            throw stmtParamError(`Incorrect arguments to EXECUTE: parameter ${i + 1} exceeds the binary frame`);
          }
          // #668：驱动把数组参数以 JSON 类型（MYSQL_TYPE_JSON）编码成 JSON 字符串下发，
          // 二进制预处理路径此前把它当标量字符串绑进 IN (?)，整段被当成一个值静默匹配为空。
          // 这里把 JSON 编码的数组还原成 JS 数组，交给后续参数替换按 IN 列表展开；
          // 标量参数不受影响（驱动标量走 VAR_STRING，不进此分支）。
          if (type === MYSQL_TYPE_JSON && typeof parsed.value === 'string') {
            try {
              const decoded = JSON.parse(parsed.value);
              if (Array.isArray(decoded)) values.push(decoded);
              else values.push(parsed.value);
            } catch (_) {
              values.push(parsed.value);
            }
          } else {
            values.push(parsed.value);
          }
          off = parsed.off;
        }
        // #389：累积的 SEND_LONG_DATA 分片优先于 EXECUTE 块内同参数值，消费后清空
        if (stmt.longData.size > 0) {
          for (const [paramNo, chunks] of stmt.longData) {
            if (paramNo >= 0 && paramNo < values.length) {
              values[paramNo] = Buffer.concat(chunks).toString('utf8');
            }
          }
          stmt.longData.clear();
        }
      }
      // #211：COM_STMT_EXECUTE 的结果集恒为二进制格式，即使没有占位符
      this._handleQuery(stmt.sql, values !== null && values.length > 0 ? values : undefined, true, useCursor ? stmt : null);
    } catch (e) {
      // 兜底：二进制帧越界等 JS RangeError 统一归 1210 参数错误，不再包成 1105 ER_UNKNOWN_ERROR
      if (e instanceof RangeError) {
        this._send(errPacket(1210, 'Incorrect arguments to EXECUTE: binary parameter binding frame is incomplete'));
        return;
      }
      this._send(errPacket(toMysqlErrno(e), e.message));
    }
  }

  _readParamValue(buf, off, type, unsigned = false) {
    switch (type) {
      case MYSQL_TYPE_NULL: return { value: null, off };
      case 0x01: { // TINY
        const v = unsigned ? buf.readUInt8(off) : buf.readInt8(off);
        return { value: v, off: off + 1 };
      }
      case 0x02: { // SHORT
        const v = unsigned ? buf.readUInt16LE(off) : buf.readInt16LE(off);
        return { value: v, off: off + 2 };
      }
      case 0x03: { // LONG
        const v = unsigned ? buf.readUInt32LE(off) : buf.readInt32LE(off);
        return { value: v, off: off + 4 };
      }
      case MYSQL_TYPE_INT24: { // #424: MEDIUMINT，3 字节小端
        const v = buf.readUIntLE(off, 3);
        return { value: v, off: off + 3 };
      }
      case MYSQL_TYPE_YEAR: { // #424: YEAR，2 字节小端
        return { value: buf.readUInt16LE(off), off: off + 2 };
      }
      case MYSQL_TYPE_NEWDATE: { // #424: NEWDATE，7 字节日期时间结构
        const year = buf.readUInt16LE(off);
        const mo = buf[off + 2], day = buf[off + 3];
        const hh = buf[off + 4], mi = buf[off + 5], ss = buf[off + 6];
        const value = String(year).padStart(4, '0') + '-' + String(mo).padStart(2, '0') + '-' + String(day).padStart(2, '0')
          + ' ' + String(hh).padStart(2, '0') + ':' + String(mi).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
        return { value, off: off + 7 };
      }
      case 0x08: { // LONGLONG
        const v = unsigned ? buf.readBigUInt64LE(off) : buf.readBigInt64LE(off);
        return { value: Number(v), off: off + 8 };
      }
      case 0x04: { const v = buf.readFloatLE(off); return { value: v, off: off + 4 }; } // FLOAT
      case MYSQL_TYPE_DOUBLE: { const v = buf.readDoubleLE(off); return { value: v, off: off + 8 }; }
      case 0x0a: case 0x07: case 0x0b: case MYSQL_TYPE_DATETIME: { // DATE/TIMESTAMP/DATETIME/TIME
        const len = buf[off];
        off += 1;
        if (len === 0) return { value: null, off };
        let value;
        if (type === 0x0b) { // TIME
          let sign = 1;
          let p = off;
          if (buf[p] !== 0) sign = -1;
          p += 1;
          const days = buf.readUInt32LE(p); p += 4;
          const hour = buf[p++];
          const min = buf[p++];
          const sec = buf[p++];
          value = sign * (days * 24 + hour) + ':' + String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
        } else {
          let p = off;
          const year = buf.readUInt16LE(p); p += 2;
          const month = buf[p++];
          const day = buf[p++];
          let hour = 0, minute = 0, second = 0;
          if (len >= 7) { hour = buf[p++]; minute = buf[p++]; second = buf[p++]; }
          value = String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
          if (len >= 7) value += ' ' + String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0') + ':' + String(second).padStart(2, '0');
        }
        off += len;
        return { value, off };
      }
      case 0xf9: case 0xfa: case 0xfb: case MYSQL_TYPE_BLOB: { // TINY/MEDIUM/LONG/BLOB：保留原始字节
        const { value, off: noff } = readLenencRaw(buf, off);
        return { value, off: noff };
      }
      case MYSQL_TYPE_VAR_STRING: case MYSQL_TYPE_STRING: case 0xf6: { // VAR_STRING / STRING / DECIMAL
        const { value, off: noff } = readLenenc(buf, off);
        return { value, off: noff };
      }
      case 0xf0: { // NULL
        return { value: null, off };
      }
      default: {
        const { value, off: noff } = readLenenc(buf, off);
        return { value, off: noff };
      }
    }
  }

  _handleQuery(sql, values, binary = false, cursorStmt = null) {
    (async () => {
      let activeStmt = null;
      try {
        // #393：SET NAMES <charset> [COLLATE ...] 同时切换 client/connection/results 字符集
        // audit20 S4-09：SET CHARACTER SET <cs> 与 SET NAMES <cs> 等价，一并识别（允许带引号）。
        const namesMatch = sql.match(/^\s*SET\s+(?:NAMES|CHARACTER\s+SET)\s+['"]?([A-Za-z0-9_]+)['"]?(?:\s+COLLATE\s+[A-Za-z0-9_]+)?\s*;?\s*$/i);
        if (namesMatch) {
          const cs = namesMatch[1].toLowerCase();
          this.session.sysvars['character_set_client'] = cs;
          this.session.sysvars['character_set_connection'] = cs;
          this.session.sysvars['character_set_results'] = cs;
          this.session.charset = cs;
          this.session.charsetNr = charsetNrByName(cs);
          this._send(okPacket());
          return;
        }
        const hasParams = values !== undefined && values !== null && values.length > 0;
        const processedSql = hasParams ? applyParams(sql, values) : sql;
        const statements = splitStatements(processedSql);
        // audit17 U3-10：先清掉上一条语句的上下文，再把本次 SQL 绑到 _curStmt，
        // 否则多语句门禁在进入循环前抛错，1064 的 near 片段/statement N/M 会引用旧语句。
        this._stmtCount = statements.length;
        this._curStmt = { si: 0, sql: processedSql };
        if (statements.length > 1 && !this.multiStatements) {
          throw createError('ER_MULTI_STATEMENTS_DISABLED', statements.length, 1);
        }
        if (this.server.address && this.server.address.port != null) {
          this.session.sysvars.port = this.server.address.port;
        }
        for (let si = 0; si < statements.length; si++) {
          const stmtSql = statements[si];
          // audit17 pr5：--log 回调透传到 MySQL 协议；每条语句记录一次，不重复刷。
          this.server._logQuery(stmtSql);
          // audit13 F/05：记录当前语句序号/片段，供批次失败时定位到第 N 条。
          this._curStmt = { si, sql: stmtSql };
          // #210：非末结果必须置 SERVER_MORE_RESULTS_EXISTS，客户端才会继续读下一个结果集
          const status = autocommitStatusBit(this.session)
            | (this._inTransaction ? SERVER_STATUS_IN_TRANS : 0)
            | (si < statements.length - 1 ? SERVER_MORE_RESULTS_EXISTS : 0);
          // #497: mysql.user 虚拟表 —— doc/mysql.md 承诺的内部认证元数据，
          // 引擎没有该物理表，在协议层直接构造结果集，避免误报 1146。
          const mysqlUserMatch = /\bfrom\s+mysql\.user\b/i.exec(stmtSql);
          if (mysqlUserMatch) {
            const selectPart = /^\s*select\s+([\s\S]+)$/i.exec(stmtSql.slice(0, mysqlUserMatch.index));
            // audit17 U3-11：password 列按 MySQL 兼容口径存在但恒为空串（不回显/不回 null）
            const allCols = ['User', 'Host', 'authentication_string', 'password'];
            const selected = selectPart && selectPart[1].trim() !== '*'
              ? selectPart[1].split(',').map(s => s.trim().replace(/^`|`$/g, ''))
              : allCols;
            const auth = this.server.auth;
            const users = auth && typeof auth === 'object' ? Object.keys(auth) : [];
            const host = (this.session && this.session.host) || '%';
            const rows = users.map(u => [u, host, '', '']);
            const pickedRows = rows.map(r => selected.map(c => {
              const idx = allCols.findIndex(x => x.toLowerCase() === String(c).toLowerCase());
              return idx >= 0 ? r[idx] : null;
            }));
            const virtual = { type: 'select', columns: selected, rows: pickedRows };
            const { packets, sequence } = binary
              ? binaryResultSetPacket(virtual, null, this.sequence, status, this.session.charsetNr)
              : resultSetPacket(virtual, null, this.sequence, null, status, this.session.charsetNr);
            this.sequence = sequence;
            this.socket.write(Buffer.concat(packets));
            continue;
          }
          const stmt = parseSQL(stmtSql);
          activeStmt = stmt;
          // 结果集列定义包按 AST 投影列回填 ORG_NAME / ORG_TABLE（别名场景保留原始物理列/表）
          const columnMeta = selectColumnMeta(stmt);
          // audit11 A/07：DCL 统一回未支持错误，不再散落到解析/SET 语法错桶
          assertDclUnsupported(stmtSql);
          // audit11 A/09：只读账号在授权库内拒绝写语句（1044 拒绝访问）
          if (this.server._isReadOnlyUser(this.user) && MYSQL_WRITE_STMT_TYPES.has(stmt.type)) {
            this._send(errPacket(1044, `Access denied for user '${this.user}': account is read-only`));
            continue;
          }
          switch (stmt.type) {
            case 'use': {
              if (!this.server._canAccessDb(this.user, stmt.database)) {
                this._send(errPacket(1044, `Access denied for user '${this.user}' to database '${stmt.database}'`));
                continue;
              }
              // H5-38：库不存在必须回 1049，不在 :memory: 模式下隐式建库并切换
              if (!this.server._dbExists(stmt.database)) {
                this._send(errPacket(1049, `Unknown database '${stmt.database}'`));
                continue;
              }
              try {
                await this.server._getDatabase(stmt.database);
                this.currentDb = stmt.database;
                this.session.currentDb = stmt.database;
                this._send(okPacket(0, 0, status));
              } catch (e) {
                this._send(errPacket(1049, `Unknown database '${stmt.database}'`));
              }
              continue;
            }
            case 'showDatabases': {
              const dbs = await this.server.listDatabases();
              const allowed = this.server._userDbList(this.user);
              const names = allowed === null ? dbs : dbs.filter(n => allowed.includes(n));
              const { packets, sequence } = resultSetPacket({
                type: 'showDatabases', columns: ['Database'], rows: names.map(n => [n]),
              }, null, this.sequence, null, status);
              this.sequence = sequence;
              this.socket.write(Buffer.concat(packets));
              continue;
            }
            case 'createDatabase': {
              if (!this.server._canAccessDb(this.user, stmt.database)) {
                this._send(errPacket(1044, `Access denied for user '${this.user}' to database '${stmt.database}'`));
                continue;
              }
              await this.server.createDatabase(stmt.database, { ifNotExists: stmt.ifNotExists });
              this._send(okPacket(0, 0, status));
              continue;
            }
            case 'dropDatabase': {
              if (!this.server._canAccessDb(this.user, stmt.database)) {
                this._send(errPacket(1044, `Access denied for user '${this.user}' to database '${stmt.database}'`));
                continue;
              }
              await this.server.dropDatabase(stmt.database, { ifExists: stmt.ifExists });
              this._send(okPacket(0, 0, status));
              continue;
            }
            case 'showProcesslist': {
              const rows = [];
              for (const [id, conn] of this.server._connections) {
                const host = conn.socket && conn.socket.remoteAddress
                  ? `${conn.socket.remoteAddress}:${conn.socket.remotePort || 0}` : '%';
                rows.push([
                  id,
                  conn.user || '',
                  host,
                  conn.currentDb || '',
                  'Query',
                  0,
                  '',
                  (conn._curStmt && conn._curStmt.sql) || '',
                ]);
              }
              const { packets, sequence } = resultSetPacket({
                type: 'showProcesslist',
                columns: ['Id', 'User', 'Host', 'db', 'Command', 'Time', 'State', 'Info'],
                rows,
              }, null, this.sequence, null, status);
              this.sequence = sequence;
              this.socket.write(Buffer.concat(packets));
              continue;
            }
            case 'kill': {
              const target = this.server._connections.get(stmt.threadId);
              if (!target) { this._send(errPacket(1094, `Unknown thread id: ${stmt.threadId}`)); continue; }
              if (this.server.auth && target.user !== this.user) {
                this._send(errPacket(1045, 'Access denied; you need the SUPER privilege for this operation'));
                continue;
              }
              this._send(okPacket());
              if (target === this) target.socket.end(); else target.socket.destroy();
              continue;
            }
            case 'showTableStatus': {
              const engine = await this.server._getEngine(this.currentDb);
              const tables = engine.getTables ? engine.getTables() : (engine.tables ? engine.tables() : []);
              const cols = ['Name', 'Engine', 'Version', 'Row_format', 'Rows', 'Avg_row_length',
                'Data_length', 'Max_data_length', 'Index_length', 'Data_free', 'Auto_increment',
                'Create_time', 'Update_time', 'Check_time', 'Collation', 'Checksum',
                'Create_options', 'Comment'];
              const rows = tables.map((t) => [
                t, 'InnoDB', '10', 'Dynamic', 0, 0, 0, 0, 0, 0, null, null, null, null,
                'utf8mb4_general_ci', null, '', '',
              ]);
              const { packets, sequence } = resultSetPacket({
                type: 'showTableStatus', columns: cols, rows,
              }, null, this.sequence, null, status);
              this.sequence = sequence;
              this.socket.write(Buffer.concat(packets));
              continue;
            }
            case 'showEngineStatus': {
              const engineName = stmt.engineName || 'InnoDB';
              const body = `=====================================\n${engineName} status\n=====================================\n`;
              const { packets, sequence } = resultSetPacket({
                type: 'showEngineStatus', columns: ['Status'], rows: [[body]],
              }, null, this.sequence, null, status);
              this.sequence = sequence;
              this.socket.write(Buffer.concat(packets));
              continue;
            }
            default:
              break;
          }
          const routed = await this.server._route(stmt, stmtSql, this.currentDb, this.user);
          const engine = routed.engine;
          const sqlToRun = routed.sql;
          const r = await executeSQL(engine, sqlToRun, {
            allowComments: this.server.allowComments,
            safety: this.server.safety,
            maxStatements: 1,
            session: this.session,
            // information_schema 是服务端全局视图：跨库枚举所有可见库的表/列/索引
            infoSchemaProvider: {
              listDatabases: () => this.server.listDatabases(),
              // audit21 S4-06：内存模式主会话写入共享内嵌引擎，目录自省必须读到同一引擎；
              // 此前 getDatabase 为每个库名另起隔离的空 :memory: 库，导致 isc.tables/columns 恒空。
              // 已显式 CREATE DATABASE 的库仍返回其独立引擎；数据目录模式按库名解析持久化引擎。
              getDatabase: async (name) => {
                if (this.server._databases.has(name)) return this.server._databases.get(name);
                if (this.server._dbDir) return this.server._getDatabase(name);
                return this.server._getEngine(null);
              },
            },
          });
          if (r && r.table) r.database = this.currentDb;
          if (r.type === 'select' || r.type === 'showTables' || r.type === 'showDatabases' || r.type === 'describe'
            || r.type === 'showColumns' || r.type === 'showIndex' || r.type === 'showCreateTable'
            || r.type === 'showVariables' || r.type === 'showStatus' || r.type === 'showGrants' || r.type === 'showWarnings'
            || r.type === 'showProcesslist' || r.type === 'showTableStatus' || r.type === 'showEngineStatus'
            || r.type === 'explain') {
            if (r.type === 'showVariables') {
              // #393：会话 sysvars（如 SET NAMES 写入的 character_set_connection）覆盖内置默认值
              for (const row of r.rows || []) {
                if (Array.isArray(row)) {
                  const key = String(row[0]).toLowerCase();
                  if (this.session.sysvars[key] !== undefined) row[1] = String(this.session.sysvars[key]);
                }
              }
            }
            this.session.foundRows = (r.raw && r.raw.length !== undefined) ? r.raw.length : (r.rows ? r.rows.length : 0);
            let schema = null;
            if (r.table && !/^information_schema\./i.test(String(r.table))) {
              try {
                schema = engine.getTableSchema
                  ? await engine.getTableSchema(r.table)
                  : (engine._schemas ? engine._schemas[r.table] : null);
              } catch (_) {
                // S16：缺失表 getTableSchema 抛 1146；information_schema 等虚拟结果集无物理 schema
                schema = null;
              }
            }
            const { packets, sequence, cursorData } = binary
              ? binaryResultSetPacket(r, schema, this.sequence, status, this.session.charsetNr, !!cursorStmt, columnMeta)
              : resultSetPacket(r, schema, this.sequence, null, status, this.session.charsetNr, columnMeta);
            this.sequence = sequence;
            if (cursorData) cursorStmt.cursor = cursorData; // #373: 保存游标句柄供 FETCH 使用
            this.socket.write(Buffer.concat(packets));
          } else {
            // #372：BEGIN 之后置位，COMMIT/ROLLBACK 之后清零；OK 包按执行后的状态回
            if (r.type === 'begin') this._inTransaction = true;
            else if (r.type === 'commit' || r.type === 'rollback') this._inTransaction = false;
            if (r.type === 'insert') {
              // MySQL 协议 insertId 只承载服务端分配的 AUTO_INCREMENT 序号；
              // 非自增主键（含字符串主键）回传 0，不把键值塞进 OK 包的 lenenc 整数域。
              this.session.lastInsertId = okPacketInsertId(r);
              this.session.rowCount = r.affectedRows;
            } else if (r.type === 'update' || r.type === 'delete' || r.type === 'truncate') {
              this.session.rowCount = r.affectedRows;
            }
            const afterStatus = autocommitStatusBit(this.session)
              | (this._inTransaction ? SERVER_STATUS_IN_TRANS : 0)
              | (si < statements.length - 1 ? SERVER_MORE_RESULTS_EXISTS : 0);
            // audit12 D/08：ODKU 命中冲突行计 matched；值实际变更的行数计 Changed
            let info = '';
            let warnCount = Array.isArray(r.warnings) ? r.warnings.length : 0;
            if (r.type === 'insert' || r.type === 'update' || r.type === 'delete') {
              const matched = r.type === 'insert' && r.duplicateUpdated
                ? r.duplicateUpdated
                : (r.affectedRows || 0);
              const changed = r.duplicateChanged || 0;
              info = `Rows matched: ${matched} Changed: ${changed} Warnings: ${warnCount}`;
            }
            this._send(okPacket(r.affectedRows || 0, okPacketInsertId(r), afterStatus, info, warnCount));
          }
        }
      } catch (e) {
        let msg = e.message;
        const errno = toMysqlErrno(e);
        // audit16 F-11：1064 补 near '<snippet>' at line N 出错位置上下文。
        if (errno === 1064) {
          msg = formatSyntaxError(e, (this._curStmt && this._curStmt.sql) || sql);
        }
        // audit13 F/05：批处理第 N 条失败时，回贴语句在批次中的序号与出错片段。
        if (this._curStmt && this._stmtCount > 1) {
          const { si, sql } = this._curStmt;
          const snippet = String(sql).replace(/\s+/g, ' ').trim().slice(0, 80);
          msg = `${msg} (statement ${si + 1}/${this._stmtCount}: ${snippet})`;
        }
        // audit13 F/05：缺表消息补当前库限定（表名未带库前缀时）。
        // audit16 F-02：保留调用方书写的 `db.table` 限定；路由层剥掉前缀后，
        // 从 AST 原始表引用回填限定库名，不再只回裸表名。
        if (errno === 1146) {
          const qual = statementTableRef(activeStmt);
          if (qual && qual.indexOf('.') !== -1) {
            msg = `Table '${qual}' doesn't exist`;
          } else if (this.currentDb) {
            msg = msg.replace(/Table '([^'.]+)'/, `Table '${this.currentDb}.$1'`);
          }
        }
        this._send(errPacket(errno, msg, e.sqlState));
      }
    })();
  }
}

class MysqlServer {
  constructor(options = {}) {
    this.options = options;
    this.port = options.port ?? 3306;
    this.host = options.host || '127.0.0.1';
    this.user = options.user || null;
    this.password = options.password || null;
    this.auth = options.auth || null;
    // 协议层默认放行写入（与 PG 线协议一致）：只有显式传 safety:true 才开启
    // 破坏性语句 / 堆叠 SQL / 注释注入守卫；未配置时 safety 为 false。
    this.safety = options.safety === true;
    this.allowComments = options.allowComments === true;
    this.maxPacketSize = options.maxPacketSize || 1024 * 1024;
    this.handshakeTimeout = options.handshakeTimeout != null ? options.handshakeTimeout : 10000;
    this.idleTimeout = options.idleTimeout != null ? options.idleTimeout : 300000;
    this.maxAuthFails = options.maxAuthFails || 3;
    this.maxConnections = options.maxConnections || 128;
    this._engine = null;
    this._ownEngine = false;
    this._databases = new Map();
    this._dbDir = options.dataDir && options.dataDir !== ':memory:' ? path.resolve(options.dataDir) : null;
    this._defaultDbName = options.defaultDatabase || 'default';
    this._connectionCounter = 0;
    this._sockets = new Set();
    this._connections = new Map(); // #392: connectionId → MysqlConnection
    this._securityHandler = typeof options.onSecurityEvent === 'function' ? options.onSecurityEvent : null;
    this.onQuery = typeof options.onQuery === 'function' ? options.onQuery : null;
  }

  _onSecurityEvent(event) {
    if (this._securityHandler) {
      // B1: 安全事件处理器自身崩溃不得静默——经 onError 上报，避免入侵检测失效
      try { this._securityHandler(event); }
      catch (e) {
        if (typeof this.options.onError === 'function') {
          try { this.options.onError(e); } catch (_) { /* 回调自身失败不影响协议流程 */ }
        } else if (process.env.JSQL_DEBUG) {
          console.warn('[mysql] security event handler failed:', e.message);
        }
      }
    }
  }

  async _getEngine(dbName) {
    if (dbName) return this._getDatabase(dbName);
    if (this._dbDir) {
      return this._getDatabase(this._defaultDbName, { autoCreate: true });
    }
    if (this._engine) return this._engine;
    if (this.options.engine || this.options.database) {
      this._engine = this.options.engine || this.options.database;
      if (typeof this._engine.start === 'function') await this._engine.start();
    } else {
      this._engine = new Database(this.options.filename || ':memory:');
      if (typeof this._engine.start === 'function') await this._engine.start();
      this._ownEngine = true;
    }
    return this._engine;
  }

  _dbExists(name) {
    if (this._databases.has(name)) return true;
    const dir = this._dbPath(name);
    return !!(dir && fs.existsSync(dir));
  }

  // 语句路由：解析库前缀（db.table）与 SHOW TABLES FROM db，
  // 决定执行引擎，并把 db.table 改写为 table 后交给对应库引擎执行。
  async _route(stmt, sql, currentDb, user) {
    if (stmt.type === 'showTables' && stmt.database) {
      if (user && this.auth && !this._canAccessDb(user, stmt.database)) {
        const err = new Error(`Access denied for user '${user}' to database '${stmt.database}'`);
        err.code = 1044;
        throw err;
      }
      return { engine: await this._getDatabase(stmt.database), sql };
    }
    const tables = [];
    const collect = (s) => {
      if (!s) return;
      if (s.type === 'createTable') tables.push(s.name);
      else if (s.type === 'dropTable') tables.push(s.table);
      else if (s.type === 'insert') tables.push(s.name);
      else if (s.type === 'update') tables.push(s.table);
      else if (s.type === 'delete') tables.push(s.table);
      else if (s.type === 'describe') tables.push(s.table);
      else if (s.type === 'select' && s.from) {
        for (const t of s.from.tables) tables.push(t.table);
        for (const j of s.from.joins) tables.push(j.item.table);
      }
    };
    collect(stmt);
    const isInfoSchema = tables.some(t => t && String(t).toLowerCase().startsWith('information_schema.'));
    if (isInfoSchema) {
      return { engine: await this._getEngine(currentDb), sql };
    }
    let db = null;
    for (const t of tables) {
      if (t && t.indexOf('.') !== -1) {
        const d = t.split('.')[0];
        if (db && d !== db) {
          // audit13 F/05：跨库引用归「不支持的语句形态」1235 / 0A000，不再兜底 1105 / HY000。
          const err = new Error(`Cross-database references are not supported in one statement`);
          err.code = 'ER_NOT_SUPPORTED';
          err.sqlState = '0A000';
          throw err;
        }
        db = d;
      }
    }
    if (db) {
      if (user && this.auth && !this._canAccessDb(user, db)) {
        const err = new Error(`Access denied for user '${user}' to database '${db}'`);
        err.code = 1044;
        throw err;
      }
      if (!this._dbExists(db)) await this.createDatabase(db);
      const engine = await this._getDatabase(db);
      let s = sql;
      for (const t of tables) {
        if (t && t.indexOf('.') !== -1) {
          // #97：每次 s.replace 都会缩短 s（剥掉 db. 前缀），但 offset 是相对当前 s 的。
          // 此前 masked 只基于最初始的完整 s 算一次，后续 replace 的 offset 相对 masked
          // 整体"提前"，掩码守卫误判 → ≥2 个 db.table 时改写错位（错库/错表）。
          // 所以每次替换前必须基于**当前 s** 重算掩码，保证 offset 对齐。
          const masked = _maskStringsAndComments(s);
          const re = new RegExp('\\b' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g');
          s = s.replace(re, (match, offset) => {
            // 如果匹配位置在字符串字面量或注释中，不替换。
            // _maskStringsAndComments 把字符串/注释内的字符置为空格，
            // 因此 masked[offset] === ' ' 表示该位置在字面量/注释里（#31）。
            if (masked[offset] === ' ') return match;
            return t.split('.')[1];
          });
        }
      }
      return { engine, sql: s };
    }
    if (this._dbDir && !currentDb && this.auth && !this._canAccessDb(user, this._defaultDbName)) {
      const err = new Error('No database selected');
      err.code = 1046;
      throw err;
    }
    return { engine: await this._getEngine(currentDb), sql };
  }

  _safeDbName(name) {
    if (typeof name !== 'string' || name.length === 0 || name.length > 64) return false;
    if (!/^[a-zA-Z0-9_$.\-]+$/.test(name)) return false;
    if (name === '.' || name === '..' || name.includes('..')) return false;
    return true;
  }

  _dbPath(name) {
    if (!this._dbDir) return null;
    if (!this._safeDbName(name)) return null;
    return path.join(this._dbDir, name);
  }

  async _getDatabase(name, opts = {}) {
    if (!this._safeDbName(name)) {
      const err = new Error(`Unknown database '${name}'`);
      err.code = 1049;
      throw err;
    }
    if (this._databases.has(name)) return this._databases.get(name);
    const dir = this._dbPath(name);
    if (dir && !fs.existsSync(dir)) {
      if (opts.autoCreate) {
        fs.mkdirSync(dir, { recursive: true });
      } else {
        const err = new Error(`Unknown database '${name}'`);
        err.code = 1049;
        throw err;
      }
    }
    const engine = dir ? new Database(dir, { mode: 'hybrid' }) : new Database(':memory:');
    if (typeof engine.start === 'function') await engine.start();
    this._databases.set(name, engine);
    return engine;
  }

  async listDatabases() {
    let names = [];
    if (this._dbDir && fs.existsSync(this._dbDir)) {
      names = fs.readdirSync(this._dbDir).filter(n => {
        const p = path.join(this._dbDir, n);
        return fs.statSync(p).isDirectory() && this._safeDbName(n);
      });
    }
    for (const n of this._databases.keys()) {
      if (!names.includes(n)) names.push(n);
    }
    // 内存模式下默认引擎不在 _databases 中，仍需列出默认库名（与 _defaultDbName 一致，
    // 不能硬编码幻影库名，否则清单里的库无法 USE）。
    if (!this._dbDir && !names.includes(this._defaultDbName)) names.push(this._defaultDbName);
    return names.sort();
  }

  async createDatabase(name, opts = {}) {
    if (!this._safeDbName(name)) {
      const err = new Error(`Invalid database name '${name}'`);
      err.code = 1105;
      throw err;
    }
    if (this._databases.has(name)) {
      if (opts.ifNotExists) return this._databases.get(name);
      const err = new Error(`Can't create database '${name}'; database exists`);
      err.code = 1007;
      throw err;
    }
    const dir = this._dbPath(name);
    if (dir && fs.existsSync(dir)) {
      if (opts.ifNotExists) return this._getDatabase(name);
      const err = new Error(`Can't create database '${name}'; database exists`);
      err.code = 1007;
      throw err;
    }
    if (dir) fs.mkdirSync(dir, { recursive: true });
    const engine = dir ? new Database(dir, { mode: 'hybrid' }) : new Database(':memory:');
    if (typeof engine.start === 'function') await engine.start();
    this._databases.set(name, engine);
    return engine;
  }

  async dropDatabase(name, opts = {}) {
    if (!this._safeDbName(name)) {
      const err = new Error(`Unknown database '${name}'`);
      err.code = 1049;
      throw err;
    }
    const engine = this._databases.get(name);
    if (!engine) {
      if (opts.ifExists) return;
      const err = new Error(`Can't drop database '${name}'; database doesn't exist`);
      err.code = 1008;
      throw err;
    }
    if (typeof engine.stop === 'function') {
      try { await engine.stop(); } catch (e) {}
    }
    this._databases.delete(name);
    const dir = this._dbPath(name);
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  _userDbList(user) {
    if (!this.auth) return null;
    const entry = this.auth[user];
    if (entry && typeof entry === 'object') {
      if (Array.isArray(entry.databases)) return entry.databases;
      return null;
    }
    // A21-S15-11：纯字符串口令条目（CLI `--auth app:pw` 无库清单）视为未限定库、
    // 全局放行，与 PostgreSQL `_canAccessDb` 兜底口径一致。
    return null;
  }

  _canAccessDb(user, dbName) {
    // 未配置认证：允许访问
    if (!this.auth) return true;
    const list = this._userDbList(user);
    // _userDbList 返回 null 表示该用户有全局访问权限
    if (list === null) return true;
    // audit11 A/04：`databases: ['*']` 通配符表示全局放行（文档示例口径）
    if (list.includes('*')) return true;
    // 空数组表示用户有受限数据库集，dbName 必须明确在列表中
    return list.includes(dbName);
  }

  /** audit11 A/09：账号级只读标记（readOnly: true 或 role: 'readonly'）。 */
  _isReadOnlyUser(user) {
    if (!this.auth) return false;
    const entry = this.auth[user];
    if (!entry || typeof entry !== 'object') return false;
    return entry.readOnly === true || entry.role === 'readonly' || entry.role === 'readOnly';
  }

  async _switchDb(conn, dbName) {
    if (!this._canAccessDb(conn.user, dbName)) {
      const err = new Error(`Access denied for user '${conn.user}' to database '${dbName}'`);
      err.code = 1044;
      throw err;
    }
    // H5-38：库不存在必须回 1049，不能在 :memory: 模式下隐式新建内存引擎并切库（与握手 #394 口径一致）
    if (!this._dbExists(dbName)) {
      const err = new Error(`Unknown database '${dbName}'`);
      err.code = 1049;
      throw err;
    }
    await this._getDatabase(dbName);
    conn.currentDb = dbName;
    conn.session.currentDb = dbName;
  }

  _logQuery(sql) {
    if (!this.onQuery || sql == null) return;
    const text = String(sql).trim();
    if (!text) return;
    try { this.onQuery(text); }
    catch (e) { /* 日志回调失败不得影响协议流程 */ }
  }

  _checkAuth(user, authResponse, seed) {
    if (this.auth) {
      if (!Object.prototype.hasOwnProperty.call(this.auth, user)) return false;
      const entry = this.auth[user];
      const pwd = entry && typeof entry === 'object' ? entry.password : entry;
      if (!pwd) return authResponse.length === 0;
      const pwdHash1 = crypto.createHash('sha1').update(pwd).digest();
      const pwdHash2 = crypto.createHash('sha1').update(pwdHash1).digest();
      const seedHash = crypto.createHash('sha1').update(Buffer.concat([seed, pwdHash2])).digest();
      const expected = Buffer.alloc(20);
      for (let i = 0; i < 20; i++) expected[i] = pwdHash1[i] ^ seedHash[i];
      return authResponse.length === 20 && crypto.timingSafeEqual(expected, authResponse);
    }
    if (this.user === null) {
      // 未配置认证：默认拒绝所有登录（防配置遗漏导致认证旁路）。
      // 仅当显式设置 noAuth: true 时允许无认证连接（仅限本地开发）。
      return this.options.noAuth === true;
    }
    if (user !== this.user) return false;
    if (!this.password) return authResponse.length === 0;
    const pwdHash1 = crypto.createHash('sha1').update(this.password).digest();
    const pwdHash2 = crypto.createHash('sha1').update(pwdHash1).digest();
    const seedHash = crypto.createHash('sha1').update(Buffer.concat([seed, pwdHash2])).digest();
    const expected = Buffer.alloc(20);
    for (let i = 0; i < 20; i++) expected[i] = pwdHash1[i] ^ seedHash[i];
    return authResponse.length === 20 && crypto.timingSafeEqual(expected, authResponse);
  }

  listen(cb) {
    const ready = this._dbDir ? Promise.resolve() : this._getEngine();
    ready.then(() => {
      this._server = net.createServer(socket => {
        if (this._sockets.size >= this.maxConnections) {
          this._onSecurityEvent({ type: 'max-connections', remote: socket.remoteAddress });
          // audit13 F/07：握手前回 1040 Too many connections ERR 包，不再静默 destroy。
          socket.end(rejectConnectionPacket(1040, 'Too many connections'));
          socket.on('finish', () => socket.destroy());
          return;
        }
        const acceptMysql = () => {
          if (socket.destroyed) return;
          this._sockets.add(socket);
          const conn = new MysqlConnection(socket, this);
          this._connections.set(conn.connectionId, conn);
          socket.on('close', () => {
            conn._onClose();
            this._sockets.delete(socket);
            this._connections.delete(conn.connectionId);
          });
        };
        if (this.options.rejectForeignProtocols) {
          // audit17 U7-07：--mysql-only 端口只提供 MySQL 协议。MySQL 客户端在收到
          // 握手前不会发送任何字节，而 PG / Mongo / Redis 客户端会立即发首包；
          // 先嗅探极短窗口：命中其它协议就回该协议可读的错误帧并关闭，避免把
          // MySQL 握手字节喂给 PG 解析器（裸 "Unknown authenticationOk message
          // type" 崩溃）或 Mongo 驱动（按 BSON 解析直到 OOM）。
          // 窗口内没有数据 => 按 MySQL 发握手；若意外是 MySQL 首包也回退给 MySQL。
          let settled = false;
          const finishProbe = (accept, chunk) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeListener('data', onData);
            socket.removeListener('close', onEarlyClose);
            if (accept) {
              if (chunk && chunk.length) socket.unshift(chunk);
              acceptMysql();
            }
          };
          const onData = (chunk) => {
            if (chunk.length >= 1 && (chunk[0] === 0x0a || chunk[0] === 0x0d)) {
              finishProbe(true, chunk);
              return;
            }
            finishProbe(false);
            rejectForeignProtocol(socket, chunk);
          };
          const onEarlyClose = () => finishProbe(false);
          const timer = setTimeout(() => finishProbe(true), this.options.protocolProbeTimeout != null ? this.options.protocolProbeTimeout : 80);
          socket.once('data', onData);
          socket.once('close', onEarlyClose);
          return;
        }
        acceptMysql();
      });
      this._server.once('error', err => {
        if (err && err.code === 'EADDRINUSE') {
          const friendly = new Error(
            `MysqlServer 端口 ${this.port} 已被占用（EADDRINUSE）。` +
            `请换一个空闲端口，或传 port: 0 让系统分配临时端口。`
          );
          friendly.code = 'EADDRINUSE';
          friendly.cause = err;
          if (typeof this.options.onError === 'function') this.options.onError(friendly);
          else if (cb) cb(friendly);
          else console.error('[jsql-neo] mysql server error:', friendly.message);
        } else if (typeof this.options.onError === 'function') this.options.onError(err);
        else if (cb) cb(err);
        else console.error('[jsql-neo] mysql server error:', err.message);
      });
      this._server.listen(this.port, this.host, cb ? () => cb() : undefined);
    }).catch(err => {
      if (cb) cb(err);
      else throw err;
    });
    return this;
  }

  get address() {
    return this._server ? this._server.address() : null;
  }

  close(cb) {
    const done = () => {
      for (const s of this._sockets) s.destroy();
      const stops = [];
      if (this._ownEngine && this._engine && typeof this._engine.stop === 'function') {
        stops.push(this._engine.stop());
      }
      for (const engine of this._databases.values()) {
        if (engine && typeof engine.stop === 'function') stops.push(engine.stop());
      }
      this._databases.clear();
      if (stops.length > 0) {
        Promise.allSettled(stops).then(() => cb && cb());
      } else if (cb) cb();
    };
    if (this._server) {
      // audit17 U7-06：Node 的 server.close() 会等所有已建立连接结束才回调；
      // 此前只在 done() 里 destroy _sockets，等于「等连接关闭后才去关连接」，
      // 有活跃连接时优雅关闭会被拖到宿主超时强杀，engine.stop()/_releaseLock() 来不及跑。
      // 先断开现有 socket，再关监听端口，done() 才能及时 await 引擎落盘并清锁。
      for (const s of this._sockets) { try { s.destroy(); } catch (_) {} }
      this._server.close(() => done());
    } else {
      done();
    }
    return this;
  }
}

function createMysqlServer(options) {
  return new MysqlServer(options || {});
}


// audit17 U7-07：--mysql-only 端口收到非 MySQL 首包时的可读协议错误。
function classifyForeignProtocol(buf) {
  if (!buf || buf.length === 0) return 'unknown';
  if (buf.length >= 16) {
    const opc = buf.readInt32LE(12);
    if (opc === 2012 || opc === 2013 || opc === 2004) return 'mongo';
  }
  if (buf[0] === 0x00) return 'pg';
  return 'redis';
}

function pgProtocolErrorFrame(code, message) {
  const fields = [
    ['S', 'FATAL'], ['V', 'FATAL'], ['C', code], ['M', message],
  ];
  const parts = [];
  for (const [k, v] of fields) {
    parts.push(Buffer.from(k, 'utf8'));
    parts.push(Buffer.from(String(v), 'utf8'));
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(4);
  head.writeInt32BE(4 + body.length, 0);
  return Buffer.concat([Buffer.from('E'), head, body]);
}

function mongoProtocolErrorFrame(buf, message) {
  let bsonDocument;
  try { bsonDocument = require('./mongo_server').bsonDocument; } catch (_) { return null; }
  const doc = bsonDocument({ ok: 0, errmsg: message, code: 8, codeName: 'UnknownError' });
  let reqId = 1;
  let opc = 2013;
  if (buf && buf.length >= 16) {
    reqId = buf.readInt32LE(4) || 1;
    opc = buf.readInt32LE(12);
  }
  if (opc === 2004) {
    // Legacy OP_QUERY -> OP_REPLY
    const head = Buffer.alloc(16);
    const tail = Buffer.alloc(20);
    tail.writeInt32LE(0, 0);        // responseFlags
    tail.writeBigInt64LE(0n, 4);    // cursorID
    tail.writeInt32LE(0, 12);       // startingFrom
    tail.writeInt32LE(1, 16);       // numberReturned
    const total = 16 + 20 + doc.length;
    head.writeInt32LE(total, 0);
    head.writeInt32LE(1, 4);
    head.writeInt32LE(reqId, 8);
    head.writeInt32LE(1, 12);       // OP_REPLY
    return Buffer.concat([head, tail, doc]);
  }
  const head = Buffer.alloc(16);
  const flags = Buffer.alloc(4);
  const kind = Buffer.from([0]);    // OP_MSG section kind 0 (body)
  const total = 16 + 4 + 1 + doc.length;
  head.writeInt32LE(total, 0);
  head.writeInt32LE(1, 4);
  head.writeInt32LE(reqId, 8);
  head.writeInt32LE(2013, 12);      // OP_MSG
  return Buffer.concat([head, flags, kind, doc]);
}

function rejectForeignProtocol(socket, firstChunk) {
  const kind = classifyForeignProtocol(firstChunk);
  const message = '此端口仅提供 MySQL Wire Protocol（--mysql-only），不支持 ' +
    (kind === 'pg' ? 'PostgreSQL' : kind === 'mongo' ? 'MongoDB' : 'Redis/其它') +
    ' 协议；请使用 MySQL 客户端连接，或去掉 --mysql-only 启用单端口多协议嗅探。';
  let frame;
  if (kind === 'pg') {
    frame = pgProtocolErrorFrame('08P01', message);
  } else if (kind === 'mongo') {
    frame = mongoProtocolErrorFrame(firstChunk, message);
  } else {
    frame = Buffer.from(`-ERR ${message}\r\n`, 'utf8');
  }
  try {
    if (frame) socket.end(frame);
    else socket.destroy();
  } catch (_) { try { socket.destroy(); } catch (__) {} }
  // 兜底：对端不读/不关闭时尽快释放连接
  const t = setTimeout(() => { try { socket.destroy(); } catch (_) {} }, 500);
  if (t.unref) t.unref();
}

module.exports = { createMysqlServer, MysqlServer, MysqlConnection, rejectConnectionPacket };
MysqlServer.MYSQL_WRITE_STMT_TYPES = MYSQL_WRITE_STMT_TYPES;
