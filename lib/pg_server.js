/*
 * PostgreSQL wire protocol v3 server for JSQL-NEO.
 *
 * Speaks the PostgreSQL frontend/backend protocol (v3) so that standard
 * PostgreSQL clients (node-postgres, psql, pgAdmin, ...) can connect.
 *
 *   const { PgServer } = require('jsql-neo');
 *   const srv = new PgServer({ port: 5432, dataDir: './data' });
 *   srv.listen();
 *
 * Supported:
 *   - Startup / SSLRequest decline / auth (SCRAM-SHA-256, MD5, cleartext)
 *   - Simple query protocol ('Q') with multiple statements
 *   - Extended query protocol ('P' parse / 'B' bind / 'D' describe / 'E' execute / 'S' sync)
 *   - Transactions (BEGIN/COMMIT/ROLLBACK), prepared statements
 *   - Type OIDs: int4/8, float4/8, bool, text/varchar, date, timestamp, json, uuid
 *   - Multiple databases (schemas) with per-database routing (db.table)
 *   - Multi-user auth: users map + per-database ACL (shared with MysqlServer)
 */
const net = require('net');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const Database = require('./database');
const { executeSQL, parseSQL, assertDclUnsupported } = require('./sql');

// 把字符串字面量 / 行注释内的字符置空，路由剥前缀时避免改到字面量内容。
function _maskStringsAndComments(sql) {
  const chars = String(sql).split('');
  let i = 0;
  while (i < chars.length) {
    const c = chars[i];
    if (c === "'" || c === '"') {
      const quote = c;
      i++;
      while (i < chars.length && chars[i] !== quote) {
        if (chars[i] === '\\' && i + 1 < chars.length) { chars[i] = ' '; chars[i + 1] = ' '; i += 2; }
        else { chars[i] = ' '; i++; }
      }
      if (i < chars.length) i++;
      continue;
    }
    if (c === '-' && chars[i + 1] === '-') {
      while (i < chars.length && chars[i] !== '\n') { chars[i] = ' '; i++; }
      continue;
    }
    i++;
  }
  return chars.join('');
}

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------
const AUTH_OK = 0;
const AUTH_CLEARTEXT = 3;
const AUTH_MD5 = 5;
const AUTH_SCRAM = 10;

const TYPE_OIDS = {
  bool: 16, bytea: 17, char: 1042, bpchar: 1042, int8: 20, int2: 21, int4: 23, text: 25,
  json: 114, jsonb: 3802, float4: 700, float8: 701, numeric: 1700,
    date: 1082, timestamp: 1114, timestamptz: 1184, time: 1083, interval: 1186,
    varchar: 1043, bpchar: 1042, uuid: 2950, serial: 23, bigserial: 20, name: 19, array: 1009
};

function pgSchemaType(def) {
  if (!def) return 'string';
  if (def.intType === 'bigint') return 'bigint';
  if (def.numericType === 'numeric') return 'numeric';
  if (def.rawType) return def.rawType;
  return def.type;
}

// 类型 OID 口径：PostgreSQL 16 pg_type.h（#371）
function pgTypeOid(sqlType) {
  const t = String(sqlType || '').toLowerCase();
  if (/\[\]$/.test(t)) return 1009; // 数组列（引擎未保留元素类型，统一通告 text[] 族 OID）
  switch (t) {
    case 'bigint': case 'int8': case 'bigserial': return 20;
    case 'smallint': case 'int2': return 21;
    case 'integer': case 'int': case 'int4': case 'serial': return 23;
    case 'boolean': case 'bool': return 16;
    case 'bytea': return 17;
    case 'text': case 'string': return 25;
    case 'name': return 19;
    case 'char': case 'bpchar': case 'character': return 1042;
    case 'varchar': case 'character varying': return 1043;
    case 'date': return 1082;
    case 'time': return 1083;
    case 'timestamp': case 'datetime': return 1114;
    case 'timestamptz': return 1184;
    case 'interval': case 'timestamp interval': return 1186;
    case 'real': case 'float4': return 700;
    case 'double': case 'double precision': case 'float': case 'float8': case 'number': return 701;
    case 'numeric': case 'decimal': return 1700;
    case 'json': return 114;
    case 'jsonb': case 'object': return 3802;
    case 'uuid': return 2950;
    case 'inet': return 869;
    case 'cidr': return 650;
    case 'money': return 790;
    case 'bit': return 1560;
    case 'varbit': return 1562;
    case 'xml': return 142;
    case 'point': return 600;
    case 'array': return 1009;           // text[] 兜底（引擎未保留元素类型）
    default: return 1043;
  }
}

// RowDescription.typlen：定长类型给字节宽，变长类型给 -1（#371）
function pgTypeLen(sqlType) {
  const t = String(sqlType || '').toLowerCase();
  if (t === 'boolean' || t === 'bool') return 1;
  if (t === 'smallint' || t === 'int2') return 2;
  if (t === 'integer' || t === 'int' || t === 'int4' || t === 'serial') return 4;
  if (t === 'bigint' || t === 'int8' || t === 'bigserial') return 8;
  if (t === 'real' || t === 'float4') return 4;
  if (t === 'double' || t === 'double precision' || t === 'float' || t === 'float8' || t === 'number') return 8;
  // 保持 #371 既有的 typlen 口径（timestamptz/uuid 等仍通告 -1）
  return -1;
}

// H3-20：按会话 timezone GUC 把 Date 格式化为本地时间串；UTC/无法识别时回退原 UTC 口径
function formatTimestampZone(d, zone) {
  const iso = d.toISOString().replace('T', ' ').slice(0, 19);
  if (!zone || /^utc$/i.test(String(zone))) return iso;
  try {
    const parts = {};
    for (const p of new Intl.DateTimeFormat('en-CA', {
      timeZone: String(zone), hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(d)) parts[p.type] = p.value;
    if (!parts.year || !parts.month) return iso;
    const hour = parts.hour === '24' ? '00' : parts.hour;
    return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
  } catch (e) { return iso; }
}

// PG bytea 存储口径：引擎表以字符串保存二进制字节（latin1 字节串）；
// 直接 Buffer（原生/扩展参数）按原始字节，含 >0xFF 字符的普通 Unicode 文本按 UTF-8。
function pgByteaBuffer(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value && typeof value === 'object' && Buffer.isBuffer(value.bytes)) return Buffer.from(value.bytes);
  const s = String(value);
  return /[^\x00-\xff]/.test(s) ? Buffer.from(s, 'utf8') : Buffer.from(s, 'latin1');
}

// A21-S5-08：按会话时区取 PG 偏移后缀（+00 / +08:00 / -05:00）；UTC 兜底 +00。
function tzOffsetSuffix(d, zone) {
  let mins = 0;
  if (zone && !/^utc$/i.test(String(zone))) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: String(zone), hour12: false, timeZoneName: 'longOffset'
      }).formatToParts(d).find(p => p.type === 'timeZoneName');
      const m = /GMT\s*([+-]?\d{1,2})(?::(\d{2}))?/.exec(parts ? parts.value : '');
      if (m) {
        const sign = /^-/.test(m[1]) ? -1 : 1;
        mins = sign * (Number(m[1]) * 60 + (m[2] ? Number(m[2]) : 0));
      }
    } catch (e) { mins = 0; }
  }
  const sign = mins < 0 ? '-' : '+';
  mins = Math.abs(mins);
  return `${sign}${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

// A21-S5-03：PG 文本数组字面量 `{1,2,3}`；字符串元素加双引号并转义引号/反斜杠。
function pgArrayLiteral(arr) {
  const fmt = (v) => {
    if (v == null) return 'NULL';
    if (Array.isArray(v)) return pgArrayLiteral(v);
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return '"' + String(v).replace(/[\\"]/g, '\\$&') + '"';
  };
  return '{' + arr.map(fmt).join(',') + '}';
}

function pgFormatValue(value, sqlType, opts, charLen) {
  if (value === null || value === undefined) return null;
  const t = String(sqlType || '').toLowerCase();
  // #386：bytea 文本输出按 PG 默认 bytea_output=hex：`\x` + 小写十六进制；
  // H3-20：bytea_output=escape 时按 PG escape 格式（可打印 ASCII 原样，其余八进制转义）。
  if (t === 'bytea') {
    const buf = pgByteaBuffer(value);
    if (opts && String(opts.byteaOutput || '').toLowerCase() === 'escape') {
      let out = '';
      for (const b of buf) {
        if (b === 0x5c) out += '\\\\';
        else if (b >= 32 && b <= 126) out += String.fromCharCode(b);
        else out += '\\' + b.toString(8).padStart(3, '0');
      }
      return out;
    }
    return '\\x' + buf.toString('hex');
  }
  if (t === 'boolean') return value === true || value === 1 || value === 'true' || value === 't' ? 't' : 'f';
  // audit13 A-01：json/jsonb/array 列回读结构化对象必须按 JSON 文本下发，
  // 否则落到兜底 String(value) 变成 "[object Object]"，pg 驱动按 OID JSON.parse 直接报错。
  if (t === 'object' || t === 'json' || t === 'jsonb' || t === 'array' || /\[\]$/.test(t)) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return pgArrayLiteral(value);
    try { return JSON.stringify(value); } catch (e) { return String(value); }
  }
  // A21-S5-08：timestamptz 文本必须带偏移后缀（PG `YYYY-MM-DD HH:MM:SS±TZ`），
  // 否则跨时区客户端按本地时区解析错位；已带偏移的字符串原样透传。
  if (t === 'timestamptz') {
    if (value instanceof Date) {
      return formatTimestampZone(value, opts && opts.timezone) + tzOffsetSuffix(value, opts && opts.timezone);
    }
    if (typeof value === 'number') {
      const ms = value < 1e12 ? value * 1000 : value;
      const d = new Date(ms);
      if (isNaN(d.getTime())) return String(value);
      return formatTimestampZone(d, opts && opts.timezone) + tzOffsetSuffix(d, opts && opts.timezone);
    }
    const s = String(value);
    if (/[+-]\d{2}(?::?\d{2})?$/.test(s) || /Z$/.test(s)) return s;
    const ref = new Date(s);
    return s + tzOffsetSuffix(isNaN(ref.getTime()) ? new Date() : ref, opts && opts.timezone);
  }
  if (value instanceof Date) {
    return formatTimestampZone(value, opts && opts.timezone) + (t === 'timestamp' ? '' : '');
  }
  if (t === 'date') {
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toISOString().slice(0, 10);
  }
  if (t === 'datetime' || t === 'timestamp') {
    // #215：引擎 TIMESTAMP 存 Unix 秒；数值必须按秒还原，不能当毫秒
    if (typeof value === 'number') {
      const ms = value < 1e12 ? value * 1000 : value;
      const d = new Date(ms);
      if (isNaN(d.getTime())) return String(value);
      return formatTimestampZone(d, opts && opts.timezone);
    }
    // DATETIME 在引擎里是 'YYYY-MM-DD HH:MM:SS' 字符串，原样透传，不要二次换算时区
    if (typeof value === 'string') return value;
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return formatTimestampZone(d, opts && opts.timezone);
  }
  // #214：numeric 以十进制字符串下发，避免 double 二次舍入
  if (t === 'numeric' || t === 'decimal') return String(value);
  // S5-09：char(n)/bpchar 短于声明长度时右补尾随空格至 n（PG 口径）。
  if ((t === 'char' || t === 'bpchar') && Number.isFinite(charLen) && charLen > 0) {
    const s = String(value);
    return s.length < charLen ? s.padEnd(charLen, ' ') : s;
  }
  if (typeof value === 'boolean') return value ? 't' : 'f';
  return String(value);
}

// PG text COPY 输出转义：反斜杠/制表/换行/回车 + 其余不可打印字节按八进制 \nnn 转义。
function pgCopyEscapeCell(value) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (code >= 32 && code <= 126) out += ch;
    else out += '\\' + code.toString(8).padStart(3, '0');
  }
  return out;
}

// PG text COPY 入站解码：\\ \t \n \r 与八进制 \nnn（单字节）；\N 为 NULL 由调用方判定。
function pgCopyDecodeCell(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch !== '\\' || i + 1 >= value.length) { out += ch; continue; }
    const nxt = value[i + 1];
    if (/[0-7]/.test(nxt) && i + 3 < value.length && /[0-7]{2}/.test(value.slice(i + 2, i + 4))) {
      out += String.fromCharCode(parseInt(value.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    const map = { '\\': '\\', t: '\t', n: '\n', r: '\r' };
    out += map[nxt] != null ? map[nxt] : nxt;
    i++;
  }
  return out;
}

// #378/#353/#370：解析层不认识的命令由服务端自己处理，Parse 校验时放行。
// SET/SHOW 同样由协议层处理（Parse 只登记语句文本，命令留待执行阶段路由）。
function isPgSpecialCommand(sql) {
  return /^\s*(LISTEN|UNLISTEN|NOTIFY|COPY|SET|SHOW)\b/i.test(String(sql || ''));
}

// #380：按顶层分号切分语句（跳过字符串/注释里的分号），用于判定是否需要隐式事务
function pgSplitStatements(sql) {
  const parts = []; let cur = '';
  let inSingle = false, inDouble = false, inLine = false, inBlock = false;
  const s = String(sql || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (inLine) { cur += c; if (c === '\n') inLine = false; continue; }
    if (inBlock) { cur += c; if (c === '*' && n === '/') { cur += n; i++; inBlock = false; } continue; }
    if (inSingle) { cur += c; if (c === "'") { if (n === "'") { cur += n; i++; } else inSingle = false; } continue; }
    if (inDouble) { cur += c; if (c === '"') { if (n === '"') { cur += n; i++; } else inDouble = false; } continue; }
    if (c === '-' && n === '-') { cur += '-'; cur += '-'; i++; inLine = true; continue; }
    if (c === '/' && n === '*') { cur += '/'; cur += '*'; i++; inBlock = true; continue; }
    if (c === "'") { inSingle = true; cur += c; continue; }
    if (c === '"') { inDouble = true; cur += c; continue; }
    if (c === ';') { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// audit23 A23-S15-01：剥离前导行/块注释与空白后再做写语句判定，避免只读守卫被注释前缀绕过
// （与 sqlite_compat.isWriteSql 同一口径）。
function stripLeadingSqlComments(sql) {
  return String(sql || '').replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, '').trim();
}

const PG_WRITE_STMT_RE = /^(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|TRUNCATE|REPLACE|MERGE|GRANT|REVOKE|VACUUM|ANALYZE)\b/i;

// ---------------------------------------------------------------------------
// Message writer
// ---------------------------------------------------------------------------
class PgBuffer {
  constructor() {
    this.chunks = [];
  }
  raw(buf) { this.chunks.push(buf); return this; }
  c(v) { this.chunks.push(Buffer.from([v & 0xff])); return this; }
  i32(v) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(v, 0);
    this.chunks.push(b);
    return this;
  }
  i16(v) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(v, 0);
    this.chunks.push(b);
    return this;
  }
  str(s) {
    this.chunks.push(Buffer.from(String(s), 'utf8'));
    return this;
  }
  nul() { this.chunks.push(Buffer.from([0])); return this; }
  build() { return Buffer.concat(this.chunks); }
}

/** 帧消息: type + int32 length(含自身4字节) + payload */
function frame(type, payload) {
  const len = 4 + payload.length;
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeInt32BE(len, 1);
  return Buffer.concat([head, payload]);
}

// #374：PG 二进制 numeric — int16 ndigits/weight/sign/dscale + base-10000 数字数组
function pgEncodeNumericBinary(value) {
  let s = String(value == null ? '' : value).trim();
  if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
    const b = Buffer.alloc(8); b.writeDoubleBE(Number(value) || 0, 0); return b;
  }
  let sign = 0;
  if (s[0] === '-') { sign = 0x4000; s = s.slice(1); }
  else if (s[0] === '+') s = s.slice(1);
  let exp = 0;
  const em = /[eE][+-]?\d+$/.exec(s);
  if (em) { exp = Number(s.slice(em.index + 1)); s = s.slice(0, em.index); }
  let [intPart, fracPart = ''] = s.split('.');
  if (exp > 0) intPart += '0'.repeat(exp);
  else if (exp < 0) {
    const digits = intPart + fracPart, cut = -exp;
    if (cut >= digits.length) { intPart = '0'; fracPart = '0'.repeat(cut - digits.length) + digits; }
    else { const pos = digits.length - cut; intPart = digits.slice(0, pos); fracPart = digits.slice(pos); }
  }
  const dscale = fracPart.length;
  const intPad = (4 - (intPart.length % 4)) % 4;
  const fracPad = (4 - (fracPart.length % 4)) % 4;
  const all = '0'.repeat(intPad) + intPart + fracPart + '0'.repeat(fracPad);
  const groups = [];
  for (let i = 0; i < all.length; i += 4) groups.push(Number(all.slice(i, i + 4)));
  let weight = (intPart.length + intPad) / 4 - 1;
  while (groups.length > 1 && groups[0] === 0) { groups.shift(); weight--; }
  while (groups.length > 1 && groups[groups.length - 1] === 0) groups.pop();
  if (groups.length === 1 && groups[0] === 0) { groups.length = 0; weight = 0; }
  const p = new PgBuffer();
  p.i16(groups.length); p.i16(weight); p.i16(sign); p.i16(dscale);
  for (const g of groups) p.i16(g);
  return p.build();
}

function pgDateMillis(value) {
  if (value instanceof Date) return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const ms = Date.parse(String(value));
  return isNaN(ms) ? 0 : ms;
}

function pgTimestampMillis(value) {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value; // #215 引擎存 Unix 秒
  if (value instanceof Date) return value.getTime();
  let s = String(value).trim().replace(' ', 'T');
  if (!/[zZ+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  const ms = Date.parse(s);
  return isNaN(ms) ? 0 : ms;
}

function pgTimeMicros(value) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(String(value));
  if (!m) return 0;
  const frac = m[4] || '';
  const us = frac ? Math.round(Number(frac) * 1e6 / 10 ** frac.length) : 0;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1e6 + us;
}

function pgIntervalMicros(value) {
  if (typeof value === 'number') return BigInt(Math.round(value * 1e6));
  const s = String(value).trim();
  if (/^\d{1,2}:\d{2}:\d{2}/.test(s)) return BigInt(pgTimeMicros(s));
  const um = /^\s*([+-]?\d+(?:\.\d+)?)\s+(microsecond|second|minute|hour|day|month|year)s?/i.exec(s);
  if (um) {
    const n = Number(um[1]);
    switch (um[2].toLowerCase()) {
      case 'microsecond': return BigInt(Math.round(n));
      case 'second': return BigInt(Math.round(n * 1e6));
      case 'minute': return BigInt(Math.round(n * 60 * 1e6));
      case 'hour': return BigInt(Math.round(n * 3600 * 1e6));
      default: return BigInt(0);
    }
  }
  return BigInt(0);
}

// #277/#374：按列的结果格式码编码二进制 DataRow
function pgEncodeBinary(value, type, charLen) {
  const t = String(type || '').toLowerCase();
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (t === 'boolean' || t === 'bool') return Buffer.from([value ? 1 : 0]);
  if (t === 'smallint' || t === 'int2') {
    const b = Buffer.alloc(2); b.writeInt16BE(Number(value) | 0, 0); return b;
  }
  if (t === 'integer' || t === 'int' || t === 'int4' || t === 'serial') {
    const b = Buffer.alloc(4); b.writeInt32BE(Number(value) | 0, 0); return b;
  }
  if (t === 'bigint' || t === 'int8' || t === 'bigserial') {
    const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(value), 0); return b;
  }
  if (t === 'numeric' || t === 'decimal') return pgEncodeNumericBinary(value);
  if (t === 'real' || t === 'float4') {
    const b = Buffer.alloc(4); b.writeFloatBE(Number(value), 0); return b;
  }
  if (t === 'number' || t === 'float' || t === 'float8') {
    const b = Buffer.alloc(8); b.writeDoubleBE(Number(value), 0); return b;
  }
  if (t === 'date') {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Math.floor((pgDateMillis(value) - Date.UTC(2000, 0, 1)) / 86400000), 0);
    return b;
  }
  if (t === 'timestamp' || t === 'timestamptz' || t === 'datetime') {
    const b = Buffer.alloc(8);
    b.writeBigInt64BE(BigInt((pgTimestampMillis(value) - Date.UTC(2000, 0, 1)) * 1000), 0);
    return b;
  }
  // A21-S5-15：二进制 time = int64 微秒（自午夜）；interval = int64 微秒 + int32 天 + int32 月。
  if (t === 'time') {
    const b = Buffer.alloc(8);
    b.writeBigInt64BE(BigInt(pgTimeMicros(value)), 0);
    return b;
  }
  if (t === 'interval') {
    const b = Buffer.alloc(16);
    b.writeBigInt64BE(pgIntervalMicros(value), 0);
    b.writeInt32BE(0, 8);
    b.writeInt32BE(0, 12);
    return b;
  }
  if (t === 'uuid') return Buffer.from(String(value).replace(/-/g, ''), 'hex');
  if (t === 'bytea') {
    if (Buffer.isBuffer(value)) return value;
    if (value && typeof value === 'object' && Buffer.isBuffer(value.bytes)) return Buffer.from(value.bytes);
    const s = String(value);
    // 引擎可能吃掉 SQL 字面量里的反斜杠，兼容 `\x...` 与 `x...` 两种十六进制文本输出
    const hm = /^(?:\\x|x)([0-9a-fA-F]+)$/.exec(s);
    if (hm && hm[1].length % 2 === 0) return Buffer.from(hm[1], 'hex');
    return pgByteaBuffer(value);
  }
  return Buffer.from(pgFormatValue(value, type, null, charLen) === null ? '' : String(pgFormatValue(value, type, null, charLen)), 'utf8');
}

function buildDataRow(values, types, formats, opts, typmods) {
  const p = new PgBuffer();
  p.i16(values.length);
  for (let i = 0; i < values.length; i++) {
    const fmt = formats && formats.length ? (formats.length === 1 ? formats[0] : formats[i]) : 0;
    if (values[i] === null || values[i] === undefined) {
      p.i32(-1);
      continue;
    }
    const typmod = typmods && typmods[i] != null ? typmods[i] : -1;
    const len = typmod > 4 ? typmod - 4 : null;
    const b = fmt === 1
      ? pgEncodeBinary(values[i], types[i], len)
      : Buffer.from(pgFormatValue(values[i], types[i], opts, len) === null ? '' : String(pgFormatValue(values[i], types[i], opts, len)), 'utf8');
    p.i32(b.length);
    p.raw(b);
  }
  return frame(0x44, p.build()); // 'D'
}

// PG typmod 口径：varchar(n)/char(n) → n+4；numeric(p,s) → (p<<16)+s-4；其余 -1。
function pgTypmod(def) {
  if (!def || typeof def !== 'object') return -1;
  const raw = String(def.rawType || '').toLowerCase();
  if ((raw === 'varchar' || raw === 'bpchar' || raw === 'char' || def.type === 'string') &&
      Number.isFinite(Number(def.length)) && def.length > 0) {
    return Number(def.length) + 4;
  }
  if ((raw === 'numeric' || raw === 'decimal' || def.numericType === 'numeric') &&
      Number.isFinite(Number(def.decimalPrecision))) {
    const p = Number(def.decimalPrecision);
    const s = Number.isFinite(Number(def.decimalScale)) ? Number(def.decimalScale) : 0;
    return (p << 16) + s - 4;
  }
  return -1;
}

function buildRowDescription(columns, types, formats, typmods, meta) {
  const p = new PgBuffer();
  p.i16(columns.length);
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    const fmt = formats && formats.length ? (formats.length === 1 ? formats[0] : formats[i]) : 0;
    const m = (meta && meta[i]) || {};
    p.str(c);
    p.nul();
    p.i32(m.tableOid || 0);              // table oid
    p.i16(m.attnum || 0);                // column attnum（1 基起）
    p.i32(pgTypeOid(types[i]));
    p.i16(pgTypeLen(types[i]));  // typlen
    p.i32(typmods && typmods[i] != null ? typmods[i] : -1);  // typmod
    p.i16(fmt === 1 ? 1 : 0);  // format code
  }
  return frame(0x54, p.build()); // 'T'
}

function buildCommandComplete(tag) {
  const p = new PgBuffer();
  p.str(tag).nul();
  return frame(0x43, p.build()); // 'C'
}

// #370：COPY 子协议帧
function buildCopyOutResponse(columns) {
  const p = new PgBuffer();
  p.c(0); p.i16(columns);                       // 整体 text 格式
  for (let i = 0; i < columns; i++) p.i16(0);    // 每列 text 格式
  return frame(0x48, p.build()); // 'H'
}
function buildCopyInResponse(columns) {
  const p = new PgBuffer();
  p.c(0); p.i16(columns);
  for (let i = 0; i < columns; i++) p.i16(0);
  return frame(0x47, p.build()); // 'G'
}
function buildCopyData(buf) { return frame(0x64, buf); } // 'd'
function buildCopyDone() { return frame(0x63, Buffer.alloc(0)); } // 'c'

// #353：后端主动推送的异步通知帧
function buildNotification(pid, channel, payload) {
  const p = new PgBuffer();
  p.i32(pid); p.str(channel).nul(); p.str(payload || '').nul();
  return frame(0x41, p.build()); // 'A'
}

function buildEmptyQuery() {
  return frame(0x49, Buffer.alloc(0)); // 'I'
}

function buildErrorResponse(code, message, severity = 'ERROR', extra = {}) {
  const p = new PgBuffer();
  p.c(0x53); p.str(severity).nul();   // S
  p.c(0x56); p.str(severity).nul();   // V
  p.c(0x43); p.str(code).nul();       // C
  p.c(0x4d); p.str(message).nul();    // M
  // #377：PG 客户端依赖 D/H/P 定位问题；此前这些字段完全不会出现
  if (extra.detail) { p.c(0x44); p.str(extra.detail).nul(); } // D
  if (extra.hint) { p.c(0x48); p.str(extra.hint).nul(); }     // H
  if (extra.position != null && Number.isFinite(Number(extra.position))) {
    p.c(0x50); p.str(String(extra.position)).nul();           // P
  }
  // audit12 D/03：约束/表/列定位字段（n/t/c），23505 唯一冲突回给 ORM/客户端。
  if (extra.constraint) { p.c(0x6e); p.str(extra.constraint).nul(); } // n
  if (extra.table) { p.c(0x74); p.str(extra.table).nul(); }         // t
  if (extra.column) { p.c(0x63); p.str(extra.column).nul(); }       // c
  // S5-10：PG 错误帧定位字段 R(例程)/F(源码文件)/L(行号)，缺省省略，提供即下发。
  if (extra.routine) { p.c(0x52); p.str(extra.routine).nul(); }      // R
  if (extra.file) { p.c(0x46); p.str(extra.file).nul(); }            // F
  if (extra.line != null && Number.isFinite(Number(extra.line))) {
    p.c(0x4c); p.str(String(extra.line)).nul();                    // L
  }
  p.c(0x00);
  return frame(0x45, p.build());      // 'E'
}

function buildNotice(message) {
  const p = new PgBuffer();
  p.c(0x53); p.str('NOTICE').nul();
  p.c(0x56); p.str('NOTICE').nul();
  p.c(0x43); p.str('00000').nul();
  p.c(0x4d); p.str(message).nul();
  p.c(0x00);
  return frame(0x4e, p.build()); // 'N'
}

function buildParameterStatus(name, value) {
  const p = new PgBuffer();
  p.str(name).nul();
  p.str(value).nul();
  return frame(0x53, p.build()); // 'S'
}

function buildReadyForQuery(status = 'I') {
  return frame(0x5a, Buffer.from([status.charCodeAt(0)])); // 'Z'
}

function buildBackendKeyData(pid, secret) {
  const p = new PgBuffer();
  p.i32(pid);
  p.i32(secret);
  return frame(0x4b, p.build()); // 'K'
}

function buildParseComplete() { return frame(0x31, Buffer.alloc(0)); } // '1'
function buildBindComplete() { return frame(0x32, Buffer.alloc(0)); } // '2'
function buildCloseComplete() { return frame(0x33, Buffer.alloc(0)); } // '3'
function buildNoData() { return frame(0x6e, Buffer.alloc(0)); } // 'n'
function buildParameterDesc(paramTypes) {
  const p = new PgBuffer();
  p.i16(paramTypes.length);
  for (const t of paramTypes) p.i32(t);
  return frame(0x74, p.build()); // 't'
}

// #93：PG 二进制参数解码。Bind 的 parameter format code=1 时按参数类型（OID）解码，
// 不能按 UTF-8 文本读。常见 OID：int4=23, int8=20, float8=701, float4=700, bool=16。
// #673：扩展协议下数组参数以 PG 文本形态到达（'{1,3}' / '{"1","3"}'）。
// 绑定到 = ANY($1) 这类集合谓词前，先解码成 JS 数组，否则整体被当成
// 一个字符串字面量参与等值比较，集合匹配恒为空。
function decodePgBoundArray(value) {
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return value;
  const inner = s.slice(1, -1).trim();
  if (inner === '') return [];
  // audit12 D/07：jsonb/json 参数的对象文本同样以 `{}` 包裹，但顶层是键值结构。
  // 此前花括号启发式把 JSON 对象剥外层括号再按逗号切开，导致列值数不匹配或乱码。
  // 能解析成 JSON 对象的一律原样透传给 jsonb 列；PG 数组元素是标量/引号串，
  // 不会是 JSON 对象，JSON.parse 必然失败，仍走下面的数组解码。
  if (inner.includes(':')) {
    let parsed = null;
    try { parsed = JSON.parse(s); } catch (_) { parsed = null; }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return value;
  }
  return inner.split(',').map((x) => {
    const t = x.trim().replace(/^"(.*)"$/, '$1').replace(/''/g, "'");
    if (/^-?\d+$/.test(t)) return Number(t);
    if (/^-?\d+\.\d+$/.test(t)) return Number(t);
    return t;
  });
}

function decodeBinaryParam(buf, typeOid) {
  if (typeOid === 23) return buf.length >= 4 ? buf.readInt32BE(0) : null;          // int4
  if (typeOid === 20) return buf.length >= 8 ? buf.readBigInt64BE(0) : null;       // int8
  if (typeOid === 21) return buf.length >= 2 ? buf.readInt16BE(0) : null;          // int2
  if (typeOid === 701) return buf.length >= 8 ? buf.readDoubleBE(0) : null;        // float8
  if (typeOid === 700) return buf.length >= 4 ? buf.readFloatBE(0) : null;         // float4
  if (typeOid === 16) return buf.length >= 1 ? buf[0] !== 0 : null;                // bool
  if (typeOid === 1082) return buf.length >= 4 ? buf.readInt32BE(0) : null;        // date (int32 days)
  if (typeOid === 1114 || typeOid === 1184) {                                       // timestamp / timestamptz (int64 usec)
    return buf.length >= 8 ? buf.readBigInt64BE(0) : null;
  }
  if (typeOid === 2950) return Buffer.from(buf);                                   // uuid（16 字节原始值）
  if (typeOid === 1700) return buf.toString('utf8');                                 // numeric：二进制按文本形态交付
  // bytea=17；pg 驱动 Parse 未声明参数 OID 时 pt=0，但二进制参数仍可能是 BYTEA。
  // 未知 OID 的二进制参数必须保留原始字节，不能按 UTF-8 解码成 U+FFFD。
  if (typeOid === 17 || typeOid === 0) return Buffer.from(buf);
  return buf.toString('utf8');
}

// ---------------------------------------------------------------------------
// SCRAM-SHA-256 (RFC 5802 / RFC 7677) — server side
// ---------------------------------------------------------------------------
function base64encode(buf) { return Buffer.from(buf).toString('base64'); }
function base64decode(s) { return Buffer.from(s, 'base64'); }

function parseScramMessage(str) {
  const out = {};
  for (const part of String(str).split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx)] = part.slice(idx + 1);
  }
  return out;
}

function scramPrepare(password) {
  const salt = crypto.randomBytes(16);
  const iterations = 4096;
  // StoredKey / ServerKey (RFC 5802 §3)
  const saltedPassword = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
  const clientKey = crypto.createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = crypto.createHash('sha256').update(clientKey).digest();
  const serverKey = crypto.createHmac('sha256', saltedPassword).update('Server Key').digest();
  return { salt, iterations, storedKey, serverKey };
}

/** 生成 server-first 消息（server nonce = client nonce + 随机后缀） */
function scramServerFirst(clientNonce, cred) {
  const serverNonce = clientNonce + crypto.randomBytes(18).toString('base64url');
  return { serverNonce, sf: `r=${serverNonce},s=${base64encode(cred.salt)},i=${cred.iterations}` };
}

/** 验证 client-final 消息，返回 server-final 消息 */
function scramVerify(clientFirstBare, serverNonce, clientFinal, cred) {
  const cf = parseScramMessage(clientFinal);
  const nonce = String(cf.r).split(',')[0];
  if (nonce !== serverNonce) {
    throw new Error('invalid-proof: nonce mismatch');
  }
  const proof = base64decode(cf.p);
  // client-first bare: 去掉 GS2 header（gs2-header + authzid 两段）
  const bare = String(clientFirstBare).split(',').slice(2).join(',');
  const authMessage = bare + ',' + `r=${serverNonce},s=${base64encode(cred.salt)},i=${cred.iterations}` + ',' + clientFinal.slice(0, clientFinal.indexOf(',p='));
  const clientSignature = crypto.createHmac('sha256', cred.storedKey).update(Buffer.from(authMessage, 'utf8')).digest();
  const clientKey = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) clientKey[i] = proof[i] ^ clientSignature[i];
  if (crypto.createHash('sha256').update(clientKey).digest().toString('base64') !== cred.storedKey.toString('base64')) {
    throw new Error('invalid-proof');
  }
  const serverSignature = crypto.createHmac('sha256', cred.serverKey).update(Buffer.from(authMessage, 'utf8')).digest();
  return { verifier: base64encode(serverSignature), nonce };
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

// R18-D6：SQL 级 PREPARE/EXECUTE/DEALLOCATE 的实参切分与字面量解析。
function pgSqlError(code, message) {
  const err = new Error(message);
  err.sqlState = code;
  err.code = code;
  return err;
}
function pgSplitExecuteArgs(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  let cur = '', depth = 0, quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (quote) {
      cur += c;
      if (c === quote) {
        if (n === quote) { cur += n; i++; }
        else quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === '(') { depth++; cur += c; continue; }
    if (c === ')') { depth--; cur += c; continue; }
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (quote) throw pgSqlError('42601', 'unterminated quoted string in EXECUTE arguments');
  out.push(cur.trim());
  return out;
}
function pgParseExecuteArg(tok) {
  const s = String(tok || '').trim();
  if (/^null$/i.test(s)) return null;
  if (/^true$/i.test(s)) return true;
  if (/^false$/i.test(s)) return false;
  if (/^'.*'$/s.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^[+-]?\d+$/.test(s)) {
    const bi = BigInt(s);
    return (bi >= -9007199254740991n && bi <= 9007199254740991n) ? Number(bi) : bi;
  }
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return Number(s);
  if (/^[+-]?inf(inity)?$/i.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
  throw pgSqlError('42601', `syntax error in EXECUTE argument near '${s}'`);
}

class PgConnection {
  constructor(socket, server) {
    this.socket = socket;
    this.server = server;
    this.buffer = Buffer.alloc(0);
    this._extendedBatch = false; // #381
    this._skipUntilSync = false; // #552：批次出错后丢弃消息直到 Sync
    this._copyIn = null;         // #370：COPY FROM STDIN 状态
    this.authenticated = false;
    this.user = null;
    this.database = null;
    // #375/#376：会话 GUC 表，启动包回填、SET 更新并广播 ParameterStatus
    this._guc = {
      application_name: '',
      search_path: 'public',
      client_encoding: 'UTF8',
      server_encoding: 'UTF8',
      DateStyle: 'ISO, MDY',
      integer_datetimes: 'on',
      standard_conforming_strings: 'on',
      timezone: 'UTC',
      bytea_output: 'hex'
    };
    this._scram = null;
    this._scramClientFirst = null;
    this._scramServerFirst = null;
    this._scramCred = null;
    this._prepared = new Map();   // name -> { sql, paramTypes }
    this._sqlPrepared = new Map(); // R18-D6：SQL 级 PREPARE name [(types)] AS ... 会话表
    this._portal = new Map();     // name -> { values }
    this._listenChannels = new Set(); // #353：本连接订阅的频道
    this._inTransaction = false;
    this._txAborted = false;
    this._localGucSnapshot = null;   // SET LOCAL 事务前取值快照，COMMIT/ROLLBACK 恢复
    this._deferRfq = false;          // 多语句批处理内延迟 ReadyForQuery 到整批结束
    this._txId = null;
    this._pid = 0;
    this._secret = 0;
    this._startupDone = false;
    this._waitingSslRestart = false;
    this._msgQueue = [];
    this._processing = false;
    this._idleTimer = null;
    this._authTimer = null;
    // audit13 F-03：握手认证超时定时器（未认证套接字到期销毁），与 MySQL 口径一致。
    if (server.handshakeTimeout > 0) {
      this._authTimer = setTimeout(() => {
        if (!this.authenticated) {
          this.server._onSecurityEvent({ type: 'auth-timeout', user: this.user, remote: this.socket.remoteAddress });
          this.socket.destroy();
        }
      }, server.handshakeTimeout);
      this._authTimer.unref();
    }
    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('error', () => {});
    this.socket.on('close', () => this._onClose());
    this._armIdleTimer();
  }

  // audit13 F-03：空闲超过 idleTimeout 的已认证会话由服务端销毁（连接注册表与归属引擎随 close 回收）。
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

  _onClose() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (this._authTimer) { clearTimeout(this._authTimer); this._authTimer = null; }
    this.server._sockets.delete(this.socket);
    // audit11 A/03：会话中途断线时回滚引擎侧未提交的事务，避免孤儿事务槽位
    // 永久占用、阻塞后续会话 BEGIN（XX000 Transaction already in progress）。
    try {
      // audit12 F/01/F/02：清理路径用 peek 取既有引擎，不惰性重建（避免断线逐出后又被回滚路径塞回注册表）。
      const engine = typeof this.server._peekEngine === 'function'
        ? this.server._peekEngine(this.database)
        : this._getEngine();
      Promise.resolve(engine).then(engine => {
        if (engine && typeof engine.hasActiveTx === 'function' && engine.hasActiveTx()) {
          if (typeof engine.rollbackTx === 'function') engine.rollbackTx();
          else if (typeof engine.rollback === 'function') engine.rollback();
        }
      }).catch(() => { /* 收尾失败不得影响断开流程 */ });
    } catch (e) { /* 收尾失败不得影响断开流程 */ }
    this._inTransaction = false;
    this._txAborted = false;
    if (this._pid && this._secret) {
      this.server._backends.delete(this._pid + ':' + this._secret); // #379
    }
    if (this._listenChannels) { // #353
      for (const ch of this._listenChannels) {
        const set = this.server._channels.get(ch);
        if (set) { set.delete(this); if (set.size === 0) this.server._channels.delete(ch); }
      }
    }
  }

  _send(buf) {
    if (!this.socket.destroyed) this.socket.write(buf);
  }

  // 多语句/扩展协议批次内可延迟 RFQ 到整批结束；单语句路径照常立即下发。
  _emitRfq() {
    if (!this._deferRfq) this._send(buildReadyForQuery(this._rfqStatus()));
  }

  _onData(chunk) {
    this._armIdleTimer();
    const max = this.server.maxMessageSize;
    if (this.buffer.length + chunk.length > max * 2) {
      this.socket.destroy();
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this._startupDone || this._waitingSslRestart) {
      // 首消息: 长度 + 协议号（SSLRequest 拒绝后客户端重发的 startup 也是无类型消息）
      if (this.buffer.length < 4) return;
      const len = this.buffer.readInt32BE(0);
      if (len < 8 || len > max) {
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < len) return;
      const body = this.buffer.slice(0, len);
      this.buffer = this.buffer.slice(len);
      this._startupDone = true;
      this._handleStartup(body);
      return;
    }
    for (;;) {
      if (this.buffer.length < 5) break;
      // PG 帧: type(1) + int32 length(含自身4字节, 不含type) + payload
      const len = this.buffer.readInt32BE(1);
      if (len < 4 || len > max) {
        this._send(buildErrorResponse('08P01', 'invalid or oversized protocol message length'));
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < 1 + len) break;
      const type = this.buffer[0];
      const body = this.buffer.slice(5, 1 + len);
      this.buffer = this.buffer.slice(1 + len);
      if (!this.authenticated) {
        // 认证阶段消息（SASLInitialResponse 'p' / SASLResponse 'p'）
        if (type === 0x70) {
          this._handleAuthMessage(body);
        } else {
          this._authError();
          this.socket.end();
          return;
        }
        continue;
      }
      this._pending = (this._pending || Promise.resolve()).then(async () => {
        try {
          // #552：批次内任一消息出错后，丢弃剩余消息直到 Sync，只允许一个 ErrorResponse
          if (this._skipUntilSync) {
            if (type === 0x53) { // 'S' Sync：结束丢弃状态并回 ReadyForQuery
              this._skipUntilSync = false;
              this._extendedBatch = false;
              this._send(buildReadyForQuery(this._rfqStatus()));
            }
            return;
          }
          if (type === 0x51) { // 'Q' simple query（async）
            await this._handleSimpleQuery(body.toString('utf8').replace(/\0$/, ''));
          } else {
            await this._handleMessage(type, body);
          }
        } catch (e) {
          const frame = this._pgErrorFrame(e);
          this._send(buildErrorResponse(frame.code, frame.message, 'ERROR', frame.extra));
          // #381：扩展协议错误不能在 Sync 之前发 ReadyForQuery，否则 Sync 再发一帧 → 双 Z
          if (!this._extendedBatch) this._send(buildReadyForQuery(this._rfqStatus()));
          else this._skipUntilSync = true; // #552：等待 Sync，期间所有消息丢弃
        }
      });
    }
    if (this._pending) this._pending.catch(() => {});
  }

  _authError() {
    this._send(buildErrorResponse('28000', 'pg_hba.conf rejects connection: no authentication attempted'));
    this.socket.end();
  }

  _handleStartup(body) {
    const version = body.readInt32BE(4);
    // #379：CancelRequest 在新建连接上发送，载荷 pid+secret 必须匹配活动后端
    if (version === 80877102) {
      if (body.length >= 16) {
        const pid = body.readInt32BE(8);
        const secret = body.readInt32BE(12);
        const target = this.server._backends.get(pid + ':' + secret);
        if (target) target._cancelRequested = true; // 只给匹配后端打取消标记
      }
      this.socket.end(); // 取消连接本身不回任何帧
      return;
    }
    if (version === 80877103) {
      // SSLRequest: 拒绝后客户端重发 startup
      this._send(Buffer.from([0x4e]));
      this._startupDone = false;
      this._waitingSslRestart = true;
      return;
    }
    this._waitingSslRestart = false;
    if (version !== 196608) {
      this._send(buildErrorResponse('0A000', `unsupported protocol version ${version}`));
      this.socket.end();
      return;
    }
    let pos = 8;
    const params = {};
    while (pos < body.length) {
      const nameEnd = body.indexOf(0, pos);
      if (nameEnd < 0) break;
      const name = body.toString('utf8', pos, nameEnd);
      pos = nameEnd + 1;
      if (name === '') break;
      const valEnd = body.indexOf(0, pos);
      if (valEnd < 0) break;
      params[name] = body.toString('utf8', pos, valEnd);
      pos = valEnd + 1;
    }
    this.user = params.user || 'postgres';
    this.database = params.database || this.user;
    // #376：保留启动包携带的会话参数，认证后随 ParameterStatus 回填
    for (const k of ['application_name', 'search_path', 'client_encoding', 'DateStyle', 'timezone', 'standard_conforming_strings']) {
      if (params[k] !== undefined) this._guc[k] = params[k];
    }
    // S5-06：启动包 `options` 携带命令行风格 `-c name=value`（及 `--name=value`）会话选项，
    // 拆出 GUC 并入会话表，认证后随 ParameterStatus 回填。
    if (params.options) this._parseStartupOptions(params.options);
    this._pid = 10000 + (this.server._connSeq++ % 8000);
    this._secret = Math.floor(Math.random() * 0x7fffffff);
    this._startAuth();
  }

  _startAuth() {
    // U4-09：未配置任何认证（无 auth、无 options.user 且未显式 noAuth）属于「认证未配置」，
    // 按文档 SQLSTATE 口径归 28000 invalid_authorization_specification；
    // 配置了认证但用户/口令不匹配才归 28P01 invalid_password。
    const anyAuthConfigured = !!(this.server.auth || this.server.options.user || this.server.noAuth);
    if (!anyAuthConfigured) {
      this._send(buildErrorResponse('28000',
        'pg_hba.conf rejects connection: no authentication configured on this server (configure auth or pass noAuth: true)'));
      this.socket.end();
      return;
    }
    const password = this.server._userPassword(this.user);
    if (password === undefined) {
      // 已配置认证但用户不存在：与 PG 一样不区分「用户不存在/口令错」，回 28P01
      this._send(buildErrorResponse('28P01', `password authentication failed for user "${this.user}"`));
      this.socket.end();
      return;
    }
    if (this.server.noAuth) {
      // audit11 A/01：显式 `noAuth: true` 才放行；未配置认证且未开启 noAuth 时已在上面拒绝。
      this._completeAuth();
      return;
    }
    if (password === null || password === '') {
      // audit11 A/02：配置了空口令的账号不再无条件 trust；走明文口令交换，
      // 只放行空响应（与 MySQL `!pwd → authResponse 必须为空` 对齐），非空口令拒绝。
      this._authMethod = 'cleartext';
      const p = new PgBuffer(); p.i32(AUTH_CLEARTEXT);
      this._send(frame(0x52, p.build()));
      return;
    }
    // #336：默认 SCRAM，文档承诺的明文/MD5 通过 authMethod 显式启用
    const entry = this.server.auth && this.server.auth[this.user];
    const method = String((entry && typeof entry === 'object' && entry.authMethod)
      || this.server.options.authMethod || 'scram').toLowerCase();
    if (method === 'cleartext' || method === 'password') {
      this._authMethod = 'cleartext';
      const p = new PgBuffer(); p.i32(AUTH_CLEARTEXT);
      this._send(frame(0x52, p.build())); // 'R' AuthenticationCleartextPassword
      return;
    }
    if (method === 'md5') {
      this._authMethod = 'md5';
      this._md5Salt = crypto.randomBytes(4);
      const p = new PgBuffer(); p.i32(AUTH_MD5); p.raw(this._md5Salt);
      this._send(frame(0x52, p.build())); // 'R' AuthenticationMD5Password + salt
      return;
    }
    this._authMethod = 'scram';
    // SCRAM-SHA-256（PG 13+ 默认）
    this._scramCred = scramPrepare(password);
    // AuthenticationSASL (code 10): int32 code + mechanism list (each nul-terminated) + extra nul
    const p = new PgBuffer();
    p.i32(AUTH_SCRAM);
    p.str('SCRAM-SHA-256').nul();
    p.c(0x00);
    this._send(frame(0x52, p.build())); // 'R'
    this._scramStage = 'first';
  }

  _handleAuthMessage(body) {
    const expected = this.server._userPassword(this.user);
    if (this._authMethod === 'cleartext') {
      const received = body.toString('utf8').replace(/\0+$/, '');
      if (received === expected) this._completeAuth();
      else { this._send(buildErrorResponse('28P01', 'password authentication failed for user "' + this.user + '"')); this.socket.end(); }
      return;
    }
    if (this._authMethod === 'md5') {
      // PG/ libpq 口径：inner = md5(password || username)，salt 只参与外层哈希
      const inner = crypto.createHash('md5').update(Buffer.concat([Buffer.from(String(expected), 'utf8'), Buffer.from(String(this.user), 'utf8')])).digest('hex');
      const want = 'md5' + crypto.createHash('md5').update(inner + this._md5Salt.toString('hex'), 'utf8').digest('hex');
      if (body.toString('utf8').replace(/\0+$/, '') === want) this._completeAuth();
      else { this._send(buildErrorResponse('28P01', 'password authentication failed for user "' + this.user + '"')); this.socket.end(); }
      return;
    }
    if (this._scramStage === 'first') {
      // SASLInitialResponse: mechanism(nul) + int32 dataLen + client-first
      const mechEnd = body.indexOf(0);
      let dataStart = mechEnd + 1;
      let clientFirst = '';
      let dataLen = 0;
      if (dataStart + 4 <= body.length) {
        dataLen = body.readInt32BE(dataStart);
        clientFirst = body.toString('utf8', dataStart + 4, dataStart + 4 + dataLen);
      }
      this._scramClientFirst = clientFirst;
      // client-first 中提取 client nonce：`n,,n=user,r=<nonce>`
      const cfm = parseScramMessage(clientFirst);
      const sf = scramServerFirst(String(cfm.r || ''), this._scramCred);
      this._scramServerFirst = sf.sf;
      this._scramNonce = sf.serverNonce;
      this._scramStage = 'final';
      // AuthenticationSASLContinue (code 11): int32 code + server-first-message
      // 注意：data 不带尾随 nul（真实 PG 用 pq_sendbytes，node-pg 按 length-8 读取）
      const sb = new PgBuffer();
      sb.i32(11);
      sb.str(this._scramServerFirst);
      this._send(frame(0x52, sb.build())); // 'R'
      return;
    }
    // SASLResponse: client-final-message (纯数据)
    const clientFinal = body.toString('utf8');
    try {
      const res = scramVerify(this._scramClientFirst, this._scramNonce, clientFinal, this._scramCred);
      // AuthenticationSASLFinal (code 12): int32 code + server-final-message（无尾随 nul）
      const sf = new PgBuffer();
      sf.i32(12);
      sf.str('v=' + res.verifier);
      this._send(frame(0x52, sf.build())); // 'R'
      this._completeAuth();
    } catch (e) {
      this._send(buildErrorResponse('28P01', 'password authentication failed for user "' + this.user + '"'));
      this.socket.end();
    }
  }

  _completeAuth() {
    if (!this.server._canAccessDb(this.user, this.database)) {
      // audit12 D/02：区分两种情形——库本不存在回 3D000（invalid_catalog_name）；
      // 库存在但用户无 CONNECT 权限回 42501（insufficient_privilege）。
      // 此前两者合并成 28000 + “does not exist”，与 MySQL 1044 口径也不对齐。
      if (this.server._dbExists(this.database)) {
        this._send(buildErrorResponse('42501', `permission denied for database "${this.database}"`));
      } else {
        this._send(buildErrorResponse('3D000', `database "${this.database}" does not exist`));
      }
      this.socket.end();
      return;
    }
    this.authenticated = true;
    if (this._authTimer) { clearTimeout(this._authTimer); this._authTimer = null; }
    this._armIdleTimer();
    this._send(frame(0x52, (() => { const p = new PgBuffer(); p.i32(AUTH_OK); return p.build(); })()));
    this._send(buildParameterStatus('server_version', '16.4 (jsql-neo ' + this.server.version + ')'));
    this._send(buildParameterStatus('server_encoding', this._guc.server_encoding));
    this._send(buildParameterStatus('client_encoding', this._guc.client_encoding));
    this._send(buildParameterStatus('DateStyle', this._guc.DateStyle));
    this._send(buildParameterStatus('integer_datetimes', this._guc.integer_datetimes));
    this._send(buildParameterStatus('standard_conforming_strings', this._guc.standard_conforming_strings));
    // #376：启动包提交的会话参数（含空 application_name）认证后回填
    this._send(buildParameterStatus('application_name', this._guc.application_name || ''));
    this._send(buildParameterStatus('search_path', this._guc.search_path || 'public'));
    // PG 启动握手标准状态：当前库名、会话时区、bytea 文本输出格式；
    // 客户端/驱动据此判定会话时区与 bytea 文本形态。
    this._send(buildParameterStatus('database', this.database || ''));
    this._send(buildParameterStatus('TimeZone', this._guc.timezone || 'UTC'));
    this._send(buildParameterStatus('bytea_output', this._guc.bytea_output || 'hex'));
    this._send(buildBackendKeyData(this._pid, this._secret));
    // #379：下发 BackendKeyData 时登记 pid/secret → 连接，供 CancelRequest 校验
    this.server._backends.set(this._pid + ':' + this._secret, this);
    this._send(buildReadyForQuery('I'));
  }

  _getEngine() {
    return this.server._getEngine(this.database);
  }

  /**
   * audit11 A/06：解析语句里的 `db.table` 限定名，路由到对应库引擎并先过库级 ACL；
   * 无权访问回 42501（insufficient_privilege，MySQL 口径 1044），而不是把限定名
   * 当成本库一张不存在的表报 42P01。与 MySQL `MysqlServer._route()` 对齐。
   */
  async _routeEngine(sql) {
    // audit15 D-03：按 AST 收集 FROM/JOIN 限定表名做库路由，避免把别名限定的
    // 列引用（c.relnamespace、n.oid）误判成跨库 db.table；与 MySQL 侧路由口径对齐。
    let stmt = null;
    try { stmt = parseSQL(sql, 'pg'); } catch (_) { stmt = null; }
    const tables = [];
    const collect = (s) => {
      if (!s) return;
      if (s.from) {
        for (const t of s.from.tables || []) if (t && t.table) tables.push(t.table);
        for (const j of s.from.joins || []) if (j.item && j.item.table) tables.push(j.item.table);
      }
      if (s.table) tables.push(s.table);
      if (s.name) tables.push(s.name);
    };
    collect(stmt);
    // S5-07：public 是默认 schema（与 information_schema/pg_catalog 同属 schema 限定），
    // 不得被当成跨库 db.table 路由到幻影引擎。
    const SCHEMA_HEADS = new Set(['information_schema', 'pg_catalog', 'excluded', 'public']);
    const dbs = new Set();
    for (const t of tables) {
      if (!t || t.indexOf('.') === -1) continue;
      const head = t.split('.')[0].toLowerCase();
      if (SCHEMA_HEADS.has(head)) continue;
      dbs.add(t.split('.')[0]);
    }
    const dbList = [...dbs];
    // 剥掉 `db.` / `public.` 前缀，避免下游把限定名当成本库表名（跳过字符串字面量/注释位置）
    const stripPrefix = (src, db) => {
      let out = src;
      const qualifiedRe = /\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\b/g;
      const seen = new Set();
      let q;
      while ((q = qualifiedRe.exec(src))) {
        if (seen.has(q[0])) continue;
        seen.add(q[0]);
        const dot = q[0].indexOf('.');
        const d = q[0].slice(0, dot), t = q[0].slice(dot + 1);
        const dl = d.toLowerCase();
        if (dl !== db && dl !== 'public') continue;
        const esc = q[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp('\\b' + esc + '\\b', 'g'), t);
      }
      return out;
    };
    if (dbList.length === 0) return { engine: await this._getEngine(), sql: stripPrefix(sql, null) };
    if (dbList.length > 1) {
      const err = new Error('Cross-database references are not supported in one statement');
      err.sqlState = '42P01';
      throw err;
    }
    const db = dbList[0];
    if (this.server.auth && !this.server._canAccessDb(this.user, db)) {
      const err = new Error(`Access denied for user '${this.user}' to database '${db}'`);
      err.sqlState = '42501';
      err.code = 1044;
      throw err;
    }
    const engine = await this.server._getEngine(db);
    return { engine, sql: stripPrefix(sql, db) };
  }

  async _handleMessage(type, body) {
    switch (type) {
      case 0x50: { // 'P' parse
        this._extendedBatch = true;
        const parts = this._splitCStrings(body);
        const name = parts[0], sql = parts[1];
        const nParams = body.readInt16BE(this._cstringLen(body, 0) + this._cstringLen(body, this._cstringLen(body, 0)));
        const paramTypes = [];
        let off = this._cstringLen(body, 0) + this._cstringLen(body, this._cstringLen(body, 0)) + 2;
        for (let i = 0; i < nParams; i++) { paramTypes.push(body.readInt32BE(off)); off += 4; }
        // #378：Parse 阶段做语法校验，非法 SQL 回 ErrorResponse 且不写入 _prepared
        if (!isPgSpecialCommand(sql)) {
          try {
            this.server._parseForDescribe(sql, this.database);
          } catch (e) {
            const m = String((e && e.message) || '');
            const pm = /at position (\d+)/.exec(m);
            this._send(buildErrorResponse(this._pgErrorCode(e), m, 'ERROR', { position: pm ? Number(pm[1]) : undefined }));
            return;
          }
        }
        // audit7 H3-21：命名 prepared statement 必须先显式 Close 才能被另一条 Parse 重定义；
        // 未 Close 即同名 Parse 属于对象生命周期违例，报错而非静默覆盖。无名语句（''）可自由重定义。
        if (name && this._prepared.has(name)) {
          throw new Error(`prepared statement "${name}" already exists`);
        }
        this._prepared.set(name, { sql, paramTypes });
        this._send(buildParseComplete());
        break;
      }
      case 0x42: { // 'B' bind
        this._extendedBatch = true;
        const n0 = this._cstringLen(body, 0);
        const portal = body.toString('utf8', 0, n0 - 1);
        const stmtName = body.toString('utf8', n0, n0 + this._cstringLen(body, n0) - 1);
        const stmt = this._prepared.get(stmtName);
        if (!stmt) throw new Error(`prepared statement "${stmtName}" does not exist`);
        // audit7 H3-21：命名 portal 必须先显式 Close 才能被另一条 Bind 重定义；无名 portal（''）可自由重定义。
        if (portal && this._portal.has(portal)) {
          throw new Error(`portal "${portal}" already exists`);
        }
        let off = n0 + this._cstringLen(body, n0);
        const nFormats = body.readInt16BE(off); off += 2;
        if (nFormats < 0) throw new Error('invalid Bind format count');
        const formats = [];
        for (let i = 0; i < nFormats; i++) { formats.push(body.readInt16BE(off)); off += 2; }
        const nValues = body.readInt16BE(off); off += 2;
        if (nValues < 0) throw new Error('invalid Bind parameter count');
        const values = [];
        for (let i = 0; i < nValues; i++) {
          const vlen = body.readInt32BE(off); off += 4;
          if (vlen === -1) { values.push(null); continue; }
          if (vlen < 0 || off + vlen > body.length) {
            // audit7 H3-23：帧内参数长度超出消息体属协议违例 → 08P01 protocol_violation
            const err = new Error('invalid Bind parameter length');
            err.sqlState = '08P01';
            throw err;
          }
          const fmt = formats.length > 0 ? formats[Math.min(i, formats.length - 1)] : 0;
          // #93：fmt=1（binary）时按参数类型解码，此前一律按 UTF-8 文本读导致二进制参数错乱。
          const pt = (stmt.paramTypes && stmt.paramTypes[i]) || 0;
          const raw = body.slice(off, off + vlen);
          values.push(fmt === 1 ? decodeBinaryParam(raw, pt) : body.toString('utf8', off, off + vlen));
          off += vlen;
        }
        // #276：Bind 参数个数必须与 SQL 里的 $n 占位符数量一致
        const maxParam = (String(stmt.sql).match(/\$(\d+)/g) || [])
          .reduce((mx, tok) => Math.max(mx, Number(tok.slice(1)) || 0), 0);
        if (nValues !== maxParam) {
          const err = new Error(`bind message supplies ${nValues} parameters, but prepared statement requires ${maxParam}`);
          err.sqlState = '08P01';
          throw err;
        }
        // #277：Bind 末尾还有结果格式码列表（0=text，1=binary）
        const resultFormats = [];
        if (off + 2 <= body.length) {
          const nResultFormats = body.readInt16BE(off); off += 2;
          for (let i = 0; i < nResultFormats && off + 2 <= body.length; i++) {
            resultFormats.push(body.readInt16BE(off)); off += 2;
          }
        }
        this._portal.set(portal, { values, stmt, resultFormats });
        this._send(buildBindComplete());        break;
      }
      case 0x44: // 'D' describe
        this._extendedBatch = true;
        this._handleDescribe(body);
        break;
      case 0x45: { // 'E' execute
        this._extendedBatch = true;
        const portalName = body.toString('utf8', 0, this._cstringLen(body, 0) - 1);
        const portal = this._portal.get(portalName);
        if (!portal) throw new Error(`portal "${portalName}" does not exist`);
        return this._execute(portal);
      }
      case 0x43: // 'C' close
        this._extendedBatch = true;
        this._handleClose(body);
        break;
      case 0x53: // 'S' sync
        this._extendedBatch = false;
        this._send(buildReadyForQuery(this._rfqStatus()));
        break;
      case 0x64: // 'd' CopyData（#370）
        if (this._copyIn) this._copyIn.chunks.push(Buffer.from(body));
        break;
      case 0x63: // 'c' CopyDone（#370）
        if (this._copyIn) await this._finishCopyIn(false);
        break;
      case 0x66: // 'f' CopyFail（#370）
        if (this._copyIn) await this._finishCopyIn(true);
        break;
      case 0x46: // 'F' function call
        this._send(buildErrorResponse('0A000', 'function call not supported'));
        // audit9 A9-C#1：ErrorResponse 后必须补发 ReadyForQuery，否则客户端在 RFQ 上永久挂起；
        // 扩展协议批次内沿用 #552 口径，等 Sync 再回 RFQ。
        if (!this._extendedBatch) this._send(buildReadyForQuery(this._rfqStatus()));
        else this._skipUntilSync = true;
        break;
      case 0x58: // 'X' terminate
        this.socket.end();
        break;
      case 0x48: // 'H' Flush：PG 规范里是把已排队输出冲刷给前端的控制消息，无排队输出时为空操作，不回错误
        break;
      default:
        this._send(buildErrorResponse('0A000', `unsupported message type ${String.fromCharCode(type)}`));
        // audit9 A9-C#1：未知消息类型报错后同样补发 ReadyForQuery。
        if (!this._extendedBatch) this._send(buildReadyForQuery(this._rfqStatus()));
        else this._skipUntilSync = true;
        break;
    }
  }

  _cstringLen(buf, start) {
    const idx = buf.indexOf(0, start);
    return idx === -1 ? buf.length - start : idx - start + 1;
  }

  _splitCStrings(buf) {
    const parts = [];
    let off = 0;
    while (off < buf.length) {
      const idx = buf.indexOf(0, off);
      if (idx === -1) { parts.push(buf.toString('utf8', off)); break; }
      parts.push(buf.toString('utf8', off, idx));
      off = idx + 1;
    }
    return parts;
  }

  _handleDescribe(body) {
    const kind = body[0];
    // #254：名称解析 off-by-one。
    // _cstringLen(body, 1) 返回「从 start=1 起到 NUL 的长度（含 NUL）」，
    // 而 toString 的 end 是相对 buffer 起点的**绝对**位置。
    // 此前写成 _cstringLen(body,1)-1 → 少 1 字节 → 's1' 被读成 's'、
    // 单字符名 's' 被读成空串，导致「预编译语句不存在」。
    const name = body.toString('utf8', 1, this._cstringLen(body, 1));
    if (kind === 0x53) { // 'S' statement
      const stmt = this._prepared.get(name);
      if (!stmt) throw new Error(`prepared statement "${name}" does not exist`);
      // #309：无参语句 ParameterDescription 应为 paramCount=0；A21-S5-06 合并 CAST 推断
      const inferred = this._inferParamTypes(stmt.sql);
      const declared = stmt.paramTypes || [];
      const pCount = Math.max(declared.length, inferred.length);
      const paramOids = [];
      for (let i = 0; i < pCount; i++) paramOids.push(declared[i] || inferred[i] || 0);
      this._send(buildParameterDesc(paramOids));
      const cols = this._describeCols(stmt.sql);
      // #352：_describeCols 返回 { columns, types } 对象，此前误判 cols.length 恒为 undefined，
      // 导致 SELECT 的 Describe statement 一律回 NoData，从不发 RowDescription。
      if (cols && cols.columns && cols.columns.length > 0) {
        this._send(buildRowDescription(cols.columns, cols.types, null, null, cols.meta));
      } else {
        this._send(buildNoData());
      }
    } else if (kind === 0x50) { // 'P' portal
      const portal = this._portal.get(name);
      if (!portal) throw new Error(`portal "${name}" does not exist`);
      const cols = this._describeCols(portal.stmt.sql);
      if (cols && cols.columns && cols.columns.length > 0) {
        const fmts = this._columnFormats(cols.columns.length, portal.resultFormats);
        this._send(buildRowDescription(cols.columns, cols.types, fmts, null, cols.meta));
      } else {
        this._send(buildNoData());
      }
    } else {
      // audit7 H3-24：kind 只能是 'S'(0x53) / 'P'(0x50)；非法 kind 回协议违例错误，
      // 不得两个分支都不命中而静默吞掉，否则客户端等待描述帧时挂起。
      const err = new Error('invalid Describe message kind');
      err.sqlState = '08P01';
      throw err;
    }
  }

  _handleClose(body) {
    const kind = body[0];
    // #254：与 _handleDescribe 同样的 off-by-one（名称少读 1 字节）
    const name = body.toString('utf8', 1, this._cstringLen(body, 1));
    if (kind === 0x53) { // 'S' 关闭预处理语句：级联关闭绑定到它的 portal（#493）
      const stmt = this._prepared.get(name);
      this._prepared.delete(name);
      if (stmt) {
        for (const [portalName, portal] of this._portal) {
          if (portal.stmt === stmt) this._portal.delete(portalName);
        }
      }
    } else if (kind === 0x50) {
      this._portal.delete(name);
    } else {
      // 与 _handleDescribe 对齐：Close 消息 kind 仅允许 'S'(statement)/'P'(portal)，
      // 其余值属协议违例，回 08P01 protocol_violation，不能静默回 CloseComplete。
      const err = new Error('invalid Close message kind');
      err.sqlState = '08P01';
      throw err;
    }
    this._send(buildCloseComplete());
  }

  // A21-S5-06：ParameterDescription 按 CAST($n::type) 推断参数 OID；客户端 Parse 未
  // 显式声明（OID 0）的位置用 AST 推断值填充，推断不出仍回 0（unspecified）。
  _inferParamTypes(sql) {
    const out = [];
    try {
      const parsed = this.server._parseForDescribe(sql, this.database);
      const stmts = Array.isArray(parsed) ? parsed : [parsed];
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'cast' && node.expr && node.expr.type === 'column' && /^\$(\d+)$/.test(node.expr.name || '')) {
          const idx = Number(RegExp.$1) - 1;
          out[idx] = pgTypeOid(this._astType(node, null));
          return;
        }
        for (const k of Object.keys(node)) {
          const v = node[k];
          if (Array.isArray(v)) v.forEach(visit);
          else if (v && typeof v === 'object') visit(v);
        }
      };
      stmts.forEach(visit);
    } catch (e) { /* 解析失败时回退纯声明 OID */ }
    return out;
  }

  /** 预描述 SELECT 结果列（不执行） */
  _describeCols(sql) {
    try {
      const stmt = this.server._parseForDescribe(sql, this.database);
      if (!stmt || stmt.type !== 'select') return null;
      // S5-05：收集 FROM/JOIN 各表 schema，JOIN 右表列不再回退 text；前缀→schema 映射。
      // A21-S5-09：无 FROM 的 SELECT 常量/参数表达式（SELECT 1 / SELECT $1::int4）
      // 同样要回 RowDescription，不再强制要求存在基表 schema（sources 可为空）。
      const sources = [];
      const addSource = (item) => {
        if (!item || !item.table) return;
        const schema = this.server._tableSchema(this.database, item.table);
        if (!schema) return;
        sources.push({ prefix: String(item.alias || item.table).toLowerCase(), schema, table: item.table });
      };
      if (stmt.from) {
        for (const t of stmt.from.tables || []) addSource(t);
        for (const j of stmt.from.joins || []) if (j && j.item) addSource(j.item);
      }
      const INTERNAL_COLS = new Set(['_softdelete', '_deleted', '_rid']);
      const columns = [];
      const types = [];
      const meta = [];
      const splitQual = (ref) => {
        const s = String(ref || '');
        if (!s.includes('.')) return { qual: null, bare: s };
        const dot = s.lastIndexOf('.');
        return { qual: s.slice(0, dot).toLowerCase(), bare: s.slice(dot + 1) };
      };
      const lookup = (qual, bare) => {
        for (const s of sources) {
          if (qual && s.prefix !== qual) continue;
          if (bare && Object.prototype.hasOwnProperty.call(s.schema, bare)) return s;
        }
        return null;
      };
      const push = (outName, node, qual, bare, typeOverride) => {
        if (!outName) return;
        if (INTERNAL_COLS.has(String(outName).toLowerCase())) return;
        columns.push(outName);
        const src = lookup(qual, bare);
        // 限定引用（a.id）把裸列名交给 _astType，避免在 schema 里按 `a.id` 查不到类型。
        const typeNode = (node && node.type === 'column') ? Object.assign({}, node, { name: bare }) : node;
        if (typeOverride) types.push(typeOverride);
        else if (src) types.push(this._astType(typeNode, src.schema));
        else types.push(this._astType(typeNode, sources[0] ? sources[0].schema : null));
        if (src && bare) {
          const attnum = Object.keys(src.schema).indexOf(bare) + 1;
          meta.push({ tableOid: this.server._tableOid(this.database, src.table), attnum: attnum > 0 ? attnum : 0 });
        } else {
          meta.push({ tableOid: 0, attnum: 0 });
        }
      };
      const schema0 = sources[0] ? sources[0].schema : null;
      for (const c of stmt.columns || []) {
        if (c.scalar) {
          const node = c.scalar;
          const raw = node.name || node.column || node.table;
          const { qual, bare } = splitQual(raw);
          push(c.alias || bare || this._exprName(node) || '?column?', node, qual, bare);
        } else if (c.aggregate) {
          push(c.alias || String(c.aggregate).toLowerCase(), null, null, null, this._aggregateType(c, schema0));
        } else if (c.expr === '*') {
          if (sources[0]) {
            for (const name of Object.keys(sources[0].schema)) {
              push(name, { type: 'column', name }, sources[0].prefix, name);
            }
          }
        } else if (c.expr) {
          const { qual, bare } = splitQual(c.expr);
          push(c.alias || bare, { type: 'column', name: bare }, qual, bare);
        }
      }
      if (columns.length === 0) return null;
      return { columns, types, meta };
    } catch (e) {
      return null;
    }
  }

  _exprName(node) {
    if (!node) return null;
    if (node.type === 'func') return String(node.name || '').toLowerCase();
    if (node.type === 'column') return node.name;
    if (node.type === 'cast') return this._exprName(node.expr);
    return null;
  }

  // 聚合列（COUNT/SUM/AVG/MIN/MAX/...）返回类型口径对齐 PG pg_type.h。
  _aggregateType(col, schema) {
    const n = String(col.aggregate || '').toUpperCase();
    const argNode = col.column || (col.scalar && (col.scalar.args && col.scalar.args[0])) || col.scalar;
    const argType = argNode ? this._astType(argNode, schema) : 'string';
    switch (n) {
      case 'COUNT': return 'bigint';
      case 'AVG': return 'numeric';
      case 'SUM': return this._sumType(argType);
      case 'MIN':
      case 'MAX': return argType === 'string' ? 'string' : argType;
      default: return 'string';
    }
  }

  _sumType(argType) {
    if (['integer', 'int', 'int2', 'int4', 'serial'].includes(argType)) return 'bigint';
    if (['bigint', 'int8', 'bigserial'].includes(argType)) return 'numeric';
    if (['real', 'float4'].includes(argType)) return 'real';
    if (['double', 'number', 'float8'].includes(argType)) return 'double';
    return 'numeric';
  }

  _funcType(node, schema) {
    const n = String(node.name || '').toUpperCase();
    const args = Array.isArray(node.args) ? node.args : [];
    const argType = args[0] ? this._astType(args[0], schema) : 'string';
    switch (n) {
      case 'COUNT': return 'bigint';
      case 'AVG': return 'numeric';
      case 'SUM': return this._sumType(argType);
      case 'MIN':
      case 'MAX': return argType === 'string' ? 'string' : argType;
      case 'NOW':
      case 'CURRENT_TIMESTAMP':
      case 'LOCALTIMESTAMP': return 'timestamptz';
      case 'CURRENT_TIME':
      case 'LOCALTIME':
      case 'CURTIME': return 'time';
      case 'CURRENT_DATE':
      case 'CURDATE': return 'date';
      case 'ABS': return argType === 'string' ? 'integer' : argType;
      case 'ROUND': return 'numeric';
      case 'LENGTH':
      case 'CHAR_LENGTH':
      case 'CHARACTER_LENGTH':
      case 'OCTET_LENGTH':
      case 'LEN': return 'integer';
      case 'LOWER':
      case 'UPPER':
      case 'TRIM':
      case 'LTRIM':
      case 'RTRIM':
      case 'SUBSTRING':
      case 'SUBSTR':
      case 'CONCAT':
      case 'COALESCE': return 'text';
      default: return 'string';
    }
  }

  _arithType(node, schema) {
    if (node.type === 'concat') return 'text';
    const lt = this._astType(node.left, schema);
    const rt = this._astType(node.right, schema);
    if (lt === 'numeric' || rt === 'numeric') return 'numeric';
    if (lt === 'double' || rt === 'double') return 'double';
    if (lt === 'real' || rt === 'real') return 'real';
    if (lt === 'bigint' || rt === 'bigint') return 'bigint';
    if (lt === 'integer' && rt === 'integer') return 'integer';
    if (lt !== 'string') return lt;
    if (rt !== 'string') return rt;
    return 'string';
  }

  _astType(node, schema) {
    if (!node) return 'string';
    switch (node.type) {
      case 'column': {
        const name = node.name || node.column || node.table;
        const def = schema && schema[name];
        if (def == null) return 'string';
        return typeof def === 'string' ? def : pgSchemaType(def);
      }
      case 'array': return 'array';
      case 'cast': {
        // audit17 U4-11：解析器把目标类型放在 dataType（如 INT/DOUBLE），不是 to
        // A21-S5-03：支持 `::int[]` / `::text[]` 等数组类型转换（返回 array）
        const rawDt = String(node.dataType || node.to || '').toLowerCase().trim();
        const isArray = /\[\]$/.test(rawDt);
        const dt = rawDt.replace(/\[\]$/, '');
        let scalar = 'text';
        if (/^bigint|^int8|bigserial/.test(dt)) scalar = 'bigint';
        else if (/interval/.test(dt)) scalar = 'interval';
        else if (/int|serial/.test(dt)) scalar = 'integer';
        else if (/bool/.test(dt)) scalar = 'boolean';
        else if (/double|float8/.test(dt)) scalar = 'double';
        else if (/real|float4/.test(dt)) scalar = 'real';
        else if (/numeric|decimal/.test(dt)) scalar = 'numeric';
        else if (/jsonb/.test(dt)) scalar = 'jsonb';
        else if (/json/.test(dt)) scalar = 'json';
        else if (/timestamptz|timestamp.*time\s*zone/.test(dt)) scalar = 'timestamptz';
        else if (/timestamp|datetime/.test(dt)) scalar = 'timestamp';
        else if (/date/.test(dt)) scalar = 'date';
        else if (/time/.test(dt)) scalar = 'time';
        else if (/bytea/.test(dt)) scalar = 'bytea';
        else if (/uuid/.test(dt)) scalar = 'uuid';
        else if (/char|varchar|text|string/.test(dt)) scalar = 'text';
        return isArray ? 'array' : scalar;
      }

      case 'func': return this._funcType(node, schema);
      case 'compare': return 'boolean';
      case 'arith':
      case 'binary':
      case 'concat': return this._arithType(node, schema);
      case 'negate': return this._astType(node.operand, schema);
      case 'literal':
      case 'value': {
        if (typeof node.value === 'boolean') return 'boolean';
        if (typeof node.value === 'bigint') return 'bigint';
        if (typeof node.value === 'number') return Number.isInteger(node.value) ? 'integer' : 'double';
        return 'string';
      }
      default: return 'string';
    }

  }

  _inferValueType(v) {
    if (v === null || v === undefined) return 'string';
    if (typeof v === 'boolean') return 'boolean';
    if (typeof v === 'bigint') return 'bigint';
    if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'double';
    if (v instanceof Date) return 'timestamp';
    if (typeof v === 'object') return 'jsonb';
    return 'string';
  }

  // #370：服务器端 COPY TO STDOUT，发 H + d* + c + CommandComplete
  async _handleCopyOut(table) {
    const engine = await this._getEngine();
    const res = await executeSQL(engine, `SELECT * FROM ${table}`, {
      dialect: 'pg', safety: false, session: { currentDb: this.database, connectionId: this._pid }
    });
    const r = (Array.isArray(res) ? res : [res])[0] || {};
    const cols = r.columns || [];
    this._send(buildCopyOutResponse(cols.length));
    for (const row of r.rows || []) {
      const line = row.map((v) => v === null || v === undefined ? '\\N' : pgCopyEscapeCell(v)).join('\t') + '\n';
      this._send(buildCopyData(Buffer.from(line, 'utf8')));
    }
    this._send(buildCopyDone());
    this._send(buildCommandComplete(`COPY ${(r.rows || []).length}`));
  }

  // #370：COPY FROM STDIN 进入 Copy 状态，先回 G，等 CopyData/CopyDone。
  // 表不存在时按 PG 口径先回 42P01，不进入 Copy 状态。
  _startCopyIn(table, columns) {
    const cleanTable = String(table).replace(/"/g, '');
    const schema = this.server._tableSchema(this.database, cleanTable);
    if (!schema) {
      this._send(buildErrorResponse('42P01', `relation "${cleanTable}" does not exist`));
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    const colNames = columns
      ? String(columns).split(',').map((x) => x.trim().replace(/"/g, '')).filter(Boolean)
      : null; // 未显式列清单时省略 INSERT 列子句，由引擎填充自增主键等隐式列
    this._copyIn = { table: cleanTable, columns: colNames, chunks: [] };
    this._send(buildCopyInResponse(colNames ? colNames.length : Object.keys(schema).length));
  }

  async _finishCopyIn(failed) {
    const copy = this._copyIn;
    if (!copy) return;
    this._copyIn = null;
    if (failed) {
      this._send(buildErrorResponse('57014', 'COPY FROM STDIN failed'));
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    const text = Buffer.concat(copy.chunks).toString('utf8');
    // audit9 A9-C#2：COPY 文本行可以以 \r\n 或 \n 结束，行尾 \r 属于换行符不属于数据，
    // 先剥掉每行尾部原始 \r，避免末列残留字面回车。
    const lines = text.split('\n').filter((l) => l.length > 0 && l !== '\\.')
      .map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
    const engine = await this._getEngine();
    // COPY 是单条语句：整批纳入一个事务，全部成功才提交，任一失败整批回滚。
    const hasTx = engine && typeof engine.beginTx === 'function' && typeof engine.rollbackTx === 'function';
    let tx = null;
    if (hasTx) tx = await engine.beginTx();
    let inserted = 0;
    try {
      const colClause = copy.columns && copy.columns.length ? ` (${copy.columns.join(', ')})` : '';
      for (const line of lines) {
        const cells = line.split('\t').map((v) => v === '\\N' ? null : pgCopyDecodeCell(v));
        const literals = cells.map((v) => v === null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'").join(', ');
        await executeSQL(engine, `INSERT INTO ${copy.table}${colClause} VALUES (${literals})`, {
          dialect: 'pg', safety: false, session: { currentDb: this.database, connectionId: this._pid }
        });
        inserted++;
      }
      if (hasTx) await engine.commitTx(tx);
    } catch (e) {
      if (hasTx) await engine.rollbackTx(tx);
      const frame = this._pgErrorFrame(e);
      this._send(buildErrorResponse(frame.code, frame.message, 'ERROR', frame.extra));
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    this._send(buildCommandComplete(`COPY ${inserted}`));
    this._send(buildReadyForQuery(this._rfqStatus()));
  }

  _unlisten(ch) {
    this._listenChannels.delete(ch);
    const set = this.server._channels.get(ch);
    if (set) { set.delete(this); if (set.size === 0) this.server._channels.delete(ch); }
  }

  // #353：LISTEN / UNLISTEN / NOTIFY 由服务端维护订阅表并广播 A 帧。
  // 未加引号的通道名按 PG 规则折叠为小写后再建 key / 查表，跨大小写互通。
  async _tryNotifyCommand(sql) {
    const s = String(sql || '').trim();
    // A21-S5-14：通道名允许双引号引用标识符（含连字符/大小写/特殊字符），与 PG 口径一致。
    const unquoteCh = (bare, quoted) => (quoted !== undefined ? quoted.replace(/""/g, '"') : bare);
    let m = /^LISTEN\s+([A-Za-z_][\w$]*|"([^"]*)")\s*;?$/i.exec(s);
    if (m) {
      const ch = m[2] !== undefined ? unquoteCh(m[1], m[2]) : m[1].toLowerCase();
      this._listenChannels.add(ch);
      let set = this.server._channels.get(ch);
      if (!set) { set = new Set(); this.server._channels.set(ch, set); }
      set.add(this);
      this._send(buildCommandComplete('LISTEN'));
      return true;
    }
    m = /^UNLISTEN\s+(\*|[A-Za-z_][\w$]*|"([^"]*)")\s*;?$/i.exec(s);
    if (m) {
      if (m[1] === '*') { for (const ch of Array.from(this._listenChannels)) this._unlisten(ch); }
      else this._unlisten(m[2] !== undefined ? unquoteCh(m[1], m[2]) : m[1].toLowerCase());
      this._send(buildCommandComplete('UNLISTEN'));
      return true;
    }
    m = /^NOTIFY\s+([A-Za-z_][\w$]*|"([^"]*)")(?:\s*,\s*(.+?))?\s*;?$/i.exec(s);
    if (m) {
      const ch = m[2] !== undefined ? unquoteCh(m[1], m[2]) : m[1].toLowerCase();
      let payload = '';
      if (m[3]) {
        payload = m[3].trim().replace(/;\s*$/, '');
        if ((payload[0] === "'" && payload.endsWith("'")) || (payload[0] === '"' && payload.endsWith('"'))) {
          payload = payload.slice(1, -1).replace(/''/g, "'");
        }
      }
      const set = this.server._channels.get(ch);
      if (set) {
        // PG 通知只投递给其他订阅会话，不向发送者自身回投（S5-01）。
        for (const conn of set) {
          if (conn === this) continue;
          conn._send(buildNotification(this._pid, ch, payload));
        }
      }
      this._send(buildCommandComplete('NOTIFY'));
      return true;
    }
    return false;
  }

  async _handleSimpleQuery(sql) {
    const trimmed = sql.trim();
    // #387：只含空白/分号/注释的查询串不包含任何 SQL 语句，按协议必须回 EmptyQueryResponse。
    const effective = trimmed
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/--[^\r\n]*/g, '')
      .replace(/;/g, '')
      .trim();
    if (!effective) {
      this._send(buildEmptyQuery());
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    // aborted 事务里除 ROLLBACK/COMMIT 外一律拒绝（SET 也不能绕过）
    if (this._txAborted && !/^(ROLLBACK|COMMIT)\b/i.test(trimmed)) {
      this._send(buildErrorResponse('25P02', 'current transaction is aborted, commands ignored until end of transaction block'));
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    // audit7 H3-22：无活跃事务时 COMMIT/END 报 25P01 no_active_sql_transaction；
    // ROLLBACK/ABORT 无事务为空操作，仅回 CommandComplete，不报错（与 PG 一致）。
    if (/^(?:COMMIT|END)\b/i.test(trimmed) && !this._inTransaction) {
      this._send(buildErrorResponse('25P01', 'no active SQL transaction'));
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    if (/^(?:ROLLBACK|ABORT)\b/i.test(trimmed) && !this._inTransaction) {
      this._send(buildCommandComplete('ROLLBACK'));
      this._send(buildReadyForQuery(this._rfqStatus()));
      return;
    }
    // 按分句逐条路由专用命令：整包前缀匹配会漏掉包内第二条起的 LISTEN/NOTIFY/SET/SHOW。
    const statements = pgSplitStatements(sql);
    const plain = [];
    let copyInOpened = false;
    this._deferRfq = statements.length > 1;
    for (const s of statements) {
      const status = await this._routeStatement(s);
      if (status === 'copyIn') { copyInOpened = true; break; }
      if (status === 'plain') plain.push(s);
    }
    this._deferRfq = false;
    if (copyInOpened) return; // ReadyForQuery 延后到 CopyDone/CopyFail
    if (plain.length === 0) {
      this._emitRfq();
      return;
    }
    // #380：多语句简单查询包在隐式事务中，任一句失败整批回滚；显式事务保持原路径
    const joined = plain.join('; ');
    const hasExplicitTxn = plain.some((s) => /^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b/i.test(s));
    if (plain.length > 1 && !hasExplicitTxn && !this._inTransaction) {
      const engine = await this._getEngine();
      if (engine && typeof engine.beginTx === 'function' && typeof engine.rollbackTx === 'function') {
        const tx = await engine.beginTx();
        try {
          await this._executeSql(joined, null, null);
          await engine.commitTx(tx);
        } catch (e) {
          await engine.rollbackTx(tx);
          throw e;
        }
        this._emitRfq();
        return;
      }
    }
    try {
      await this._executeSql(joined, null, null);
    } catch (e) {
      if (this._inTransaction) this._txAborted = true;
      const frame = this._pgErrorFrame(e);
      this._send(buildErrorResponse(frame.code, frame.message, 'ERROR', frame.extra));
      this._emitRfq();
      return;
    }
    this._emitRfq();
  }

  // 单句专用命令分派：返回 'copyIn' / 'copyOut' / 'handled' / 'plain'。
  async _routeStatement(s) {
    if (/^SET\b/i.test(s)) { await this._handleSet(s); return 'handled'; }
    if (/^SHOW\b/i.test(s) && !/^SHOW\s+(?:TABLES|DATABASES|COLUMNS|INDEX|INDEXES|KEYS)\b/i.test(s)) { await this._handleShow(s); return 'handled'; }
    const tableRe = '(?:"[^"]+"|[A-Za-z_][\\w$]*(?:\\.[A-Za-z_][\\w$]*)*)';
    const copyIn = new RegExp(`^COPY\\s+(${tableRe})\\s*(?:\\(([^)]*)\\))?\\s+FROM\\s+STDIN\\b`, 'i').exec(s);
    if (copyIn) { this._startCopyIn(copyIn[1], copyIn[2]); return 'copyIn'; }
    const copyOut = new RegExp(`^COPY\\s+(${tableRe})\\s*(?:\\([^)]*\\))?\\s+TO\\s+STDOUT\\b`, 'i').exec(s);
    if (copyOut) {
      await this._handleCopyOut(copyOut[1].replace(/"/g, ''));
      this._emitRfq();
      return 'copyOut';
    }
    if (await this._tryNotifyCommand(s)) return 'handled';
    return 'plain';
  }

  // 解析启动包 options 里的 `-c name=value` / `--name=value` GUC 项（S5-06）。
  _parseStartupOptions(text) {
    if (!text) return;
    const known = new Set(['application_name', 'search_path', 'client_encoding', 'server_encoding',
      'datestyle', 'timezone', 'bytea_output', 'standard_conforming_strings',
      'default_transaction_read_only', 'integer_datetimes']);
    const tokens = String(text).trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      let tok = tokens[i];
      if (tok === '-c') tok = tokens[++i];
      else if (tok.startsWith('-c')) tok = tok.slice(2);
      else if (tok.startsWith('--')) tok = tok.slice(2);
      if (!tok) continue;
      const eq = tok.indexOf('=');
      if (eq <= 0) continue;
      const k = tok.slice(0, eq).toLowerCase();
      const v = tok.slice(eq + 1);
      if (known.has(k)) this._guc[k === 'datestyle' ? 'DateStyle' : k] = v;
    }
  }

  // #375：SET 解析会话 GUC，更新会话表并广播 ParameterStatus；未识别参数回 42704。
  async _handleSet(sql) {
    // audit11 A/08：接受 SET TRANSACTION ISOLATION LEVEL ... 与
    // SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL ...，
    // 记录隔离级别 / 只读标记；不支持的级别回 0A000 明确未支持，而非 SET 语法错。
    const head = sql.trim().replace(/;$/, '');
    // S5-02：接受 SET TRANSACTION ISOLATION LEVEL x 与 SET TRANSACTION READ ONLY|READ WRITE；
    // 尾段（隔离级别 / 读写短语）统一交 _applyTransactionSet 解析。
    const txM = /^SET\s+TRANSACTION(?:\s+(.+))?$/i.exec(head)
      || /^SET\s+SESSION\s+CHARACTERISTICS\s+AS\s+TRANSACTION(?:\s+(.+))?$/i.exec(head);
    if (txM) {
      try {
        await this._applyTransactionSet(txM[1] || '');
      } catch (e) {
        this._send(buildErrorResponse(e.sqlState || '0A000', e.message));
        this._emitRfq();
        return;
      }
      this._send(buildCommandComplete('SET'));
      this._emitRfq();
      return;
    }
      // A21-S5-07：PG 标准 `SET TIME ZONE 'UTC'` / `SET TIME ZONE INTERVAL '-08:00'`
      // 是 timezone GUC 的别名形式，单列名正则识别不到，单独放行。
      const tzM = /^SET\s+TIME\s+ZONE\s+(?:INTERVAL\s+)?(.+?)\s*;?$/i.exec(head);
      if (tzM) {
        let raw = tzM[1].trim();
        const q = raw[0];
        if ((q === "'" || q === '"') && raw.length >= 2 && raw.endsWith(q)) {
          raw = raw.slice(1, -1).replace(/''/g, "'");
        } else if (/^DEFAULT$/i.test(raw)) {
          raw = this._defaultGuc('timezone');
        }
        this._guc.timezone = raw;
        this._send(buildParameterStatus('timezone', raw));
        this._send(buildCommandComplete('SET'));
        this._emitRfq();
        return;
      }
      const m = /^SET\s+(?:(SESSION|LOCAL)\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*(?:TO|=)\s*(.+?)\s*;?$/i.exec(sql);
    if (!m) {
      this._send(buildErrorResponse('42601', 'syntax error in SET command'));
      this._emitRfq();
      return;
    }
    const scope = m[1] ? m[1].toUpperCase() : 'SESSION';
    const name = m[2].toLowerCase();
    const rawValue = m[3].trim();
    let value;
    if (/^DEFAULT$/i.test(rawValue)) {
      value = this._defaultGuc(name);
    } else {
      const q = rawValue[0];
      if ((q === "'" || q === '"') && rawValue.length >= 2 && rawValue.endsWith(q)) {
        value = rawValue.slice(1, -1).replace(/''/g, "'");
      } else {
        value = rawValue;
      }
    }
    const known = ['application_name', 'search_path', 'client_encoding', 'server_encoding', 'DateStyle',
      'timezone', 'bytea_output', 'standard_conforming_strings', 'default_transaction_read_only', 'integer_datetimes'];
    if (!known.includes(name)) {
      this._send(buildErrorResponse('42704', `unrecognized configuration parameter "${m[2]}"`));
      this._emitRfq();
      return;
    }
    // SET LOCAL 作用域限当前事务：记录事务前原值，COMMIT/ROLLBACK 时恢复；
    // 无活跃事务时降级为 SESSION 生效（PG 会告警，这里保持兼容不报错）。
    if (scope === 'LOCAL' && this._inTransaction) {
      if (!this._localGucSnapshot) this._localGucSnapshot = {};
      if (!Object.prototype.hasOwnProperty.call(this._localGucSnapshot, name)) {
        this._localGucSnapshot[name] = Object.prototype.hasOwnProperty.call(this._guc, name) ? this._guc[name] : undefined;
      }
    }
    this._guc[name] = value;
    this._send(buildParameterStatus(name, value));
    this._send(buildCommandComplete('SET'));
    this._emitRfq();
  }

  // COMMIT/ROLLBACK 结束事务时恢复 SET LOCAL 快照到事务前取值。
  _restoreLocalGucs() {
    if (this._localGucSnapshot) {
      for (const [k, v] of Object.entries(this._localGucSnapshot)) {
        if (v === undefined) delete this._guc[k];
        else this._guc[k] = v;
      }
      this._localGucSnapshot = null;
    }
  }

  // audit17 U4-03：会话 GUC 当前值（SHOW <guc> 结果集）。未收录的参数返回 undefined，
  // 由调用方按 PG 规范报 42704 unrecognized configuration parameter。
  _showGucValue(name) {
    switch (name) {
      case 'server_version': return '16.4';
      case 'server_version_num': return '160400';
      case 'server_encoding': return this._guc.server_encoding || 'UTF8';
      case 'client_encoding': return this._guc.client_encoding || 'UTF8';
      case 'transaction_isolation': return this._guc.transaction_isolation || 'read committed';
      case 'search_path': return this._guc.search_path || 'public';
      case 'application_name': return this._guc.application_name || '';
      case 'datestyle': return this._guc.DateStyle || 'ISO, MDY';
      case 'timezone': return this._guc.timezone || 'UTC';
      case 'bytea_output': return this._guc.bytea_output || 'hex';
      case 'standard_conforming_strings': return this._guc.standard_conforming_strings || 'on';
      case 'integer_datetimes': return this._guc.integer_datetimes || 'on';
      case 'default_transaction_read_only': return this._guc.default_transaction_read_only || 'off';
      default: return undefined;
    }
  }

  // audit17 U4-03：SHOW <guc> 回单行单列结果集（列名即 GUC 名）；未知参数 42704。
  // SHOW ALL 枚举全部配置参数，回 name/setting/description 三列结果集。
  async _handleShow(sql) {
    if (/^SHOW\s+ALL\b/i.test(sql.trim())) {
      const rows = this._allGucs();
      this._send(buildRowDescription(['name', 'setting', 'description'], ['string', 'string', 'string']));
      for (const [n, v] of rows) {
        this._send(buildDataRow([n, v, ''], ['string', 'string', 'string'], null,
          { byteaOutput: this._guc.bytea_output, timezone: this._guc.timezone }));
      }
      this._send(buildCommandComplete(`SELECT ${rows.length}`));
      this._emitRfq();
      return;
    }
    const m = /^SHOW\s+(?:SESSION\s+|LOCAL\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*;?$/i.exec(sql.trim());
    if (!m) {
      this._send(buildErrorResponse('42601', 'syntax error in SHOW command'));
      this._emitRfq();
      return;
    }
    const name = m[1].toLowerCase();
    const value = this._showGucValue(name);
    if (value === undefined) {
      this._send(buildErrorResponse('42704', `unrecognized configuration parameter "${m[1]}"`));
      this._emitRfq();
      return;
    }
    this._send(buildRowDescription([name], ['string']));
    this._send(buildDataRow([value], ['string'], null,
      { byteaOutput: this._guc.bytea_output, timezone: this._guc.timezone }));
    this._send(buildCommandComplete('SELECT 1'));
    this._emitRfq();
  }

  _allGucs() {
    const names = ['server_version', 'server_version_num', 'server_encoding', 'client_encoding',
      'transaction_isolation', 'search_path', 'application_name', 'datestyle', 'timezone',
      'bytea_output', 'standard_conforming_strings', 'integer_datetimes', 'default_transaction_read_only'];
    return names.map((n) => [n, this._showGucValue(n)]).filter(([, v]) => v !== undefined);
  }

  async _applyTransactionSet(raw) {
    const engine = await this._getEngine();
    const levelMatch = /READ\s+COMMITTED|REPEATABLE\s+READ|SERIALIZABLE|READ\s+UNCOMMITTED/i.exec(raw || '');
    if (levelMatch) {
      const s = levelMatch[0].toUpperCase().replace(/\s+/g, ' ');
      // S5-16：PG 不实现 READ UNCOMMITTED，按 READ COMMITTED 等价处理，不报错。
      const canon = (s === 'READ COMMITTED' || s === 'READ UNCOMMITTED') ? 'READ_COMMITTED'
        : s === 'REPEATABLE READ' ? 'REPEATABLE_READ' : null;
      if (!canon) {
        const err = new Error(`Isolation level '${levelMatch[0]}' is not supported. Use READ COMMITTED or REPEATABLE READ.`);
        err.sqlState = '0A000';
        err.code = 'ER_NOT_SUPPORTED';
        throw err;
      }
      engine.setIsolationLevel(canon);
      this._guc.transaction_isolation = canon === 'REPEATABLE_READ' ? 'repeatable read' : 'read committed';
    }
    if (/READ\s+ONLY/i.test(raw || '')) this._guc.default_transaction_read_only = 'on';
    else if (/READ\s+WRITE/i.test(raw || '')) this._guc.default_transaction_read_only = 'off';
  }

  // A21-S5-13：会话 schema 取 search_path 的首项（去掉引号/空格），不再硬编码 public；
  // 未配置时回退 public。current_schema() 等会话探测读 session.currentSchema。
  _currentSchema() {
    const raw = this._guc.search_path || 'public';
    const first = String(raw).split(',')[0].trim();
    return first.replace(/^["']|["']$/g, '') || 'public';
  }

  _defaultGuc(name) {
    const defaults = {
      application_name: '', search_path: 'public', client_encoding: 'UTF8', server_encoding: 'UTF8',
      DateStyle: 'ISO, MDY', timezone: 'UTC', bytea_output: 'hex', standard_conforming_strings: 'on',
      default_transaction_read_only: 'off', integer_datetimes: 'on'
    };
    return Object.prototype.hasOwnProperty.call(defaults, name) ? defaults[name] : '';
  }

  async _execute(portal) {
    if (this._txAborted) {
      this._send(buildErrorResponse('25P02', 'current transaction is aborted, commands ignored until end of transaction block'));
      return;
    }
    try {
      const { sql } = portal.stmt;
      const trimmed = String(sql).trim();
      // #353/#370：扩展协议下同样支持通知命令与 COPY TO STDOUT
      if (await this._tryNotifyCommand(trimmed)) return;
      const cm = /^COPY\s+(\S+)\s+TO\s+STDOUT\b/i.exec(trimmed);
      if (cm) { await this._handleCopyOut(cm[1].replace(/;/g, '')); return; }
      // SET/SHOW 由协议层处理，扩展协议门户执行同样路由（不直接送 SQL 引擎解析）
      if (/^SET\b/i.test(trimmed)) {
        this._deferRfq = true;
        await this._handleSet(trimmed);
        this._deferRfq = false;
        return;
      }
      if (/^SHOW\b/i.test(trimmed)) {
        this._deferRfq = true;
        await this._handleShow(trimmed);
        this._deferRfq = false;
        return;
      }
      await this._executeSql(sql, portal.values || [], portal.resultFormats);
    } catch (e) {
      if (this._inTransaction) this._txAborted = true;
      // #552/H3-19：不在此吞掉异常——抛回外层分发器，由其发送唯一 ErrorResponse 并置
      // _skipUntilSync，丢弃本批次剩余 Execute/Bind 直到 Sync（与 Bind 路径同一口径）。
      throw e;
    }
  }

  async _executeSql(sql, values, resultFormats) {
    // audit17 pr5：--log 回调透传到 PG 协议；每条语句记录一次。
    this.server._logQuery(sql);
    // #379：被 CancelRequest 标记的后端在（下一个/在途）语句入口回 57014
    if (this._cancelRequested) {
      this._cancelRequested = false;
      const err = new Error('canceling statement due to user request');
      err.sqlState = '57014';
      throw err;
    }
    // R18-D6：SQL 级 PREPARE / EXECUTE / DEALLOCATE（psql / 脚本 / 部分 ORM 入口）。
    // 兼容简单查询多条语句：只要其中出现 SQL 级预备语句，逐条走同一会话状态执行。
    if (values === null || values === undefined || (Array.isArray(values) && values.length === 0)) {
      const rawSql = String(sql || '').trim();
      const stmts = pgSplitStatements(rawSql);
      if (stmts.length > 1 && stmts.some((q) => /^\s*(PREPARE|EXECUTE|DEALLOCATE)\b/i.test(q))) {
        for (const one of stmts) await this._executeSql(one, null, resultFormats);
        return;
      }
      const prepM = /^PREPARE\s+([A-Za-z_][A-Za-z0-9_$]*)\s*(?:\(([^)]*)\))?\s+AS\s+([\s\S]+)$/i.exec(rawSql.replace(/;\s*$/, ''));
      if (prepM) {
        const key = prepM[1].toLowerCase();
        if (this._sqlPrepared.has(key)) throw pgSqlError('42P05', `prepared statement "${prepM[1]}" already exists`);
        const paramTypes = prepM[2] !== undefined
          ? prepM[2].split(',').map((x) => x.trim()).filter(Boolean)
          : [];
        this._sqlPrepared.set(key, { name: prepM[1], sql: prepM[3].trim(), paramTypes });
        this._send(buildCommandComplete('PREPARE'));
        return;
      }
      const execM = /^EXECUTE\s+([A-Za-z_][A-Za-z0-9_$]*)\s*(?:\(([\s\S]*)\))?\s*$/i.exec(rawSql.replace(/;\s*$/, ''));
      if (execM) {
        const key = execM[1].toLowerCase();
        const st = this._sqlPrepared.get(key);
        if (!st) throw pgSqlError('26000', `prepared statement "${execM[1]}" does not exist`);
        const argTokens = execM[2] !== undefined ? pgSplitExecuteArgs(execM[2]) : [];
        if (st.paramTypes.length > 0 && argTokens.length !== st.paramTypes.length) {
          throw pgSqlError('42601', `wrong number of parameters for prepared statement "${execM[1]}"`);
        }
        const args = argTokens.map(pgParseExecuteArg);
        await this._executeSql(st.sql, args.length ? args : null, resultFormats);
        return;
      }
      const deallocM = /^DEALLOCATE\s+(?:PREPARE\s+)?(ALL|[A-Za-z_][A-Za-z0-9_$]*)\s*$/i.exec(rawSql.replace(/;\s*$/, ''));
      if (deallocM) {
        if (/^all$/i.test(deallocM[1])) {
          this._sqlPrepared.clear();
          // PG DEALLOCATE ALL 释放会话内全部预备语句：扩展协议 wire 语句与门户一并清理
          this._prepared.clear();
          this._portal.clear();
        } else {
          const key = deallocM[1].toLowerCase();
          if (!this._sqlPrepared.has(key)) throw pgSqlError('26000', `prepared statement "${deallocM[1]}" does not exist`);
          this._sqlPrepared.delete(key);
        }
        this._send(buildCommandComplete('DEALLOCATE'));
        return;
      }
    }
    // audit11 A/07：DCL 语句统一回 0A000 未支持，不再落到解析/SET 语法错桶
    assertDclUnsupported(sql);
    // H3-20：default_transaction_read_only 生效后，拒绝写语句（25006 read_only_sql_transaction）
    const strippedSql = stripLeadingSqlComments(sql);
    if (this._isReadOnly() && PG_WRITE_STMT_RE.test(strippedSql)) {
      const verb = (/^([A-Za-z]+)/i.exec(strippedSql) || [])[1].toUpperCase();
      const err = new Error(`cannot execute ${verb} in a read-only transaction`);
      err.sqlState = '25006';
      throw err;
    }
    // audit11 A/09：只读账号在授权库内仍拒绝写语句（42501 insufficient_privilege）
      if (this.server._isReadOnlyUser(this.user) && PG_WRITE_STMT_RE.test(strippedSql)) {
        const verb = (/^([A-Za-z]+)/i.exec(strippedSql) || [])[1].toUpperCase();
      const err = new Error(`permission denied: account '${this.user}' is read-only, cannot execute ${verb}`);
      err.sqlState = '42501';
      err.code = 1044;
      throw err;
    }
    const routed = await this._routeEngine(sql);
    const engine = routed.engine;
    sql = routed.sql;
    const bound = (values || []).map(decodePgBoundArray);
    const ctx = {
      session: { currentDb: this.database, currentSchema: this._currentSchema(), connectionId: this._pid, user: this.user },
      params: bound
    };
    let results;
    if (bound.length > 0) {
      // 交给 executeSQL/applyParams 处理 $n：会跳过字符串字面量和注释，
      // 不会再像正则那样把 '$1' 替换进 SQL 文本里。
      results = await executeSQL(engine, sql, bound, { dialect: 'pg', safety: false, session: ctx.session });
    } else {
      results = await executeSQL(engine, sql, { dialect: 'pg', safety: false, session: ctx.session });
    }
    const list = Array.isArray(results) ? results : [results];
    for (const res of list) {
      this._emitResult(res, resultFormats, sql);
    }
  }

  _columnFormats(count, resultFormats) {
    if (!resultFormats || resultFormats.length === 0) return null;
    const out = new Array(count).fill(0);
    for (let i = 0; i < count; i++) out[i] = resultFormats.length === 1 ? resultFormats[0] : (resultFormats[i] || 0);
    return out;
  }

  _emitResult(res, resultFormats, sql) {
    if (!res) return;
    // H3-20：输出编码回读会话 GUC（bytea_output / timezone）
    const fmtOpts = { byteaOutput: this._guc.bytea_output, timezone: this._guc.timezone };
    if (res.type === 'select') {
      const types = this._resultTypes(res, sql);
      const typmods = this._resultTypmods(res, sql);
      const meta = this._resultTableMeta(res, sql);
      const fmts = this._columnFormats((res.columns || []).length, resultFormats);
      if (res.columns && res.columns.length > 0) {
        this._send(buildRowDescription(res.columns, types, fmts, typmods, meta));
      }
      for (const row of res.rows || []) {
        this._send(buildDataRow(row, types, fmts, fmtOpts, typmods));
      }
      const tag = `SELECT ${(res.rows || []).length}`;
      this._send(buildCommandComplete(tag));
    } else if (res.type === 'insert' || res.type === 'update' || res.type === 'delete') {
      // PG CommandComplete tag：INSERT 是 "INSERT <oid> <count>"，UPDATE/DELETE 是
      // "UPDATE <count>" / "DELETE <count>"（#33）。缺了 OID 段会让客户端把 count
      // 解析到 OID 槽位、rowCount 变 NaN。
      const count = res.affectedRows != null ? res.affectedRows : 0;
      // audit17 U4-01：INSERT/UPDATE/DELETE ... RETURNING 的结果行已由引擎
      // _attachReturning 挂到 res.columns/res.rows；按 PG 协议先回 RowDescription
      // + DataRow，再回 CommandComplete（简单查询与扩展协议共用本分支）。
      if (Array.isArray(res.columns) && res.columns.length > 0 && Array.isArray(res.rows)) {
        const types = this._resultTypes(res);
        const typmods = this._resultTypmods(res);
        const fmts = this._columnFormats(res.columns.length, resultFormats);
        this._send(buildRowDescription(res.columns, types, fmts, typmods));
        for (const row of res.rows) this._send(buildDataRow(row, types, fmts, fmtOpts));
      }
      const tag = res.type === 'insert' ? `INSERT 0 ${count}` : `${String(res.type).toUpperCase()} ${count}`;
      this._send(buildCommandComplete(tag));
    } else if (res.type === 'begin' || res.type === 'commit' || res.type === 'rollback') {
      this._inTransaction = res.type === 'begin';
      this._txAborted = false;
      // SET LOCAL 作用域限当前事务：COMMIT/ROLLBACK 后恢复事务前取值
      if (res.type !== 'begin') this._restoreLocalGucs();
      // #551：portal 生命周期止于事务结束，COMMIT/ROLLBACK 后不可再 Execute
      if (res.type !== 'begin') this._portal.clear();
      this._send(buildCommandComplete(String(res.type).toUpperCase()));
    } else if (res.type === 'createTable' || res.type === 'dropTable' || res.type === 'createDatabase' || res.type === 'dropDatabase'
      || res.type === 'alterTable' || res.type === 'createIndex' || res.type === 'dropIndex' || res.type === 'truncate'
      || res.type === 'createView' || res.type === 'dropView') {
      // #308/#553：DDL CommandComplete tag 用真实语句类型，恒 OK 会让客户端误判命令
      const tags = {
        createTable: 'CREATE TABLE', dropTable: 'DROP TABLE', createDatabase: 'CREATE DATABASE', dropDatabase: 'DROP DATABASE',
        alterTable: 'ALTER TABLE', createIndex: 'CREATE INDEX', dropIndex: 'DROP INDEX',
        createView: 'CREATE VIEW', dropView: 'DROP VIEW',
        truncate: 'TRUNCATE TABLE 1'   // PG 的 tag 数字为被截断的表数
      };
      this._send(buildCommandComplete(tags[res.type] || 'OK'));
    } else if (res.type === 'showTables' || res.type === 'showDatabases' || res.type === 'showColumns') {
      const types = (res.columns || []).map(() => 'string');
      this._send(buildRowDescription(res.columns || [], types));
      for (const row of res.rows || []) this._send(buildDataRow(row, types, null, fmtOpts));
      this._send(buildCommandComplete(`SELECT ${(res.rows || []).length}`));
    } else if (res.type === 'explain') {
      // EXPLAIN 以单行计划结果集返回：先 RowDescription，再若干 DataRow，最后 CommandComplete
      const types = (res.columns || []).map(() => 'string');
      this._send(buildRowDescription(res.columns || [], types));
      for (const row of res.rows || []) this._send(buildDataRow(row, types, null, fmtOpts));
      this._send(buildCommandComplete(`EXPLAIN ${(res.rows || []).length}`));
    } else {
      this._send(buildCommandComplete('OK'));
    }
  }

  _resultTypes(res, sql) {
    const t = {};
    try {
      const schema = this.server._tableSchema(this.database, res.table);
      if (schema) {
        for (const [name, def] of Object.entries(schema)) t[name] = pgSchemaType(def);
      }
    } catch (e) {}
    // audit17 U4-11：标量 CAST/表达式列也按 AST 推断类型，不再一律通告 text OID(25)。
    let astCols = null;
    if (sql) {
      try {
        const parsed = this.server._parseForDescribe(sql, this.database);
        const stmt = Array.isArray(parsed) ? parsed.find(x => x && x.type === 'select') : parsed;
        if (stmt && stmt.type === 'select' && Array.isArray(stmt.columns)) astCols = stmt.columns;
      } catch (e) { astCols = null; }
    }
    const hasStar = !!(astCols && astCols.some(c => c && (c.expr === '*' || (typeof c.expr === 'string' && c.expr.endsWith('.*')))));
    const byIndex = astCols && !hasStar && astCols.length === (res.columns || []).length ? astCols : null;
    return (res.columns || []).map((c, i) => {
      let ty = null;
      if (byIndex) {
        const col = byIndex[i];
        if (col && col.scalar) ty = this._astType(col.scalar, t);
        else if (col && col.aggregate) ty = this._aggregateType(col, t);
        else if (col && typeof col.expr === 'string' && t[col.expr]) ty = t[col.expr];
        else if (col && col.alias && t[col.alias]) ty = t[col.alias];
      }
      if (ty && ty !== 'string') return ty;
      if (t[c]) return t[c];
      for (const row of (res.rows || [])) {
        const v = row && row[i];
        if (v !== null && v !== undefined) return this._inferValueType(v);
      }
      return 'string';
    });
  }

  // 与 _resultTypes 并行：按表 schema 列定义计算 PG typmod（varchar(n)/numeric(p,s)）。
  _resultTypmods(res, sql) {
    const defs = {};
    try {
      const schema = this.server._tableSchema(this.database, res.table);
      if (schema) Object.assign(defs, schema);
    } catch (e) {}
    let astCols = null;
    if (sql) {
      try {
        const parsed = this.server._parseForDescribe(sql, this.database);
        const stmt = Array.isArray(parsed) ? parsed.find(x => x && x.type === 'select') : parsed;
        if (stmt && stmt.type === 'select' && Array.isArray(stmt.columns)) astCols = stmt.columns;
      } catch (e) { astCols = null; }
    }
    const hasStar = !!(astCols && astCols.some(c => c && (c.expr === '*' || (typeof c.expr === 'string' && c.expr.endsWith('.*')))));
    const byIndex = astCols && !hasStar && astCols.length === (res.columns || []).length ? astCols : null;
    const defFor = (name) => {
      const k = String(name || '').toLowerCase();
      for (const [dn, def] of Object.entries(defs)) if (dn.toLowerCase() === k) return def;
      return null;
    };
    return (res.columns || []).map((c, i) => {
      let def = defFor(c);
      if (!def && byIndex) {
        const col = byIndex[i];
        const ref = col && (typeof col.expr === 'string' ? col.expr : (col.alias || (col.scalar && col.scalar.name)));
        if (ref) def = defFor(ref);
      }
      return pgTypmod(def);
    });
  }

  // RowDescription.tableOid/attnum：基表列通告真实表 OID 与 1 基起属性号；
  // 表达式/聚合列无基表归属，OID/attnum 保持 0（PG 口径）。
  _resultTableMeta(res, sql) {
    const schema = this.server._tableSchema(this.database, res.table) || {};
    const schemaNames = Object.keys(schema);
    const defFor = (name) => {
      if (!name) return null;
      const k = String(name).toLowerCase();
      for (const dn of schemaNames) if (dn.toLowerCase() === k) return { name: dn, def: schema[dn] };
      return null;
    };
    let astCols = null;
    if (sql) {
      try {
        const parsed = this.server._parseForDescribe(sql, this.database);
        const stmt = Array.isArray(parsed) ? parsed.find(x => x && x.type === 'select') : parsed;
        if (stmt && stmt.type === 'select' && Array.isArray(stmt.columns)) astCols = stmt.columns;
      } catch (e) { astCols = null; }
    }
    const hasStar = !!(astCols && astCols.some(c => c && (c.expr === '*' || (typeof c.expr === 'string' && c.expr.endsWith('.*')))));
    const byIndex = astCols && !hasStar && astCols.length === (res.columns || []).length ? astCols : null;
    const tableOid = res.table ? this.server._tableOid(this.database, res.table) : 0;
    return (res.columns || []).map((c, i) => {
      let hit = defFor(c);
      if (!hit && byIndex) {
        const col = byIndex[i];
        const ref = col && (col.alias || (typeof col.expr === 'string' ? col.expr : (col.scalar && col.scalar.name)));
        if (ref) hit = defFor(ref);
      }
      if (!hit) return { tableOid: 0, attnum: 0 };
      const attnum = schemaNames.indexOf(hit.name) + 1;
      return { tableOid, attnum: attnum > 0 ? attnum : 0 };
    });
  }

  _rfqStatus() {
    // #213：aborted 事务态 'E'
    return this._txAborted ? 'E' : (this._inTransaction ? 'T' : 'I');
  }

  _isReadOnly() {
    const v = String(this._guc.default_transaction_read_only || 'off').toLowerCase();
    return v === 'on' || v === 'true' || v === '1' || v === 'yes';
  }

  _pgErrorCode(e) {
    if (!e) return 'XX000';
    if (e.sqlState) return e.sqlState;
    if (/current transaction is aborted/i.test(String(e.message || ''))) return '25P02';
    const codeKey = e.code;
    const m = String(e.message || '');
    // audit7 H3-22：无活跃事务提交/回滚 → 25P01 no_active_sql_transaction
    if (codeKey === 'ER_NO_TRANSACTION' || /No transaction in progress/i.test(m)) return '25P01';
      // A21-S5-04：prepared statement 不存在 → 26000 invalid_sql_statement_name
      if (/prepared\s+statement\s+".*"\s+does not exist/i.test(m)) return '26000';
      // A21-S5-05：同名语句重定义 → 42P05 duplicate_prepared_statement（须先于 42P07 的 generic already-exists 规则）
      if (/prepared\s+statement\s+".*"\s+already exists/i.test(m)) return '42P05';
      // S5-11：事务内再次 BEGIN → 25001 active_sql_transaction（there is already a transaction in progress）
      if (codeKey === 'ER_TRANSACTION_ACTIVE' || /already a transaction in progress|Transaction already in progress/i.test(m)) return '25001';
    // Map JSQL error keys to PG SQLSTATE codes
    if (codeKey === 'ER_NO_SUCH_TABLE' || /Table .* doesn't exist/i.test(m)) return '42P01';
    if (codeKey === 'ER_TABLE_EXISTS' || /already exists/i.test(m)) return '42P07';
    if (codeKey === 'ER_DUP_ENTRY' || m.includes('ER_DUP_ENTRY') || /Duplicate entry/i.test(m)) return '23505';
    // #465：引擎对缺列抛 "no such column: x"（非 MySQL "Unknown column"），同样归 undefined_column
    if (codeKey === 'ER_BAD_FIELD_ERROR' || /Unknown column|no such column/i.test(m)) return '42703';
    if (codeKey === 'ER_CANT_DROP_FIELD' || /Cannot drop column/i.test(m)) return '428NF';
    if (codeKey === 'ER_DUP_FIELDNAME' || /Duplicate column name/i.test(m)) return '42711';
    if (codeKey === 'ER_BAD_NULL_ERROR' || /cannot be null/i.test(m)) return '23502';
    if (codeKey === 'ER_CHECK_CONSTRAINT' || /Check constraint/i.test(m)) return '23514';
    if (codeKey === 'ER_DATA_TOO_LONG' || /Data too long/i.test(m)) return '22001';
    if (codeKey === 'ER_OUT_OF_RANGE' || /Out of range/i.test(m)) return '22003';
    if (codeKey === 'ER_NO_REFERENCED_ROW' || /foreign key/i.test(m)) return '23503';
    // #556：调用不存在的函数为 42883 undefined_function（独立于缺列/语法）
    if (/FUNCTION\s+.*\s+does not exist/i.test(m)) return '42883';
    // #551/#493：portal 不存在 → 34000 invalid_portal_name / invalid_cursor_name
    if (/portal\s+".*"\s+does not exist/i.test(m)) return '34000';
    // 扩展协议 Bind 未命中预备语句 → 26000 invalid_sql_statement_name
    if (/prepared statement\s+".*"\s+does not exist/i.test(m)) return '26000';
    // audit12 D/06：INSERT 列数与表达式数不匹配属语句结构错误，PG 口径归 42601 syntax_error（不再落 XX000）
    if (codeKey === 'ER_WRONG_VALUE_COUNT_ON_ROW' || codeKey === 1136 || /Column count doesn't match value count/i.test(m)) return '42601';
    // 向量取值/维度/指标非法：归入数据异常 invalid_parameter_value (22023)，必须先于 /Expected/i 语法启发式判定。
    if (codeKey === 'ER_VECTOR_DIMENSION' || codeKey === 'ER_VECTOR_INVALID'
      || codeKey === 'ER_VECTOR_METRIC' || codeKey === 'ER_VECTOR_K') return '22023';
    if (codeKey === 'ER_SYNTAX_ERROR' || /syntax|Unexpected token|Expected/i.test(m)) return '42601';
    // #465：日期/时间值越界 → 22008；格式无法解析 → 22007（ER_INVALID_DATE 码 1292）
    if (/date\/time field value out of range|time value out of range/i.test(m)) return '22008';
    if (codeKey === 1292 && /date|time|datetime|timestamp/i.test(m)) return '22007';
    if (/Incorrect date|Invalid date|invalid datetime|invalid date format/i.test(m)) return '22007';
    // ER_TRUNCATED_WRONG_VALUE(1292)：整型列写入非法文本表示 → 22P02；
    // 文本可解析为数值但越界 → 22003 numeric_value_out_of_range。
    if (codeKey === 'ER_INVALID_TEXT_REPRESENTATION') return '22P02';
    if (codeKey === 'ER_TRUNCATED_WRONG_VALUE' || codeKey === 1292) {
      const v = /'([^']*)'/.exec(m);
      const raw = v ? v[1].trim() : '';
      if (/^[+-]?(\d+\.\d+|\d+)([eE][+-]?\d+)?$/.test(raw)) return '22003';
      return '22P02';
    }
    if (/Table .*(doesn't exist|does not exist)/i.test(m)) return '42P01';
    return 'XX000';
}

  // audit12 D/03：ER_DUP_ENTRY 在 PG 路径改写为 23505 的标准错误形状。
  // 引擎侧抛的是 MySQL 文案 "Duplicate entry '<val>' for key '<col>'"，
  // 这里按 PG 方言重写 message、补 detail（Key (col)=(val) already exists.）
  // 与 constraint/table/column 定位字段；表/列/值元数据由 sql.js 抛出点附带。
  _pgDupPayload(e) {
    const m = /^Duplicate entry '(.*)' for key '(.+)'$/.exec(String((e && e.message) || ''));
    if (!m) return null;
    const value = m[1];
    const key = m[2];
    const table = e.table || null;
    const isPk = key === 'PRIMARY';
    const column = e.column || (isPk ? null : key);
    const constraint = isPk
      ? (table ? `${table}_pkey` : 'PRIMARY')
      : (table ? `${table}_${key}_key` : key);
    const colPart = column || key;
    return {
      message: `duplicate key value violates unique constraint "${constraint}"`,
      detail: `Key (${colPart})=(${value}) already exists.`,
      constraint,
      table: table || undefined,
      column: column || undefined
    };
  }

  // 统一构造 PG 错误响应的 code/message/extra；23505 唯一冲突按 PG 方言改写。
  _pgErrorFrame(e) {
    const code = this._pgErrorCode(e);
    let message = e && e.message ? e.message : String(e);
    const args = (e && e.details && Array.isArray(e.details.args)) ? e.details.args : [];
    const extra = {
      position: (e && e.position) ||
        (() => { const m = /at position (\d+)/.exec(String((e && e.message) || '')); return m ? Number(m[1]) : undefined; })(),
      detail: e && e.detail, hint: e && e.hint,
      table: e && e.table, column: e && e.column,
      routine: e && e.routine, file: e && e.file, line: e && e.line
    };
    // audit13 A-05：把缺列/缺表错误的结构化上下文回填进 t/c 字段。引擎多数抛裸 Error，
    // 这里兜底从 createError 的 details.args 与 message 文案里解析列名/表名，不再只回 message。
    if (code === '42703') {
      if (!extra.column) {
        const m = /Unknown column '([^']+)'/i.exec(message) || /no such column: '?([^\s']+)/i.exec(message);
        extra.column = (m ? m[1] : (args[0] != null ? String(args[0]) : undefined));
      }
      if (!extra.table) {
        const m = /in '([^']+)'/i.exec(message);
        extra.table = (m ? m[1] : (args[1] != null ? String(args[1]) : undefined));
      }
    } else if (code === '42P01') {
      if (!extra.table) {
        const m = /Table '([^']+)'/i.exec(message) || /table\s+([^\s]+)\s+may not be queried/i.exec(message);
        extra.table = (m ? m[1] : (args[0] != null ? String(args[0]) : undefined));
      }
    }
    if (code === '23505') {
      const dup = this._pgDupPayload(e);
      if (dup) {
        message = dup.message;
        extra.detail = dup.detail;
        extra.constraint = dup.constraint;
        extra.table = dup.table;
        extra.column = dup.column;
      }
    }
    return { code, message, extra };
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
class PgServer {
  constructor(options = {}) {
    this.options = options;
    this.port = options.port ?? 5432;
    this.host = options.host || '127.0.0.1';
    this.auth = options.auth || null;           // { user: { password, databases: [...] } }
    this.noAuth = options.noAuth === true;
    this.dataDir = options.dataDir || null;
    this.maxMessageSize = options.maxMessageSize || 64 * 1024 * 1024;
    // audit13 F-03：与 MySQL 协议口径对齐，读取空闲/握手超时；此前 PG 侧完全忽略 idleTimeout，
    // 半开或空闲的 PG 会话与归属引擎一直滞留到进程退出。
    this.handshakeTimeout = options.handshakeTimeout != null ? options.handshakeTimeout : 10000;
    this.idleTimeout = options.idleTimeout != null ? options.idleTimeout : 300000;
    this._securityHandler = typeof options.onSecurityEvent === 'function' ? options.onSecurityEvent : null;
    this.onQuery = typeof options.onQuery === 'function' ? options.onQuery : null;
    this.version = require('../package.json').version;
    this._server = null;
    this._sockets = new Set();
    this._connSeq = 0;
    this._backends = new Map();   // #379：`pid:secret` → PgConnection
    this._channels = new Map();   // #353：channel → Set<PgConnection>
    this._databases = new Map();
    this._engines = new Map();
    this._tableOids = new Map();  // `${db}.${table}` → 稳定表 OID（pg_class 口径）
    this._tableOidSeq = 1000;
  }

  // 为当前库内表分配稳定的正 OID；与 pg_catalog.pg_class 的编号口径对齐。
  _tableOid(database, table) {
    if (!table) return 0;
    const key = (database || 'default') + '.' + String(table).toLowerCase();
    let oid = this._tableOids.get(key);
    if (!oid) { oid = this._tableOidSeq++; this._tableOids.set(key, oid); }
    return oid;
  }

  _onSecurityEvent(event) {
    if (this._securityHandler) {
      // 安全事件处理器自身崩溃不得静默——经 onError 上报，避免入侵检测失效（与 MySQL 口径一致）。
      try { this._securityHandler(event); }
      catch (e) {
        if (typeof this.options.onError === 'function') {
          try { this.options.onError(e); } catch (_) { /* 回调自身失败不影响协议流程 */ }
        } else if (process.env.JSQL_DEBUG) {
          console.warn('[pg] security event handler failed:', e.message);
        }
      }
    }
  }

  _logQuery(sql) {
    if (!this.onQuery || sql == null) return;
    const text = String(sql).trim();
    if (!text) return;
    try { this.onQuery(text); }
    catch (e) { /* 日志回调失败不得影响协议流程 */ }
  }

  _userPassword(user) {
    if (this.auth) {
      const entry = this.auth[user];
      if (entry === undefined) return undefined;
      return entry && typeof entry === 'object' ? (entry.password || '') : String(entry);
    }
    if (this.noAuth) return '';
    if (this.options.user) {
      if (user !== this.options.user) return undefined;
      return this.options.password || '';
    }
    // audit11 A/01：未配置认证且未显式开启 noAuth 时默认拒绝（与 MySQL 口径一致），
    // 不再兜底空口令走 trust 放行。显式放行必须由 `noAuth: true` 给出。
    return undefined;
  }

  // audit12 D/02：库是否已存在（已挂载引擎或磁盘目录），供启动鉴权区分
  // 3D000（库不存在）与 42501（存在但 ACL 拒绝）。与 MysqlServer._dbExists 对齐。
  _dbExists(name) {
    if (!name) return false;
    if (this._engines.has(name)) return true;
    const dir = this._dbDir();
    return !!(dir && fs.existsSync(path.join(dir, name)));
  }

  _canAccessDb(user, dbName) {
    if (this.noAuth) return true;
    // 未配置 auth 时与 MySQL 行为保持一致：不做库级限制
    if (!this.auth) return true;
    const entry = this.auth[user];
    if (!entry) return false;
    if (entry && typeof entry === 'object' && Array.isArray(entry.databases)) {
      // audit11 A/04：`databases: ['*']` 通配符表示全局放行（文档示例口径）
      if (entry.databases.includes('*')) return true;
      return entry.databases.includes(dbName);
    }
    return true;
  }

  /** audit11 A/09：账号级只读标记（readOnly: true 或 role: 'readonly'）。 */
  _isReadOnlyUser(user) {
    if (!this.auth) return false;
    const entry = this.auth[user];
    if (!entry || typeof entry !== 'object') return false;
    return entry.readOnly === true || entry.role === 'readonly' || entry.role === 'readOnly';
  }

  _dbDir() {
    return this.dataDir && this.dataDir !== ':memory:' ? path.resolve(this.dataDir) : null;
  }

  async _getEngine(dbName) {
    const key = dbName || 'default';
    if (this._engines.has(key)) return this._engines.get(key);
    let engine;
    if (this._dbDir()) {
      const dbPath = path.join(this._dbDir(), key);
      engine = new Database(dbPath, { autoSave: true });
    } else {
      engine = new Database(':memory:', { autoSave: false });
    }
    this._engines.set(key, engine);
    return engine;
  }

  _parseForDescribe(sql, database) {
    const { parseSQL } = require('./sql');
    return parseSQL(sql, 'pg');
  }

  _tableSchema(database, table) {
    const engine = this._engines.get(database || 'default');
    if (!engine) return null;
    try {
      return engine.getTableSchema ? engine.getTableSchema(table) : (engine._schemas ? engine._schemas[table] : null);
    } catch (e) {
      return null;
    }
  }

  listen(cb) {
    this._server = net.createServer((socket) => {
      this._sockets.add(socket);
      new PgConnection(socket, this);
    });
    this._server.on('error', (err) => {
      if (this.options.onError) this.options.onError(err);
      else if (cb) cb(err);
      else console.error('[jsql-neo] pg server error:', err.message);
    });
    this._server.listen(this.port, this.host, cb ? () => cb() : undefined);
    return this;
  }

  get address() {
    return this._server ? this._server.address() : null;
  }

  close(cb) {
    for (const s of this._sockets) s.destroy();
    for (const engine of this._engines.values()) {
      if (typeof engine.stop === 'function') engine.stop();
    }
    this._engines.clear();
    if (this._server) {
      this._server.close(cb || (() => {}));
      this._server = null;
    } else if (cb) cb();
  }
}

// README 的 createXxxServer 工厂系列里，PG 这个之前漏了实现：
// index.js 一直从本模块解构 createPgServer，实际拿到 undefined。
function createPgServer(options) {
  return new PgServer(options || {});
}

module.exports = { PgServer, createPgServer, PgConnection, buildRowDescription, buildDataRow, buildCommandComplete, buildErrorResponse, buildReadyForQuery, buildParameterStatus, buildBackendKeyData, buildParseComplete, buildBindComplete, buildCloseComplete, buildNoData, buildParameterDesc, decodeBinaryParam, TYPE_OIDS, pgTypeOid, pgFormatValue };
