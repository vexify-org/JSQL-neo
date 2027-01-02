/*
 * MongoDB wire protocol (OP_MSG, 3.6+) server for JSQL-NEO.
 *
 * Lets the official `mongodb` npm driver (and mongosh / Compass) connect to
 * jsql-neo as if it were a MongoDB server. Documents are stored as rows of a
 * JSQL table named after the MongoDB collection.
 *
 * Commands supported (minimal but practical):
 *   hello / isMaster / ping / buildInfo / getParameter / endSessions
 *   listDatabases / listCollections / create / drop
 *   insert / find / getMore / update / delete / count / aggregate($match,$count)
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const Database = require('./database');
const { ObjectId, valuesEqual, arrayIncludesValue, mapKey, orAnyElement, anyElementRange } = require('./objectid');
const { getPath, setPath, unsetPath, applyModifier } = require('./nedb_compat');

const OP_MSG = 2013;
const OP_COMPRESSED = 2012;
const OP_QUERY = 2004;
const OP_REPLY = 1;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** #567：OP_MSG 尾部校验和用 CRC-32C（Castagnoli，反射多项式 0x82F63B78） */
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0x82f63b78 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32c(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32C_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * #396：把扩展 JSON 的 Int64 标记（`$numberLong` / `$long`）或 BigInt 解析成
 * 范围内的 BigInt。直接 `BigInt(String(...))` 解析，不经过 `Number()` 中转
 * （先 Number 会把 >2^53 的值四舍五入，再 BigInt 触发裸 RangeError）；
 * 越界给明确的 BSON 错误，而不是静默截断。
 */
function parseInt64Value(marker, field) {
  let raw = marker;
  if (marker && typeof marker === 'object' && !Array.isArray(marker)) {
    raw = marker.$numberLong !== undefined ? marker.$numberLong : marker.$long;
  }
  let val;
  if (typeof raw === 'bigint') val = raw;
  else {
    const s = String(raw === null ? '' : raw).trim();
    if (!/^[+-]?\d+$/.test(s)) throw new Error(`BSON $numberLong invalid value: '${raw}' (field '${field}')`);
    try { val = BigInt(s); }
    catch (e) { throw new Error(`BSON $numberLong invalid value: '${raw}' (field '${field}')`); }
  }
  if (val < INT64_MIN || val > INT64_MAX) {
    throw new Error(`BSON $numberLong out of int64 range: '${raw}' (field '${field}')`);
  }
  return val;
}

/**
 * #432：BSON 字符串必须是合法 UTF-8。Buffer.toString('utf8') 对非法字节
 * 静默产出 U+FFFD；用「解码再编码字节完全一致」做严格校验，非法报文报错。
 */
function decodeUtf8Strict(buf, start, end, field) {
  const bytes = buf.subarray(start, end);
  const s = bytes.toString('utf8');
  if (!Buffer.from(s, 'utf8').equals(bytes)) {
    throw new Error(`BSON invalid UTF-8 string (field '${field}')`);
  }
  return s;
}
function encodeUtf8Strict(str, field) {
  // 孤立代理项经 Buffer.from 会变成 U+FFFD，显式拒绝
  const bytes = Buffer.from(str, 'utf8');
  if (decodeUtf8Strict(bytes, 0, bytes.length, field) !== str) {
    throw new Error(`BSON invalid UTF-8 string (field '${field}')`);
  }
  return bytes;
}

/** #403：Decimal128 编解码。保留 34 位十进制精度，不走 double。 */
const DECIMAL128_BIAS = 6176n;
function decimal128ToNumberString(buf, pos) {
  const high32 = buf.readUInt32LE(pos + 12);
  const negative = (high32 >>> 31) === 1;
  const combination = (high32 >>> 26) & 0x1f;
  let biasedExp, sigMsb;
  if ((combination >> 3) === 3) {
    if (combination === 30) return negative ? '-Infinity' : 'Infinity';
    if (combination === 31) return 'NaN';
    biasedExp = (high32 >>> 15) & 0x3fff;
    sigMsb = 8 + ((high32 >>> 14) & 1);
  } else {
    sigMsb = (high32 >>> 14) & 0x7;
    biasedExp = (high32 >>> 17) & 0x3fff;
  }
  // 114 位有效数：4 个 32 位字（buffer 中低字在前）
  const words = [
    (high32 & 0x3fff) | (sigMsb << 14),
    buf.readUInt32LE(pos + 8),
    buf.readUInt32LE(pos + 4),
    buf.readUInt32LE(pos),
  ];
  let coeff = 0n;
  for (const w of words) coeff = (coeff << 32n) | BigInt(w >>> 0);
  if (coeff === 0n) return negative ? '-0' : '0';
  const exponent = biasedExp - Number(DECIMAL128_BIAS);
  return (negative ? '-' : '') + coeff.toString() + 'E' + (exponent >= 0 ? '+' : '') + exponent;
}
function decimal128FromNumberString(str, field) {
  const raw = String(str).trim();
  // 解码产出的原始 16 字节封装，无损回写
  if (/^0x[0-9a-fA-F]{32}$/.test(raw)) return Buffer.from(raw.slice(2), 'hex');
  if (/^[+-]?inf(inity)?$/i.test(raw)) {
    const out = Buffer.alloc(16);
    if (raw[0] === '-') out[15] = 0xf8; else out[15] = 0x78;
    return out;
  }
  if (/^nan$/i.test(raw)) {
    const out = Buffer.alloc(16);
    out[15] = 0x7c;
    return out;
  }
  const m = raw.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/);
  if (!m || (!m[2] && !m[3])) throw new Error(`BSON $numberDecimal invalid value: '${str}' (field '${field}')`);
  const negative = m[1] === '-';
  const intPart = m[2] || '';
  const fracPart = m[3] || '';
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '');
  let exponent = (m[4] ? parseInt(m[4], 10) : 0) - fracPart.length;
  let coeff = BigInt(digits || '0');
  if (coeff === 0n) exponent = 0;
  if (coeff > 10n ** 34n - 1n) throw new Error(`BSON $numberDecimal too many digits: '${str}' (field '${field}')`);
  const biasedExp = BigInt(exponent) + DECIMAL128_BIAS;
  if (biasedExp < 0n || biasedExp > 12287n) throw new Error(`BSON $numberDecimal exponent out of range: '${str}' (field '${field}')`);
  const highCoeff = coeff >> 64n;
  const lowCoeff = coeff & ((1n << 64n) - 1n);
  let high;
  if (((highCoeff >> 49n) & 1n) === 1n) {
    high = (3n << 61n) | ((biasedExp & 0x3fffn) << 47n) | (highCoeff & 0x7fffffffffffn);
  } else {
    high = ((biasedExp & 0x3fffn) << 49n) | (highCoeff & 0x1ffffffffffffn);
  }
  if (negative) high |= (1n << 63n);
  const out = Buffer.alloc(16);
  out.writeBigUInt64LE(lowCoeff, 0);
  out.writeBigUInt64LE(high & ((1n << 64n) - 1n), 8);
  return out;
}

/* ------------------------------------------------------------------ */
/* BSON                                                               */
/* ------------------------------------------------------------------ */

function appendBytes(buf, b) {
  const out = Buffer.concat([buf, b]);
  return out;
}

function bsonDocument(obj) {
  // 简易 BSON 文档编码（定长后修正 size）
  let body = Buffer.alloc(4); // size placeholder
  for (const [k, v] of Object.entries(obj || {})) {
    const name = encodeUtf8Strict(k, k);
    if (v === null || v === undefined) {
      body = Buffer.concat([body, Buffer.from([0x0A]), name, Buffer.from([0])]);
      continue;
    }
    if (typeof v === 'number') {
      // #284：整数按 BSON 规范编 Int32(0x10) / Int64(0x12)，只有真正的浮点
      // 才用 Double(0x01)。此前一律编 double，导致线上类型与驱动预期不符
      // （$type:'int' 永远匹配不到），且 int32 本可 4 字节却占了 8 字节。
      if (Number.isInteger(v)) {
        if (v >= -2147483648 && v <= 2147483647) {
          const b = Buffer.alloc(4);
          b.writeInt32LE(v, 0);
          body = Buffer.concat([body, Buffer.from([0x10]), name, Buffer.from([0]), b]);
        } else if (Number.isSafeInteger(v)) {
          const b = Buffer.alloc(8);
          b.writeBigInt64LE(BigInt(v), 0);
          body = Buffer.concat([body, Buffer.from([0x12]), name, Buffer.from([0]), b]);
        } else {
          // 超出安全整数范围：double 已是唯一无损的表示
          const b = Buffer.alloc(8);
          b.writeDoubleLE(v, 0);
          body = Buffer.concat([body, Buffer.from([0x01]), name, Buffer.from([0]), b]);
        }
        continue;
      }
      const b = Buffer.alloc(8);
      b.writeDoubleLE(v, 0);
      body = Buffer.concat([body, Buffer.from([0x01]), name, Buffer.from([0]), b]);
      continue;
    }
    if (typeof v === 'bigint') {
      // #396：原生 BigInt 直接按 Int64 写入，越界显式报错
      if (v < INT64_MIN || v > INT64_MAX) throw new Error(`BSON bigint out of int64 range: ${v} (field '${k}')`);
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(v, 0);
      body = Buffer.concat([body, Buffer.from([0x12]), name, Buffer.from([0]), b]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && (v.$numberLong !== undefined || v.$long !== undefined)) {
      // #396：扩展 JSON Int64 标记 `$numberLong` / `$long` 都编成 0x12；
      // 直接 BigInt 解析十进制字符串，不走 Number() 中转，越界抛明确错误。
      const val = parseInt64Value(v, k);
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(val, 0);
      body = Buffer.concat([body, Buffer.from([0x12]), name, Buffer.from([0]), b]);
      continue;
    }
    // #403/#404/#397：特殊 BSON 类型标记必须在通用 object 分支之前处理
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$numberDecimal !== undefined) {
      const b = decimal128FromNumberString(v.$numberDecimal, k);
      body = Buffer.concat([body, Buffer.from([0x13]), name, Buffer.from([0]), b]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$timestamp !== undefined) {
      const ts = v.$timestamp || {};
      const b = Buffer.alloc(8);
      b.writeUInt32LE(Number(ts.i) >>> 0, 0); // 规范：increment 在前、timestamp 在后
      b.writeUInt32LE(Number(ts.t) >>> 0, 4);
      body = Buffer.concat([body, Buffer.from([0x11]), name, Buffer.from([0]), b]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$minKey !== undefined) {
      body = Buffer.concat([body, Buffer.from([0xFF]), name, Buffer.from([0])]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$maxKey !== undefined) {
      body = Buffer.concat([body, Buffer.from([0x7F]), name, Buffer.from([0])]);
      continue;
    }
    // A21-S6-04：扩展 JSON `$oid` / `$date` / `$binary` 标记落对应 BSON 类型，不进通用 object 分支
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$oid !== undefined) {
      const oid = new ObjectId(String(v.$oid));
      body = Buffer.concat([body, Buffer.from([0x07]), name, Buffer.from([0]), oid.bytes]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$date !== undefined) {
      const d = v.$date instanceof Date ? v.$date : new Date(typeof v.$date === 'number' ? v.$date : String(v.$date));
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(BigInt(d.getTime()), 0);
      body = Buffer.concat([body, Buffer.from([0x09]), name, Buffer.from([0]), b]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$binary !== undefined) {
      const bin = v.$binary && typeof v.$binary === 'object' ? v.$binary : { base64: v.$binary };
      const data = Buffer.from(String(bin.base64 || ''), 'base64');
      const subtype = bin.subtype !== undefined && bin.subtype !== null ? (bin.subtype & 0xff) : 0;
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32LE(data.length, 0);
      body = Buffer.concat([body, Buffer.from([0x05]), name, Buffer.from([0]), lenBuf,
        Buffer.from([subtype]), data]);
      continue;
    }
    if (v instanceof RegExp) {
      body = Buffer.concat([body, Buffer.from([0x0B]), name, Buffer.from([0]),
        encodeUtf8Strict(v.source, k), Buffer.from([0]),
        encodeUtf8Strict(v.flags, k), Buffer.from([0])]);
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && v.$regex !== undefined) {
      body = Buffer.concat([body, Buffer.from([0x0B]), name, Buffer.from([0]),
        encodeUtf8Strict(String(v.$regex), k), Buffer.from([0]),
        encodeUtf8Strict(String(v.$options || ''), k), Buffer.from([0])]);
      continue;
    }
    if (typeof v === 'boolean') {
      body = Buffer.concat([body, Buffer.from([0x08]), name, Buffer.from([0]), Buffer.from([v ? 1 : 0])]);
      continue;
    }
    if (typeof v === 'string') {
      const str = encodeUtf8Strict(v, k);
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32LE(str.length + 1, 0);
      body = Buffer.concat([body, Buffer.from([0x02]), name, Buffer.from([0]), lenBuf, str, Buffer.from([0])]);
      continue;
    }
    if (Buffer.isBuffer(v)) {
      // #285：BSON Binary 布局 = type 0x05 + 字段名 + int32 长度 +
      // **1 字节 subtype** + length 字节数据。
      // 此前写成 Buffer.from([0, 0])（两个字节），比规范多 1 字节 ——
      // 解码端按规范只跳 1 个 subtype 字节，于是冗余 0x00 被当成数据首字节，
      // 整个字节流错位（[1,2,3,4] 读回成 [0,0,1,2]），且后续字段解析失步。
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32LE(v.length, 0);
      const subtype = (v.subtype !== undefined && v.subtype !== null) ? (v.subtype & 0xff) : 0;
      body = Buffer.concat([body, Buffer.from([0x05]), name, Buffer.from([0]), lenBuf,
        Buffer.from([subtype]), v]);
      continue;
    }
    if (v instanceof Date) {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(BigInt(v.getTime()), 0);
      body = Buffer.concat([body, Buffer.from([0x09]), name, Buffer.from([0]), b]);
      continue;
    }
    if (v instanceof ObjectId) {
      // 必须在通用 object 分支之前：ObjectId 落回 0x03 会丢类型
      body = Buffer.concat([body, Buffer.from([0x07]), name, Buffer.from([0]), v.bytes]);
      continue;
    }
    if (Array.isArray(v)) {
      const arrObj = {};
      v.forEach((x, i) => { arrObj[String(i)] = x; });
      const sub = bsonDocument(arrObj);
      body = Buffer.concat([body, Buffer.from([0x04]), name, Buffer.from([0]), sub]);
      continue;
    }
    if (typeof v === 'object') {
      const sub = bsonDocument(v);
      body = Buffer.concat([body, Buffer.from([0x03]), name, Buffer.from([0]), sub]);
      continue;
    }
    // fallback: int32
    const b = Buffer.alloc(4);
    b.writeInt32LE(Number(v) || 0, 0);
    body = Buffer.concat([body, Buffer.from([0x10]), name, Buffer.from([0]), b]);
  }
  body = Buffer.concat([body, Buffer.from([0])]);
  body.writeInt32LE(body.length, 0);
  return body;
}

function bsonReadDocument(buf, pos) {
  const start = pos;
  const size = buf.readInt32LE(pos); pos += 4;
  const end = start + size;
  const obj = {};
  while (pos < end - 1) {
    const type = buf[pos++];
    // cstring field name
    const nameEnd = buf.indexOf(0, pos);
    if (nameEnd < 0 || nameEnd >= end) throw new Error('BSON malformed field name');
    const name = decodeUtf8Strict(buf, pos, nameEnd, '<field name>');
    pos = nameEnd + 1;
    const r = bsonReadValue(buf, pos, type, end);
    obj[name] = r.value;
    pos = r.pos;
  }
  return { value: obj, pos: end };
}

function bsonReadValue(buf, pos, type, end) {
  switch (type) {
    case 0x01: { const v = buf.readDoubleLE(pos); return { value: v, pos: pos + 8 }; }
    case 0x02: {
      const len = buf.readInt32LE(pos); pos += 4;
      if (len < 1 || pos + len > end) throw new Error('BSON malformed string length');
      const v = decodeUtf8Strict(buf, pos, pos + len - 1, '<string>');
      return { value: v, pos: pos + len };
    }
    case 0x03: { const r = bsonReadDocument(buf, pos); return { value: r.value, pos: r.pos }; }
    case 0x04: {
      const r = bsonReadDocument(buf, pos);
      const arr = [];
      for (let i = 0; i < Object.keys(r.value).length; i++) arr.push(r.value[String(i)]);
      return { value: arr, pos: r.pos };
    }
    case 0x05: {
      // A22-S6-02：Binary 长度必须在文档边界内闭合；越界直接抛 malformed，
      // 不能 slice 到 end 把尾随字段的类型码/名字/字节一并拖进 Buffer。
      const len = buf.readInt32LE(pos);
      if (len < 0 || pos + 5 + len > end) throw new Error('BSON malformed binary length');
      const subtype = buf[pos + 4];
      const v = buf.slice(pos + 5, pos + 5 + len);
      if (subtype !== 0) v.subtype = subtype;
      return { value: v, pos: pos + 5 + len };
    }
    case 0x07: { return { value: ObjectId.fromBytes(buf.slice(pos, pos + 12)), pos: pos + 12 }; }
    case 0x08: { return { value: buf[pos] !== 0, pos: pos + 1 }; }
    case 0x09: { return { value: new Date(Number(buf.readBigInt64LE(pos))), pos: pos + 8 }; }
    case 0x0A: { return { value: null, pos }; }
    case 0x06: { return { value: null, pos }; } // BSON Undefined：零字节载荷
    case 0x0B: {
      // #397：pattern cstring + flags cstring；必须推进实际字节，后续字段才能继续解析
      const pEnd = buf.indexOf(0, pos);
      if (pEnd < 0 || pEnd >= end) throw new Error('BSON malformed RegExp pattern');
      const pattern = decodeUtf8Strict(buf, pos, pEnd, '$regex');
      const fEnd = buf.indexOf(0, pEnd + 1);
      if (fEnd < 0 || fEnd > end) throw new Error('BSON malformed RegExp flags');
      const flags = decodeUtf8Strict(buf, pEnd + 1, fEnd, '$options');
      return { value: { $regex: pattern, $options: flags }, pos: fEnd + 1 };
    }
    case 0x10: { return { value: buf.readInt32LE(pos), pos: pos + 4 }; }
    case 0x11: {
      // #404：Timestamp 是 uint32 increment + uint32 timestamp，不能压成裸 Number
      const i = buf.readUInt32LE(pos);
      const t = buf.readUInt32LE(pos + 4);
      return { value: { $timestamp: { t, i } }, pos: pos + 8 };
    }
    case 0x12: {
      // #396：Int64 必须无损往返 —— 保留完整 64 位值为扩展 JSON `$numberLong`
      // 字符串标记，不再经 Number() 降级成双精度（>2^53 会丢末三位精度）。
      const big = buf.readBigInt64LE(pos);
      return { value: { $numberLong: big.toString() }, pos: pos + 8 };
    }
    case 0x13: {
      // #403：16 字节 Decimal128，按十进制字符串无损回传，游标推进 16
      return { value: { $numberDecimal: decimal128ToNumberString(buf, pos) }, pos: pos + 16 };
    }
    case 0xFF: { return { value: { $minKey: 1 }, pos }; } // #404：零字节占位
    case 0x7F: { return { value: { $maxKey: 1 }, pos }; }
    case 0x0C: case 0x0D: case 0x0E: case 0x0F: {
      // A22-S6-01：已弃用类型 DBPointer(0x0C) / Code(0x0D) / Symbol(0x0E) /
      // CodeWithScope(0x0F)。载荷首段为 cstring；CodeWithScope 还带一个 scope 子文档。
      // 必须按声明载荷逐段推进游标，绝不允许 default 分支跳到文档末尾吞掉尾随字段。
      const pEnd = buf.indexOf(0, pos);
      if (pEnd < 0 || pEnd >= end) throw new Error('BSON malformed deprecated type payload');
      decodeUtf8Strict(buf, pos, pEnd, '<deprecated type>');
      pos = pEnd + 1;
      // 可选 scope 子文档：下 4 字节是合法 int32 文档长度且在边界内就整段跳过
      if (pos + 4 <= end) {
        const scopeSize = buf.readInt32LE(pos);
        if (scopeSize >= 5 && pos + scopeSize <= end) pos += scopeSize;
      }
      return { value: null, pos };
    }
    default: throw new Error(`BSON unknown type code 0x${type.toString(16)}`);
  }
}

function cloneDoc(v) {
  if (v instanceof ObjectId) return v;
  // Date / Buffer / RegExp 必须特判：Date 与 RegExp 的自有枚举键为空，走通用
  // 对象分支会克隆成 {}（每次 $set 更新都把行里既有的 Date/RegExp 静默摧毁）；
  // Buffer 会被克隆成 {0:1,1:2,…} 普通对象，丢掉 Buffer 类型
  if (v instanceof Date) return new Date(v.getTime());
  if (Buffer.isBuffer(v)) return Buffer.from(v);
  if (v instanceof RegExp) return new RegExp(v.source, v.flags);
  if (Array.isArray(v)) return v.map(cloneDoc);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = cloneDoc(v[k]);
    return out;
  }
  return v;
}

/** A20-S6-02：查询/比较前把 BSON Int64（`$numberLong`/`$long`）与 Decimal128
 * （`$numberDecimal`）标记归一为可比较的原生数值。落库文档与查询操作数在解码后
 * 都是扩展 JSON 标记对象；不归一的话等值/范围/$in 比较会按裸对象做，
 * 导致 eq/gte/lte vacuous 全命中、gt/lt/in/decimal 全漏。
 */
function bsonScalarValue(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (v.$numberLong !== undefined || v.$long !== undefined) {
      try { return Number(parseInt64Value(v, '')); } catch (_) { return v; }
    }
    if (v.$numberDecimal !== undefined) {
      const n = Number(String(v.$numberDecimal));
      return Number.isFinite(n) ? n : v;
    }
  }
  return v;
}

/** A20-S6-02：判定是否为 BSON 数值标记对象（等值条件里它是值，不是算子容器）。 */
function isBsonNumericMarker(v) {
  return v && typeof v === 'object' && !Array.isArray(v)
    && (v.$numberLong !== undefined || v.$long !== undefined || v.$numberDecimal !== undefined);
}

/** A20-S6-09：已识别的字段级查询操作符；未识别的 `$` 算子显式报错，不 vacuous 放行。 */
const FIELD_OPS = new Set([
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$all',
  '$regex', '$type', '$size', '$mod', '$elemMatch', '$not', '$options',
]);

/** #220：BSON 类型判别（数组/null/object 不能靠 typeof） */
function bsonTypeOf(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof ObjectId) return 'objectId';
  if (v instanceof Date) return 'date';
  // audit9 A9-C#4：BSON 二进制（类型码 5）解码后为 Buffer，需判别为 binData，
  // 否则 typeof === 'object' 落到 object，$type:'binData'/类型码 5 永不命中。
  if (Buffer.isBuffer(v)) return 'binData';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'bigint') return 'long';
  if (v && typeof v === 'object' && (v.$numberLong !== undefined || v.$long !== undefined)) return 'long';
  if (v && typeof v === 'object' && v.$numberDecimal !== undefined) return 'decimal';
  if (v && typeof v === 'object' && v.$minKey !== undefined) return 'minKey';
  if (v && typeof v === 'object' && v.$maxKey !== undefined) return 'maxKey';
  if (typeof v === 'number') {
    // 与 BSON 编码器口径一致：浮点 → double；int32 范围内的整数 → int；
    // 超出 int32 的安全整数 → long。不再把三个数值子类型统统归并成 number。
    if (!Number.isInteger(v)) return 'double';
    if (v < -2147483648 || v > 2147483647) return 'long';
    return 'int';
  }
  if (typeof v === 'string') return 'string';
  if (typeof v === 'object') return 'object';
  return typeof v;
}

/** #219：子文档深相等（数组有序、ObjectId 按字节） */
function deepEqualMongo(a, b) {
  if (a === b) return true;
  if (a instanceof ObjectId || b instanceof ObjectId) return valuesEqual(a, b);
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqualMongo(x, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqualMongo(a[k], b[k]));
  }
  return false;
}

/** #410：分组键对象需按内容规范化，不能靠对象身份（mapKey 对普通对象返回自身） */
function groupKeyOf(v) {
  if (v instanceof ObjectId) return mapKey(v);
  if (v && typeof v === 'object') {
    return '\0obj:' + JSON.stringify(v, (k, x) => (x instanceof ObjectId ? mapKey(x) : x));
  }
  return mapKey(v);
}

function applyProjection(doc, spec, matchFn) {
  if (!spec || typeof spec !== 'object') return doc;
  const entries = Object.entries(spec);
  // #411：投影值为 {$slice:...}/{$elemMatch:...} 时是对数组求值，不是普通包含
  const opSpecs = new Map();
  for (const [k, v] of entries) {
    if (k === '_id' || !v || typeof v !== 'object' || Array.isArray(v)
      || v instanceof ObjectId || v instanceof Date || v instanceof RegExp) continue;
    const ops = Object.keys(v).filter(x => x.startsWith('$'));
    if (ops.length === 0) continue;
    for (const op of ops) {
      if (op !== '$slice' && op !== '$elemMatch') throw new Error(`Unsupported projection operator: ${op}`);
    }
    opSpecs.set(k, v);
  }
  const inclusion = entries.filter(([k, v]) => k !== '_id' && !!v && !opSpecs.has(k));
  const exclusion = entries.filter(([k, v]) => k !== '_id' && !v);
  // A23-S6-06：纯 $slice/$elemMatch 操作符规格也是包含投影——操作符字段必须计入
  // inclusion 判定；否则规格只剩操作符字段时 inclusion.length===0，落入全量克隆分支，
  // 未投影的其它字段被一起带回。
  const isInclusion = inclusion.length > 0 || opSpecs.size > 0;
  if (isInclusion && exclusion.length) {
    throw new Error('Cannot do inclusion and exclusion in the same projection (except _id)');
  }
  const out = isInclusion ? {} : cloneDoc(doc);
  if (isInclusion && (spec._id === undefined || !!spec._id)) {
    const id = getPath(doc, '_id');
    if (id !== undefined) setPath(out, '_id', id);
  }
  for (const [k] of inclusion) {
    const v = getPath(doc, k);
    if (v !== undefined) setPath(out, k, cloneDoc(v));
  }
  for (const [k, op] of opSpecs) {
    const raw = getPath(doc, k);
    if (raw === undefined || !Array.isArray(raw)) continue;
    let projected;
    if (op.$slice !== undefined) {
      const s = op.$slice;
      if (Array.isArray(s)) {
        const skip = Number(s[0]) || 0, lim = Number(s[1]) || 0;
        projected = raw.slice(skip, skip + lim);
      } else {
        const n = Number(s) || 0;
        projected = n < 0 ? raw.slice(Math.max(0, raw.length + n)) : raw.slice(0, n);
      }
    } else if (op.$elemMatch !== undefined && typeof matchFn === 'function') {
      const hit = raw.find(el => elemMatches(el, op.$elemMatch, matchFn));
      if (hit === undefined) continue;
      projected = [cloneDoc(hit)];
    }
    if (projected !== undefined) setPath(out, k, projected);
  }
  if (!isInclusion) {
    for (const [k] of exclusion) unsetPath(out, k);
    if (spec._id === 0 || spec._id === false) unsetPath(out, '_id');
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 聚合表达式求值（$project 派生字段）                                 */
/* ------------------------------------------------------------------ */

function evalMongoExpr(expr, doc, vars) {
  if (expr === null || typeof expr !== 'object') {
    if (typeof expr === 'string' && expr.startsWith('$$')) {
      // #431：$lookup let 变量（$$var / $$ROOT）
      if (!vars) return undefined;
      const name = expr.slice(2);
      return name === 'ROOT' ? doc : vars[name];
    }
    if (typeof expr === 'string' && expr.startsWith('$')) return getPath(doc, expr.slice(1));
    return expr;
  }
  if (Array.isArray(expr)) return expr.map(x => evalMongoExpr(x, doc, vars));
  const args = (v) => (Array.isArray(v) ? v : [v]);
  const ev = (x) => evalMongoExpr(x, doc, vars);
  const toDate = (x) => {
    const v = ev(x);
    if (v instanceof Date) return v;
    if (typeof v === 'string') { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; }
    return null;
  };
  let result = expr;
  for (const [op, arg] of Object.entries(expr)) {
    switch (op) {
      case '$literal': result = arg; break;
      case '$toUpper': {
        const v = ev(arg);
        result = (v === null || v === undefined) ? null : String(v).toUpperCase();
        break;
      }
      case '$toLower': {
        const v = ev(arg);
        result = (v === null || v === undefined) ? null : String(v).toLowerCase();
        break;
      }
      case '$add': {
        const vals = args(arg).map(ev);
        result = vals.some(v => v === null || v === undefined) ? null : vals.reduce((s, x) => s + Number(x), 0);
        break;
      }
      case '$subtract': {
        const a = args(arg).map(ev);
        result = (a[0] === null || a[0] === undefined || a[1] === null || a[1] === undefined)
          ? null : Number(a[0]) - Number(a[1]);
        break;
      }
      case '$multiply': {
        const vals = args(arg).map(ev);
        result = vals.some(v => v === null || v === undefined) ? null : vals.reduce((s, x) => s * Number(x), 1);
        break;
      }
      case '$divide': {
        const a = args(arg);
        const x = ev(a[0]), y = ev(a[1]);
        const denom = y === null || y === undefined ? NaN : Number(y);
        // A20-S6-03：Mongo 语义除零（或除数为 null/非有限）返回 null，
        // 不能把 0 兜底成 1 再返回商。
        result = (x === null || x === undefined || !Number.isFinite(denom) || denom === 0)
          ? null : Number(x) / denom;
        break;
      }
      case '$concat': {
        // A20-S6-04：任一操作数为 null/undefined 时整体返回 null，
        // 不能把 null 字符串化成 "null" 拼进结果。
        const parts = args(arg).map(ev);
        result = parts.some(p => p === null || p === undefined) ? null : parts.map(String).join('');
        break;
      }
      case '$abs': result = Math.abs(Number(ev(arg)) || 0); break;
      case '$cond': { const c = args(arg); result = ev(c[0]) ? ev(c[1]) : ev(c[2]); break; }
      case '$ifNull': { const c = args(arg); const v = ev(c[0]); result = v === null || v === undefined ? ev(c[1]) : v; break; }
      case '$eq': { const c = args(arg); result = deepEqualMongo(ev(c[0]), ev(c[1])); break; }
      case '$ne': { const c = args(arg); result = !deepEqualMongo(ev(c[0]), ev(c[1])); break; }
      case '$gt': { const c = args(arg); result = ev(c[0]) > ev(c[1]); break; }
      case '$gte': { const c = args(arg); result = ev(c[0]) >= ev(c[1]); break; }
      case '$lt': { const c = args(arg); result = ev(c[0]) < ev(c[1]); break; }
      case '$lte': { const c = args(arg); result = ev(c[0]) <= ev(c[1]); break; }
      case '$in': {
        const c = args(arg);
        const val = ev(c[0]);
        const list = ev(c[1]);
        result = Array.isArray(list) && list.some(x => deepEqualMongo(val, x));
        break;
      }
      case '$nin': {
        const c = args(arg);
        const val = ev(c[0]);
        const list = ev(c[1]);
        result = !(Array.isArray(list) && list.some(x => deepEqualMongo(val, x)));
        break;
      }
      case '$and': result = args(arg).every(x => !!ev(x)); break;
      case '$or': result = args(arg).some(x => !!ev(x)); break;
      case '$not': result = !ev(arg); break;
      case '$size': {
        const a = ev(arg);
        result = Array.isArray(a) ? a.length : null;
        break;
      }
      case '$arrayElemAt': {
        const c = args(arg);
        const a = ev(c[0]);
        const idx = Number(ev(c[1]));
        if (!Array.isArray(a) || !Number.isInteger(idx)) { result = null; break; }
        const i = idx < 0 ? a.length + idx : idx;
        result = a[i];
        break;
      }
      case '$year': { const d = toDate(arg); result = d ? d.getUTCFullYear() : null; break; }
      case '$month': { const d = toDate(arg); result = d ? d.getUTCMonth() + 1 : null; break; }
      case '$dayOfMonth': { const d = toDate(arg); result = d ? d.getUTCDate() : null; break; }
      case '$hour': { const d = toDate(arg); result = d ? d.getUTCHours() : null; break; }
      case '$minute': { const d = toDate(arg); result = d ? d.getUTCMinutes() : null; break; }
      case '$second': { const d = toDate(arg); result = d ? d.getUTCSeconds() : null; break; }
      case '$substr':
      case '$substrCP': {
        const c = args(arg);
        const raw = ev(c[0]);
        // A22-S6-12：首参为 null/缺失字段时整体返回 null，不能字符串化成空串。
        if (raw === null || raw === undefined) { result = null; break; }
        const s = String(raw);
        const start = Number(ev(c[1]));
        if (!Number.isFinite(start)) { result = ''; break; }
        const hasLen = c[2] !== undefined;
        const len = Number(ev(c[2]));
        // 与 Mongo 口径对齐：start 为负按 0 截断；省略长度取到串尾；负长度按空串
        const from = Math.max(0, start);
        result = hasLen && Number.isFinite(len)
          ? s.slice(from, len < 0 ? from : from + len)
          : s.slice(from);
        break;
      }
      case '$mod': {
        const c = args(arg);
        const a = Number(ev(c[0]));
        const b = Number(ev(c[1]));
        result = Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? a % b : null;
        break;
      }
      default:
        // A20-S6-14：未识别的 `$` 聚合表达式必须显式报错（40324），
        // 不能把表达式骨架当普通嵌套对象透传成字段值。非 `$` 字面量对象原样保留。
        if (op.startsWith('$')) {
          const e = new Error(`Unsupported aggregation expression: ${op}`);
          e.code = 40324;
          throw e;
        }
        return expr;
    }
  }
  return result;
}

/** #410：$_id 对象表达式逐行求值（$ 开头当作表达式对象，否则逐字段递归） */
function evalMongoObject(expr, doc, vars) {
  if (expr && typeof expr === 'object' && !Array.isArray(expr)) {
    const keys = Object.keys(expr);
    if (keys.length > 0 && keys.every(k => k.startsWith('$'))) return evalMongoExpr(expr, doc, vars);
    const out = {};
    for (const [k, v] of Object.entries(expr)) out[k] = evalMongoObject(v, doc, vars);
    return out;
  }
  return evalMongoExpr(expr, doc, vars);
}

/** #411：投影 $elemMatch 共用 server._elemMatches 的匹配语义 */
function elemMatches(el, cond, matchFn) {
  if (el !== null && typeof el === 'object' && !Array.isArray(el)) return matchFn(el, cond);
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return false;
  const keys = Object.keys(cond);
  return keys.length > 0 && keys.every(c => c[0] === '$')
    && matchFn({ _val: el }, { _val: cond });
}

/* ------------------------------------------------------------------ */
/* 排序（find 与 aggregate $sort 共用）                                */
/* ------------------------------------------------------------------ */

/** A22-S6-10：BSON 类型族次序（升序）：null → 数值 → 字符串 → 日期 → ObjectId →
 *  布尔 → 数组 → binData → 对象；不同族先按族序，同族内再做类型感知比较。 */
function bsonTypeRank(v) {
  switch (bsonTypeOf(v)) {
    case 'null': return 0;
    case 'int': case 'long': case 'double': return 1;
    case 'string': return 2;
    case 'date': return 3;
    case 'objectId': return 4;
    case 'bool': return 5;
    case 'array': return 6;
    case 'binData': return 7;
    case 'object': return 8;
    default: return 9;
  }
}

function bsonCompareScalar(av, bv) {
  const ta = bsonTypeOf(av), tb = bsonTypeOf(bv);
  if (ta === 'date' && tb === 'date') return av.getTime() - bv.getTime();
  if (ta === 'objectId' && tb === 'objectId') {
    const sa = av.toString(), sb = bv.toString();
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  const numFam = (t) => t === 'int' || t === 'long' || t === 'double';
  if (numFam(ta) && numFam(tb)) {
    const na = Number(av), nb = Number(bv);
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function sortRows(rows, sortSpec) {
  const sortKeys = Object.entries(sortSpec);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of sortKeys) {
      const av = getPath(a, k); const bv = getPath(b, k);
      // valuesEqual：同字节 ObjectId 不 ===，缺这一道相等短路时
      // 相等键会破坏排序稳定性（sort+skip/limit 分页会丢/重文档）
      if (av === bv || valuesEqual(av, bv)) continue;
      const desc = Number(dir) < 0;
      // Issue #47：NULL 的位置随排序方向走（升序在前、降序在后），
      // 与 MongoDB 一致；此前固定返回 1/-1，升序时 null 恒排最后。
      if (av == null) return desc ? 1 : -1;
      if (bv == null) return desc ? -1 : 1;
      const ra = bsonTypeRank(av), rb = bsonTypeRank(bv);
      if (ra !== rb) return desc ? -(ra - rb) : (ra - rb);
      const cmp = bsonCompareScalar(av, bv);
      return desc ? -cmp : cmp;
    }
    return 0;
  });
}

/* ------------------------------------------------------------------ */
/* Server                                                             */
/* ------------------------------------------------------------------ */

class MongoServer {
  constructor(options = {}) {
    this.options = options;
    this.port = options.port ?? 27017;
    this.host = options.host || '127.0.0.1';
    this.dataDir = options.dataDir || null;
    this.maxMessageSize = options.maxMessageSize || 48 * 1024 * 1024;
    this._engine = null;
    this._server = null;
    this._sockets = new Set();
    this._dbCollections = new Map(); // db name → Set of collection names
    this._engineByDb = new Map();    // db name → Database (standalone 模式)
    this._indexesByColl = new Map(); // "db.coll" → [{ name, columns, unique }]
    this._collectionOptions = new Map(); // "db.coll" → create 选项（capped/size/max/validator/...）
    this._cursors = new Map();       // #278：find/getMore 游标
    this._nextCursorId = 1;
    this._nextConnId = 0;            // #459：连接自增标识，游标绑定到创建它的连接
    // #428：游标空闲超时（默认 10 分钟，与 MongoDB 默认 cursor 超时一致），
    // 超时后后台清扫回收；可经 options.cursorIdleTimeoutMs 覆盖。
    this._cursorIdleTimeoutMs = Number(options.cursorIdleTimeoutMs) > 0
      ? Number(options.cursorIdleTimeoutMs) : 10 * 60 * 1000;
    this._cursorTimer = setInterval(() => this._sweepIdleCursors(), Math.min(this._cursorIdleTimeoutMs, 60 * 1000));
    if (typeof this._cursorTimer.unref === 'function') this._cursorTimer.unref();
    this._autoCollections = new Set(); // db.collection 由 Mongo 自动建表（可继续补列）
    // audit11 A/05：多用户认证映射，与 MySQL/PG 共用同一套 options.auth 配置
    this.auth = options.auth || null;
    this.noAuth = options.noAuth === true;
    // audit17 pr5：仅多协议 serve（gateDefaultAuth）在未配置账号且未显式 noAuth 时默认拒绝；
    // 独立 createMongoServer 不设防，保持旧行为。
    this.gateDefaultAuth = options.gateDefaultAuth === true;
    this.onQuery = typeof options.onQuery === 'function' ? options.onQuery : null;
    this._authed = new WeakMap();   // socket → true（已通过认证）
    // A21-S6-01：SASL 会话阶段（started → authed），防止跳过 saslStart 直接 saslContinue 绕过认证
    this._saslStage = new WeakMap();
    this._AUTH_COMMANDS = new Set(['saslStart', 'saslContinue', 'authenticate']);
    this._AUTH_HANDSHAKE = new Set(['hello', 'isMaster', 'ismaster', 'ping', 'buildInfo', 'getParameter', 'endSessions']);
    this._startedAt = Date.now();
  }

  async _getEngine(db = null) {
    if (this._engineByDb && db) {
      if (!this._engineByDb.has(db)) this._engineByDb.set(db, this._createEngine(db));
      return this._engineByDb.get(db);
    }
    if (this._engine) return this._engine;
    this._engine = this._createEngine(null);
    return this._engine;
  }

  _createEngine(db) {
    if (this.dataDir && this.dataDir !== ':memory:') {
      // 与 multiserver 的共享引擎保持一致：目录走 hybrid 模式（每表 .jsql 增量刷盘），
      // 否则 legacy 单文件模式在 insert 路径上从不落盘，数据重启即丢。
      // 兼容旧版单文件库：已存在同名文件则继续用 legacy 模式。
      const dbPath = path.join(this.dataDir, db || 'default');
      let stat = null;
      try { stat = fs.statSync(dbPath); } catch (e) { /* not created yet */ }
      return stat && stat.isFile()
        ? new Database(dbPath, { autoSave: true })
        : new Database(dbPath, { mode: 'hybrid' });
    }
    return new Database(':memory:', { autoSave: false });
  }

  _inferSchema(docs) {
    const defs = {};
    const list = Array.isArray(docs) ? docs : (docs ? [docs] : []);
    for (const doc of list) {
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      for (const [field, value] of Object.entries(doc)) {
        // audit12 D/05：`_id` 是 MongoDB 文档保留主键，只属于文档模型；
        // 不能登记成 SQL 普通业务列，否则 SELECT * 把内部 ObjectId 吐给 SQL 客户端。
        if (field === '_id') continue;
        if (value === null || value === undefined || defs[field]) continue;
        let type = 'string';
        if (typeof value === 'number') type = Number.isInteger(value) ? 'integer' : 'number';
        else if (typeof value === 'boolean') type = 'boolean';
        else if (Array.isArray(value)) type = 'array';
        // Date / Buffer / ObjectId / 嵌套对象一律按 object 透传，避免改写类型
        else if (typeof value === 'object') type = 'object';
        defs[field] = { type };
      }
    }
    return defs;
  }

  /**
   * 集合是否真实存在（#315）。
   * 判据：engine 侧存在该表，或本进程已登记过该集合。
   * 注意不能调用 _ensureCollection —— 那会把集合「创建」出来。
   */
  async _collectionExists(name, db = null) {
    const engine = await this._getEngine(db);
    if (!engine) return false;
    const key = (db || 'default') + '.' + name;
    if (this._autoCollections && this._autoCollections.has(key)) return true;
    if (this._dbCollections && this._dbCollections.has(db) && this._dbCollections.get(db).has(name)) return true;
    if (typeof engine.hasTable === 'function') {
      try { if (engine.hasTable(name)) return true; } catch (_) { /* ignore */ }
    }
    if (engine._tables && engine._tables[name]) return true;
    if (engine._meta && engine._meta.tables && engine._meta.tables[name]) return true;
    return false;
  }

  async _ensureCollection(name, db = null, sample = null) {
    const engine = await this._getEngine(db);
    const key = (db || 'default') + '.' + name;
    // 缺失集合在 Mongo 语义下需要自动建表：getTableSchema 对缺失表抛 1146，
    // 这里按「无 schema」兼容回退（不把兼容层的自动创建当成错误）。
    let schema = null;
    try { schema = engine.getTableSchema(name); } catch (_) { schema = null; }
    const defs = this._inferSchema(sample);
    if (!schema) {
      // createTable 是 async：不 await 的 rejection 会变成 unhandled rejection
      // 杀死进程（并发首写同一集合时 ER_TABLE_EXISTS 就能触发）
      // S10-08：Mongo 集合是文档型动态 schema，空 sample 推断出空 schema 属正常建集合，
      // 不走公开 createTable 的 schema 形状校验，直接走内部建表同步路径。
      if (defs && Object.keys(defs).length > 0) {
        await engine.createTable(name, defs);
      } else if (typeof engine._createTableSync === 'function') {
        engine._createTableSync(name, defs);
      } else {
        await engine.createTable(name, defs);
      }
      this._autoCollections.add(key);
    } else if (Object.keys(schema).length === 0) {
      // #178：Mongo 自动建表后 schema 为空，SQL 侧 SELECT * 拿不到列。
      const table = typeof engine._ensureTable === 'function' ? engine._ensureTable(name) : null;
      if (table && typeof table.addColumn === 'function') {
        for (const field of Object.keys(defs)) {
          if (field === '_id') continue; // audit12 D/05：保留主键不进 SQL schema
          if (!table._schema[field]) table.addColumn(field, defs[field]);
        }
      }
      this._autoCollections.add(key);
    } else {
      // 文档型数据允许新字段；落到 schema 后落盘才不会丢列
      const table = typeof engine._ensureTable === 'function' ? engine._ensureTable(name) : null;
      if (table && typeof table.addColumn === 'function') {
        for (const field of Object.keys(defs)) {
          if (field === '_id') continue; // audit12 D/05：保留主键不进 SQL schema
          if (!table._schema[field]) table.addColumn(field, defs[field]);
        }
      }
    }
    if (db) {
      if (!this._dbCollections.has(db)) this._dbCollections.set(db, new Set());
      this._dbCollections.get(db).add(name);
    }
    // audit9 A9-H#4：Mongo 集合是文档型动态 schema，新字段允许随时加入；
    // 标记给表实例，direct JS API 的 schema 白名单裁剪不对这类集合生效。
    const tbl = typeof engine._ensureTable === 'function' ? engine._ensureTable(name) : null;
    if (tbl) tbl._mongoManaged = true;
    return engine;
  }

  /** A23-S6-13：集合名合法性校验（Mongo 命名空间规则的最小子集），非法返回错误文案。 */
  _invalidCollectionName(name) {
    if (typeof name !== 'string' || name.trim() === '') return 'Invalid namespace: collection name is empty';
    if (name.includes('\0')) return 'Invalid namespace: collection name contains null byte';
    if (name.includes('$')) return 'Invalid namespace: collection name cannot contain \'$\'';
    return null;
  }

  _collectionOptionsKey(db, coll) { return (db || 'default') + '.' + coll; }

  /** A23-S6-03：登记 create 集合选项（capped/size/max/validator/validationLevel/...），并随 meta 落盘。 */
  _saveCollectionOptions(db, coll, options) {
    const opts = {};
    for (const k of ['capped', 'size', 'max', 'validator', 'validationLevel', 'validationAction']) {
      if (options && options[k] !== undefined) opts[k] = options[k];
    }
    this._collectionOptions.set(this._collectionOptionsKey(db, coll), opts);
    const engine = this._engineByDb && this._engineByDb.has(db) ? this._engineByDb.get(db) : this._engine;
    if (engine && engine._meta && engine._meta.tables) {
      const meta = engine._meta.tables[coll];
      if (meta) { meta.options = opts; if (typeof engine._saveMeta === 'function') { try { engine._saveMeta(); } catch (_) { /* 尽力落盘 */ } } }
    }
    return opts;
  }

  /** 读取集合选项：内存登记表优先，缺失时回退引擎 meta 持久化值。 */
  _readCollectionOptions(db, coll) {
    const key = this._collectionOptionsKey(db, coll);
    if (this._collectionOptions.has(key)) return this._collectionOptions.get(key);
    const engine = this._engineByDb && this._engineByDb.has(db) ? this._engineByDb.get(db) : this._engine;
    const meta = engine && engine._meta && engine._meta.tables && engine._meta.tables[coll];
    if (meta && meta.options && typeof meta.options === 'object') return meta.options;
    return {};
  }

  /** A23-S6-03：按集合 validator 的 $jsonSchema.required 做最小校验；返回缺失字段名或 null。 */
  _validateDocAgainstValidator(doc, validator) {
    if (!validator || typeof validator !== 'object') return null;
    const schema = validator.$jsonSchema && typeof validator.$jsonSchema === 'object' ? validator.$jsonSchema : null;
    const required = schema && Array.isArray(schema.required) ? schema.required : [];
    for (const f of required) {
      if (getPath(doc, String(f)) === undefined) return String(f);
    }
    return null;
  }

  listen(cb) {
    this._server = net.createServer((socket) => this._handleSocket(socket));
    this._server.on('error', (err) => {
      if (typeof this.options.onError === 'function') this.options.onError(err);
      else if (cb) cb(err);
    });
    this._server.listen(this.port, this.host, cb ? () => cb() : undefined);
    return this;
  }

  _handleSocket(socket, existing) {
    this._sockets.add(socket);
    socket._mongoConnId = ++this._nextConnId; // #459：游标归属连接标识
    socket.on('close', () => this._sockets.delete(socket));
    let buf = Buffer.isBuffer(existing) ? Buffer.from(existing) : Buffer.alloc(0);
    if (buf.length > this.maxMessageSize) {
      socket.destroy();
      return;
    }
    socket.on('error', () => {});
    let processing = false;
    let again = false;
    const processLoop = async () => {
      if (processing) { again = true; return; }
      processing = true;
      try {
        for (;;) {
          if (buf.length < 4) break;
          const len = buf.readInt32LE(0);
          if (len < 16 || len > this.maxMessageSize) {
            socket.destroy();
            return;
          }
          if (buf.length < len) break;
          const msg = buf.slice(0, len);
          buf = buf.slice(len);
          try {
            await this._handleMessage(socket, msg);
          } catch (e) {
            const errReply = { ok: 0, errmsg: e.message || String(e) };
            if (e && e.code !== undefined) errReply.code = e.code;
            try { socket.write(this._wrapMsg(bsonDocument(errReply), this._reqId(msg))); } catch (_) {}
          }
        }
      } finally {
        processing = false;
        if (again) { again = false; processLoop(); }
      }
    };
    socket.on('data', (chunk) => {
      if (buf.length + chunk.length > this.maxMessageSize * 2) {
        socket.destroy();
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      processLoop();
    });
    if (buf.length > 0) processLoop();
  }

  _reqId(msg) {
    return msg.readInt32LE(4);
  }

  _wrapMsg(payload, responseTo) {
    const id = Math.floor(Math.random() * 0x7fffffff);
    const head = Buffer.alloc(16);
    head.writeInt32LE(16 + 4 + 1 + payload.length, 0); // messageLength
    head.writeInt32LE(id, 4);                      // requestID
    head.writeInt32LE(responseTo, 8);              // responseTo
    head.writeInt32LE(OP_MSG, 12);                 // opCode
    const flags = Buffer.alloc(4);
    return Buffer.concat([head, flags, Buffer.from([0x00]), payload]); // flagBits + kind0
  }

  _wrapReply(payload, requestId) {
    // OP_REPLY: header + responseFlags + cursorID + startingFrom + numberReturned + documents
    const n = 16 + 4 + 8 + 4 + 4 + payload.length;
    const head = Buffer.alloc(16);
    head.writeInt32LE(n, 0);
    head.writeInt32LE(requestId + 1000, 4);
    head.writeInt32LE(requestId, 8);
    head.writeInt32LE(OP_REPLY, 12);
    const rest = Buffer.alloc(4 + 8 + 4 + 4); // responseFlags=0, cursorID=0, startingFrom=0, numberReturned=1
    rest.writeInt32LE(1, 4 + 8 + 4);
    return Buffer.concat([head, rest, payload]);
  }

  async _handleMessage(socket, msg) {
    const op = msg.readInt32LE(12);
    if (op === OP_QUERY) {
      let p = 20; // header + flags
      while (p < msg.length && msg[p] !== 0) p++;
      const ns = msg.toString('utf8', 20, p);
      p = p + 1 + 8; // null terminator + numberToSkip + numberToReturn
      if (p >= msg.length || !ns.endsWith('.$cmd')) {
        socket.write(this._wrapReply(bsonDocument({ ok: 0, errmsg: 'legacy op only supports $cmd' }), this._reqId(msg)));
        return;
      }
      try {
        const body = bsonReadDocument(msg, p).value;
        const command = this._commandName(body);
        const denied = this._authorize(socket, command, body);
        if (denied) {
          socket.write(this._wrapReply(bsonDocument(denied), this._reqId(msg)));
          return;
        }
        this._logCommand(command, body);
        const reply = await this._dispatch(command, body, socket._mongoConnId);
        socket.write(this._wrapReply(bsonDocument(reply), this._reqId(msg)));
      } catch (e) {
        // 保留底层抛出的错误码（如 1049 / 26），与 Mongo 错误回包 { ok:0, code, errmsg } 口径一致。
        const errReply = { ok: 0, errmsg: e.message || String(e) };
        if (e.code !== undefined) errReply.code = e.code;
        if (e.codeName) errReply.codeName = e.codeName;
        socket.write(this._wrapReply(bsonDocument(errReply), this._reqId(msg)));
      }
      return;
    }
    if (op === OP_COMPRESSED) {
      msg = this._decompress(msg);
    }
    if (!msg) {
      socket.write(this._wrapMsg(bsonDocument({ ok: 0, errmsg: 'compression not supported' }), this._reqId(msg || Buffer.alloc(16))));
      return;
    }
    const op2 = msg.readInt32LE(12);
    if (op2 !== OP_MSG) {
      socket.write(this._wrapMsg(bsonDocument({ ok: 0, errmsg: `opCode ${op2} not supported` }), this._reqId(msg)));
      return;
    }
    const flags = msg.readInt32LE(16);
    const hasChecksum = (flags & 1) !== 0;
    if (hasChecksum) {
      // #567：报文末尾 4 字节是 CRC-32C，必须校验而不是直接剥掉
      if (msg.length < 21 || crc32c(msg.subarray(0, msg.length - 4)) !== msg.readUInt32LE(msg.length - 4)) {
        socket.write(this._wrapMsg(bsonDocument({ ok: 0, code: 30093, errmsg: 'OP_MSG checksum mismatch' }), this._reqId(msg)));
        return;
      }
    }
    const msgEnd = hasChecksum ? msg.length - 4 : msg.length;
    let pos = 16 + 4; // header + flagBits
    const body = {};
    let sawBody = false;
    while (pos < msgEnd) {
      const kind = msg[pos++];
      if (kind === 0) {
        const r = bsonReadDocument(msg, pos);
        Object.assign(body, r.value);
        pos = r.pos;
        sawBody = true;
      } else if (kind === 1) {
        // Document sequence: int32 size, cstring identifier, BSON docs
        const size = msg.readInt32LE(pos);
        const end = pos + size;
        if (size < 5 || end > msgEnd) throw new Error('malformed document sequence');
        let p = pos + 4;
        const nameEnd = msg.indexOf(0, p);
        if (nameEnd < 0 || nameEnd >= end) throw new Error('malformed document sequence identifier');
        const ident = msg.toString('utf8', p, nameEnd);
        p = nameEnd + 1;
        const seq = [];
        while (p < end) {
          const r = bsonReadDocument(msg, p);
          seq.push(r.value);
          p = r.pos;
        }
        body[ident] = seq;
        pos = end;
      } else {
        socket.write(this._wrapMsg(bsonDocument({ ok: 0, errmsg: `section kind ${kind} not supported` }), this._reqId(msg)));
        return;
      }
    }
    if (!sawBody) {
      socket.write(this._wrapMsg(bsonDocument({ ok: 0, errmsg: 'missing OP_MSG body section' }), this._reqId(msg)));
      return;
    }
    const command = this._commandName(body);
    const denied = this._authorize(socket, command, body);
    if (denied) {
      socket.write(this._wrapMsg(bsonDocument(denied), this._reqId(msg)));
      return;
    }
    this._logCommand(command, body);
    try {
      const reply = await this._dispatch(command, body, socket._mongoConnId);
      socket.write(this._wrapMsg(bsonDocument(reply), this._reqId(msg)));
    } catch (e) {
      // 保留底层错误码（1049 / 26 等），与 Mongo 错误回包 { ok:0, code, errmsg } 口径一致。
      const errReply = { ok: 0, errmsg: e.message || String(e) };
      if (e.code !== undefined) errReply.code = e.code;
      if (e.codeName) errReply.codeName = e.codeName;
      socket.write(this._wrapMsg(bsonDocument(errReply), this._reqId(msg)));
    }
  }

  _commandName(doc) {
    for (const k of Object.keys(doc)) {
      if (k === '$db' || k === 'lsid' || k === '$clusterTime' || k === '$readPreference' || k === 'readConcern' || k === 'writeConcern') continue;
      return k;
    }
    return 'ping';
  }

  _decompress(msg) {
    try {
      // OP_COMPRESSED 布局：16B 标准头 + int32 originalOpcode(16) +
      // int8 compressorId(20) + int32 uncompressedSize(21) + compressedMessage(25)。
      // compressorId：1=snappy，2=zlib，3=zstd。
      const origOp = msg.readInt32LE(16);
      const compId = msg[20];
      const uncompSize = msg.readInt32LE(21);
      const data = msg.slice(25);
      let out;
      if (compId === 2) out = zlib.inflateSync(data);          // zlib
      else return null;                                         // 1=snappy / 3=zstd 无内置支持
      if (uncompSize > 0 && out.length !== uncompSize) return null;
      const head = Buffer.from(msg.slice(0, 16));
      head.writeInt32LE(origOp, 12);
      return Buffer.concat([head, out]);
    } catch (e) {
      return null;
    }
  }

  _dbOf(doc, fallback = 'test') {
    return doc.$db || fallback;
  }

  /** A20-S6-07：skip 参数校验；合法返回 null，非法返回错误回包。 */
  _validateSkip(skip) {
    if (skip === undefined || skip === null) return null;
    if (typeof skip !== 'number' || !Number.isInteger(skip) || skip < 0) {
      return { ok: 0, code: 2, errmsg: `skip must be a non-negative integer, got ${skip}` };
    }
    return null;
  }

  /** A22-S6-04/15：limit 参数校验；非数字/非整数/负数直接回 BadValue(2)，
   *  不能 Number() 兜底成 0 绕过校验或把浮点静默截断。 */
  _validateLimit(limit, { nonNeg = false } = {}) {
    if (limit === undefined || limit === null) return null;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || (nonNeg && limit < 0)) {
      return { ok: 0, code: 2, errmsg: `limit must be ${nonNeg ? 'a non-negative ' : 'an '}integer, got ${limit}` };
    }
    return null;
  }

  /** A20-S6-11：解析 `db.coll` 命名空间；缺省库名时用 fallbackDb。 */
  _parseNs(ns, fallbackDb) {
    const s = String(ns == null ? '' : ns);
    const dot = s.indexOf('.');
    if (dot < 0) return { db: fallbackDb, coll: s };
    return { db: s.slice(0, dot), coll: s.slice(dot + 1) };
  }

  /** #429：命令级 writeConcern 校验；非法 w/j 回 writeConcernError（ok 仍为 1） */
  _writeConcernError(doc) {
    const wc = doc && doc.writeConcern;
    if (!wc || typeof wc !== 'object' || Array.isArray(wc)) return null;
    if (wc.j !== undefined && typeof wc.j !== 'boolean') {
      return { code: 2, errmsg: 'writeConcern.j must be a boolean' };
    }
    if (wc.w !== undefined) {
      const w = wc.w;
      if (typeof w === 'number') {
        if (!Number.isFinite(w) || w < 0) return { code: 2, errmsg: `invalid writeConcern.w: ${w}` };
      } else if (typeof w === 'string') {
        // 单节点实现只认识 majority 与 0/1；未知标签必须显式报错
        if (w !== 'majority' && w !== '0' && w !== '1') {
          return { code: 2, errmsg: `Unknown writeConcern w: "${w}"` };
        }
      } else {
        return { code: 2, errmsg: `invalid writeConcern.w: ${JSON.stringify(w)}` };
      }
    }
    if (wc.wtimeout !== undefined && (!Number.isFinite(Number(wc.wtimeout)) || Number(wc.wtimeout) < 0)) {
      return { code: 2, errmsg: `invalid writeConcern.wtimeout: ${wc.wtimeout}` };
    }
    return null;
  }

  _withWriteConcern(reply, doc) {
    const err = this._writeConcernError(doc);
    if (err) reply.writeConcernError = err;
    return reply;
  }

  /**
   * audit11 A/05：未配置 `auth` 映射时保持旧行为（不设闸门）；配置后按连接校验凭证，
   * 未授权的命令直接拒绝（code 13），与 MySQL/PG 共用同一套 options.auth 账号表。
   * audit17 pr5：多协议 serve 默认模式（gateDefaultAuth）未配置账号时同样拒绝数据命令，
   * 与 MySQL/PG 口径一致；独立 createMongoServer 保持不设防。
   */
  _authorize(socket, command, body) {
    if (this.auth) {
      if (this._authed.get(socket)) return null;
      if (this._AUTH_COMMANDS.has(command)) {
        const res = this._verifyAuthDoc(command, body, socket);
        if (res.ok) this._authed.set(socket, true);
        return res.ok ? null : res;
      }
      // hello / ping 等握手命令无需凭证即可通过；其余数据命令在未认证时拒绝。
      if (this._AUTH_HANDSHAKE.has(command)) return null;
      return { ok: 0, code: 13, errmsg: 'authentication required: no user credentials presented' };
    }
    if (this.gateDefaultAuth && !this.noAuth) {
      if (this._AUTH_HANDSHAKE.has(command)) return null;
      return { ok: 0, code: 13, errmsg: 'authentication required: no user credentials presented' };
    }
    return null;
  }

  _logCommand(command, body) {
    if (!this.onQuery || command == null) return;
    let coll = null;
    if (body && typeof body === 'object') {
      for (const k of [command, 'find', 'insert', 'update', 'delete', 'count', 'aggregate', 'create', 'drop', 'collection']) {
        if (typeof body[k] === 'string') { coll = body[k]; break; }
      }
    }
    const text = coll ? `${command} ${coll}` : String(command);
    try { this.onQuery(text); }
    catch (e) { /* 日志回调失败不得影响协议流程 */ }
  }

  _verifyAuthDoc(cmd, body, socket) {
    if (cmd === 'saslStart') {
      const mech = String(body.mechanism || '');
      let payload = body.payload;
      if (payload && payload.buffer) payload = payload.buffer;
      if (typeof payload === 'string') payload = Buffer.from(payload, 'base64');
      if (mech !== 'PLAIN') return { ok: 0, code: 17, errmsg: 'unsupported SASL mechanism: ' + mech };
      // PLAIN 载荷布局：\0<username>\0<password>
      const raw = Buffer.isBuffer(payload) ? payload : Buffer.from('');
      const nul1 = raw.indexOf(0);
      const nul2 = nul1 >= 0 ? raw.indexOf(0, nul1 + 1) : -1;
      if (nul1 < 0 || nul2 < 0) return { ok: 0, code: 18, errmsg: 'malformed PLAIN payload' };
      const u = raw.slice(nul1 + 1, nul2).toString('utf8');
      const p = raw.slice(nul2 + 1).toString('utf8');
      const res = this._checkMapUser(u, p);
      if (res.ok) this._saslStage.set(socket, 'started');
      return res;
    }
    if (cmd === 'saslContinue') {
      // A21-S6-01：必须先有成功的 saslStart，否则视为未认证会话，拒绝继续
      if (this._saslStage.get(socket) !== 'started') {
        return { ok: 0, code: 13, errmsg: 'authentication required: SASL session not started' };
      }
      this._saslStage.set(socket, 'authed');
      return { ok: 1 };
    }
    if (cmd === 'authenticate') {
      const u = body.user || body.username;
      const p = body.pwd || body.password;
      return this._checkMapUser(u, p);
    }
    // hello / ping / buildInfo 等握手命令无需凭证
    return { ok: 1 };
  }

  _checkMapUser(u, p) {
    const entry = this.auth[u];
    if (entry === undefined) return { ok: 0, code: 13, errmsg: 'invalid username or password' };
    const want = entry && typeof entry === 'object' ? entry.password : entry;
    if (String(want || '') !== String(p || '')) return { ok: 0, code: 13, errmsg: 'invalid username or password' };
    return { ok: 1 };
  }

  /**
   * audit11 E/06：Mongo 命令名在协议上按大小写不敏感归一。官方驱动 / shell 常发
   * 规范驼峰（`buildInfo`），但部分客户端或脚本发来小写 / 混合大小写变体
   * （`buildinfo`、`BuildInfo`）；进入分发前先映射回规范驼峰命令名，
   * 使同一命令的任意大小写形态命中同一分支，而不是落到 code 59 unknown command。
   */
  _normalizeMongoCommand(cmd) {
    const k = String(cmd == null ? 'ping' : cmd).toLowerCase();
    const CANON = {
      hello: 'hello',
      ismaster: 'isMaster',
      ping: 'ping',
      buildinfo: 'buildInfo',
      serverstatus: 'serverStatus',
      getcmdlineopts: 'getCmdLineOpts',
      getparameter: 'getParameter',
      endsessions: 'endSessions',
      startsession: 'startSession',
      committransaction: 'commitTransaction',
      aborttransaction: 'abortTransaction',
      starttransaction: 'startTransaction',
      listdatabases: 'listDatabases',
      listcollections: 'listCollections',
      create: 'create',
      drop: 'drop',
      insert: 'insert',
      findandmodify: 'findAndModify',
      distinct: 'distinct',
      dropdatabase: 'dropDatabase',
      find: 'find',
      getmore: 'getMore',
      killcursors: 'killCursors',
      update: 'update',
      delete: 'delete',
      createindexes: 'createIndexes',
      listindexes: 'listIndexes',
      dropindexes: 'dropIndexes',
      count: 'count',
      countdocuments: 'countDocuments',
      aggregate: 'aggregate',
      renamecollection: 'renameCollection',
      collstats: 'collStats',
      dbstats: 'dbStats',
      explain: 'explain'
    };
    return CANON[k] || String(cmd);
  }

  async _dispatch(cmd, doc, connId) {

    // audit15 E-03：多文档事务/会话未实现 —— 控制命令与显式开启事务的命令按文档
    // 约定回 IllegalOperation(20) "transactions not supported"，保证驱动
    // withTransaction 在写入前就失败。
    const canon = this._normalizeMongoCommand(cmd);
    const TXN_CONTROL = new Set(['startSession', 'commitTransaction', 'abortTransaction', 'startTransaction']);
    // audit17 U5-06：官方驱动 session.withTransaction() 的写命令可能只带 lsid+txnNumber
    //（不带 startTransaction/autocommit:false），此前漏拦导致更新照常落库、用户误以为
    // 事务可用。凡带 txnNumber 的会话级写入/事务写一律回 IllegalOperation(20)。
    // 本服务端是 standalone（hello 不宣告 replica set），正常单文档写入不带 txnNumber，
    // 因此不会误伤普通 CRUD（audit15 E-03 仍成立）。
    const txnInFlight = doc && (doc.startTransaction !== undefined || doc.autocommit === false || doc.txnNumber !== undefined);
    if (TXN_CONTROL.has(canon) || txnInFlight) {
      return { ok: 0, code: 20, codeName: 'IllegalOperation', errmsg: 'transactions not supported' };
    }

    switch (canon) {
      case 'hello':
      case 'isMaster':
      case 'ismaster':
        return {
          ok: 1, isWritablePrimary: true, helloOk: true, maxWireVersion: 17, minWireVersion: 0,
          maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000,
          localTime: new Date(), logicalSessionTimeoutMinutes: 30,
          // audit9 A9-C#6：connectionId 是每条 TCP 连接的唯一标识，回传 _dispatch 收到的真实 connId，
          // 不再硬编码 1。
          connectionId: connId != null ? connId : 1,
          // A20-S6-08：公告服务端具备的压缩器；驱动按客户端能力与本回包取交集协商。
          // 服务端 _decompress 已支持 zlib（compressorId 2），公告缺失则全链路不启用压缩。
          compression: ['zlib'],
        };
      case 'ping': return { ok: 1 };
      // A22-S6-14：buildInfo 携带握手标准容量/能力字段，口径与 hello 通告一致。
      case 'buildInfo': return {
        ok: 1, version: '6.0.0-jsql-neo', gitVersion: 'jsql-neo', versionArray: [6, 0, 0, 0],
        maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000,
        bits: 64, javascriptEngine: 'mozjs',
      };
      case 'serverStatus': {
        const uptimeMs = Math.max(0, Date.now() - this._startedAt);
        return {
          ok: 1,
          host: this.host,
          version: '6.0.0-jsql-neo',
          process: 'mongod',
          pid: process.pid,
          uptime: Math.floor(uptimeMs / 1000),
          uptimeMillis: uptimeMs,
          localTime: new Date(),
          connections: { current: this._sockets.size, available: 100000, totalCreated: this._sockets.size },
          ok: 1,
        };
      }
      case 'getCmdLineOpts': return { ok: 1, argv: ['jsql-neo'], parsed: {} };
      case 'getParameter': {
        // A21-S6-09：回传所请求参数的取值（不再恒回空 ok:1）
        const reply = { ok: 1 };
        const params = [];
        if (doc.parameter !== undefined) params.push(doc.parameter);
        if (Array.isArray(doc.parameters)) params.push(...doc.parameters);
        else if (doc.parameters && typeof doc.parameters === 'object') params.push(...Object.keys(doc.parameters));
        for (const p of params) {
          const name = String(p);
          if (name === 'featureCompatibilityVersion') reply[name] = { version: '6.12.0' };
        }
        return reply;
      }
      case 'endSessions': return { ok: 1 };
      case 'listDatabases': {
        // audit14 E-05：枚举服务端全部数据库——共享引擎注册表（多协议复用）+ 独立模式
        // 每库引擎注册表 + 数据目录落盘子项；此前只读恒空的 _meta.databases，兜底只回当前库。
        const names = new Set();
        if (this._engineByDb) for (const n of this._engineByDb.keys()) names.add(String(n).trim());
        if (this._engines) for (const n of this._engines.keys()) names.add(String(n).trim());
        const dbDir = this.dataDir && this.dataDir !== ':memory:' ? this.dataDir : null;
        if (dbDir && fs.existsSync(dbDir)) {
          for (const n of fs.readdirSync(dbDir)) {
            if (n.startsWith('.') || n.endsWith('.lock')) continue;
            try {
              const st = fs.statSync(path.join(dbDir, n));
              if (st.isDirectory() || st.isFile()) names.add(n);
            } catch (e) { /* ignore */ }
          }
        }
        if (names.size === 0) names.add(this._dbOf(doc));
        // A21-S6-10：sizeOnDisk 按各库落盘条目真实字节统计，totalSize 为求和（不再硬编码 1 / 库数量）
        const diskSize = (name) => {
          if (!dbDir) return 0;
          const p = path.join(dbDir, name);
          try { const st = fs.statSync(p); return st.isFile() ? st.size : 0; } catch (e) { return 0; }
        };
        const databases = Array.from(names).sort().map(name => {
          const size = diskSize(name);
          return { name, sizeOnDisk: size, empty: size === 0 };
        });
        const totalSize = databases.reduce((s, d) => s + d.sizeOnDisk, 0);
        return { ok: 1, databases, totalSize };
      }
      case 'listCollections': {
        const engine = await this._getEngine(this._dbOf(doc));
        // 内存/hybrid 引擎下 `_meta.tables` 是已建表但未落盘的空 `{}`，
        // 不能单凭它为真就短路；与实时注册表 `_tables` 取并集，两边任一登记都要列出。
        const metaTables = (engine._meta && engine._meta.tables) || {};
        const liveTables = engine._tables || {};
        const tables = Object.keys(Object.assign({}, metaTables, liveTables));
        // A20-S6-12：解析 filter（按名称等值/正则/$in 收敛）与 nameOnly 裁剪字段。
        const filter = doc.filter && typeof doc.filter === 'object' ? doc.filter : {};
        const nameCond = filter.name !== undefined ? filter.name : null;
        const nameMatches = (t) => {
          if (nameCond === null) return true;
          if (nameCond instanceof RegExp) return nameCond.test(t);
          if (nameCond && typeof nameCond === 'object' && !Array.isArray(nameCond)) {
            if (nameCond.$eq !== undefined) return nameCond.$eq === t;
            if (Array.isArray(nameCond.$in)) return nameCond.$in.includes(t);
            // A23-S6-05：否定算子 $ne / $nin / $not
            if (nameCond.$ne !== undefined) return nameCond.$ne !== t;
            if (Array.isArray(nameCond.$nin)) return !nameCond.$nin.includes(t);
            if (nameCond.$not !== undefined) {
              const inner = nameCond.$not;
              if (inner instanceof RegExp) return !inner.test(t);
              if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
                if (inner.$eq !== undefined) return inner.$eq !== t;
                if (Array.isArray(inner.$in)) return !inner.$in.includes(t);
              }
              return inner !== t;
            }
            return false;
          }
          return nameCond === t;
        };
        const nameOnly = doc.nameOnly === true;
        const firstBatch = tables.filter(nameMatches).map((t) => {
          const entry = { name: t, type: 'collection' };
          if (!nameOnly) {
            entry.options = this._readCollectionOptions(this._dbOf(doc), t);
            entry.info = { readOnly: false, uuid: '' };
          }
          return entry;
        });
        return { ok: 1, cursor: { id: { $long: 0 }, ns: `${this._dbOf(doc)}.$cmd.listCollections`, firstBatch } };
      }
      case 'create': {
        // audit9 A9-C#5：对已存在集合再次 create 应按协议回 48 NamespaceExists，
        // 不能恒回 ok:1 把重复建集合静默接受。
        const name = String(doc.create);
        const dbName = this._dbOf(doc);
        // A23-S6-13：空/非法集合名先在协议层归一为 BadValue 错误回包，
        // 不把底层引擎 SQL 错误码（1058 Invalid table name）直接抛给客户端。
        const badName = this._invalidCollectionName(name);
        if (badName) return { ok: 0, code: 2, errmsg: badName };
        if (await this._collectionExists(name, dbName)) {
          return { ok: 0, code: 48, errmsg: `Collection already exists: ${dbName}.${name}`, ns: `${dbName}.${name}` };
        }
        try {
          const engine = await this._ensureCollection(name, dbName);
          // A23-S6-03：保留 capped/size/max/validator/validationLevel 等创建选项并回显。
          this._saveCollectionOptions(dbName, name, doc);
          return { ok: 1, ns: engine ? `${dbName}.${name}` : '' };
        } catch (e) {
          return { ok: 0, code: e && e.code === 1058 ? 2 : (e && e.code) || 2, errmsg: (e && e.message) || 'createCollection failed' };
        }
      }
      case 'drop': {
        const dbName = this._dbOf(doc);
        const collName = String(doc.drop);
        try {
          const engine = await this._getEngine(dbName);
          // 必须 await：dropTable 是 async，同步 try/catch 接不住它的 rejection，
          // 不 await 会变成 unhandled rejection 直接杀死整个进程
          await engine.dropTable(collName);
        } catch (e) {
          // Mongo 对不存在的 collection drop 也返回 ok
        }
        // A22-S6-13：无论表是否存在，都摘除该集合残留的索引登记，避免陈旧唯一约束复活。
        await this._dropIndexRegistry(dbName, collName);
        return { ok: 1, ns: `${dbName}.${collName}` };
      }
      case 'insert': {
        const coll = String(doc.insert);
        const docs = doc.documents || [];
        // A23-S6-13：非法集合名在协议层归一为 BadValue，不暴露底层引擎 1058。
        const badName = this._invalidCollectionName(coll);
        if (badName) return { ok: 0, code: 2, errmsg: badName };
        let engine;
        try {
          engine = await this._ensureCollection(coll, this._dbOf(doc), docs);
        } catch (e) {
          return { ok: 0, code: e && e.code === 1058 ? 2 : (e && e.code) || 2, errmsg: (e && e.message) || 'insert failed' };
        }
        await this._restoreIndexes(this._dbOf(doc), coll);
        const ids = [];
        const writeErrors = [];
        // A23-S6-03：集合 validator（$jsonSchema.required）在写入路径最小校验。
        const collValidator = this._readCollectionOptions(this._dbOf(doc), coll).validator;
        // #255：MongoDB 的 insert 命令 ordered 选项默认 true ——
        // 一旦某条文档写入失败（如 E11000 重复键），**后续文档不再插入**。
        // 此前循环从头到尾没读 doc.ordered，冲突之后continue 继续插下一条，
        // 导致「本应中止保护上游批次语义」的写入实际全部落库。
        const ordered = doc.ordered !== false;
        for (let i = 0; i < docs.length; i++) {
          const doc2 = { ...docs[i] };
          // #566：握手通告的 maxBsonObjectSize 必须在写入路径真正校验
          const bsonSize = bsonDocument(doc2).length;
          if (bsonSize > 16777216) {
            return { ok: 0, code: 10334, errmsg: `BSON document too large: ${bsonSize} bytes (max 16777216)` };
          }
          // #430：文档缺省 `_id` 时服务端兜底生成 ObjectId —— MongoDB 每条文档
          // 必有 `_id`；生成后再走既有唯一性查重与落库流程。
          if (doc2._id === undefined) doc2._id = ObjectId.generate();
          // A23-S6-03：validator 校验失败按 121 DocumentValidationFailure 记 writeError。
          const missingField = this._validateDocAgainstValidator(doc2, collValidator);
          if (missingField) {
            writeErrors.push({
              index: i, code: 121,
              errmsg: `Document failed validation: missing required field '${missingField}'`,
            });
            if (ordered) break;
            continue;
          }
          // 检查 _id 唯一性
          // Issue #44：索引查找是严格相等的，空结果不能直接当「不存在」——
          // 查询值与已存值的类型不一致时会漏判。这里再加一道按 schema 归一的直接扫描。
          // 相等判断走 valuesEqual：同字节 ObjectId 与同 hex String 是两个不同的键。
          if (doc2._id !== undefined) {
            let dup = false;
            const existing = await engine.find(coll, { _id: doc2._id });
            if (existing.length > 0) dup = true;
            if (!dup) {
              const table = typeof engine._ensureTable === 'function' ? engine._ensureTable(coll) : null;
              if (table && Array.isArray(table._rows) && typeof table._coerceQueryValue === 'function') {
                const idKey = table._coerceQueryValue('_id', doc2._id);
                if (table._rows.some((r) => r && !r._deleted && valuesEqual(r._id, idKey))) dup = true;
              }
            }
            if (dup) {
              // 真重复必须可见：ordered:false 下 MongoDB 逐条报 E11000 writeErrors，
              // 此前静默丢弃导致计数对不上也无从发现（同 hex 异类型 _id 误判为重复）
              writeErrors.push({
                index: i,
                code: 11000,
                errmsg: `E11000 duplicate key error collection: ${this._dbOf(doc)}.${coll} index: _id_ dup key: { _id: ${doc2._id instanceof ObjectId ? doc2._id.toString() : JSON.stringify(doc2._id)} }`,
                keyPattern: { _id: 1 },
                keyValue: { _id: doc2._id },
              });
              // #255：ordered:true 时首个写入失败即中止本批（后续文档不插入）
              if (ordered) break;
              continue;
            }
          }
          // #221：二级唯一索引必须真正拦截重复键
          {
            const idxKey = this._dbOf(doc) + '.' + coll;
            const uniqIdx = (this._indexesByColl.get(idxKey) || []).filter(ix => ix.unique && ix.name !== '_id_');
            if (uniqIdx.length > 0) {
              const existingRows = await engine.find(coll, {});
              let dupIdx = null;
              for (const ix of uniqIdx) {
                if (ix.columns.some(c => getPath(doc2, c) === undefined || getPath(doc2, c) === null)) continue;
                // A20-S6-05：部分唯一索引只约束满足 partialFilterExpression 的文档；
                // 豁免文档既不参与查重，也不与豁免/受约束的既有行比较。
                if (ix.partialFilterExpression && !this._match(doc2, ix.partialFilterExpression)) continue;
                const hit = existingRows.some(r =>
                  (!ix.partialFilterExpression || this._match(r, ix.partialFilterExpression))
                  && ix.columns.every(c => deepEqualMongo(getPath(r, c), getPath(doc2, c))));
                if (hit) { dupIdx = ix; break; }
              }
              if (dupIdx) {
                const keyValue = Object.fromEntries(dupIdx.columns.map(c => [c, getPath(doc2, c)]));
                writeErrors.push({
                  index: i, code: 11000,
                  errmsg: `E11000 duplicate key error collection: ${this._dbOf(doc)}.${coll} index: ${dupIdx.name} dup key: ${JSON.stringify(keyValue)}`,
                  keyPattern: Object.fromEntries(dupIdx.columns.map(c => [c, 1])),
                  keyValue,
                });
                // #255：ordered:true 时首个写入失败即中止本批
                if (ordered) break;
                continue;
              }
            }
          }
          await engine.insert(coll, doc2);
          ids.push(doc2._id);
        }
        const reply = { ok: 1, n: ids.length };
        if (writeErrors.length > 0) reply.writeErrors = writeErrors;
        return this._withWriteConcern(reply, doc);
      }
      case 'findAndModify': {
        const coll = String(doc.findAndModify);
        // #568 等价写法：非 upsert 的 findAndModify 命中缺失集合是空操作，
        // 不能像读命令那样 _ensureCollection 登记空壳集合；只有 upsert 可能插入时才建表。
        const engine = doc.upsert
          ? await this._ensureCollection(coll, this._dbOf(doc))
          : await this._getEngine(this._dbOf(doc));
        const q = doc.query || {};
        let rows = await this._matching(engine, coll, q);
        if (doc.sort && typeof doc.sort === 'object' && !Array.isArray(doc.sort)) {
          rows = sortRows(rows, doc.sort);
        }
        const found = rows[0] || null;
        const updateDoc = doc.update || {};
        const isModifier = Object.keys(updateDoc).some(k => k.startsWith('$'));
        let value = null;
        let upsertedId;
        if (found) {
          if (doc.remove) {
            await this._removeRows(engine, coll, [found]);
            value = found;
          } else if (isModifier) {
            const patched = cloneDoc(found);
            applyModifier(patched, updateDoc, { strict: true });
            await this._patchRows(engine, coll, [found], updateDoc);
            value = doc.new ? patched : found;
          } else {
            // #218：无 $ 运算符 = replacement，整体替换而非合并
            const patched = cloneDoc(updateDoc);
            if (found._id !== undefined) patched._id = found._id;
            await this._replaceRows(engine, coll, [found], updateDoc);
            value = doc.new ? patched : found;
          }
        } else if (doc.upsert) {
          // #224：upsert 时修饰符必须求值，不能把 $inc 当字面字段
          let merged;
          if (isModifier) {
            merged = this._nonDollarQuery(q);
            applyModifier(merged, updateDoc, { strict: true, isInsert: true });
          } else {
            merged = cloneDoc(updateDoc);
          }
          if (merged._id === undefined && q._id !== undefined) merged._id = q._id;
          // #669：upsert 插入新文档同样兜底生成 _id（与 insert 路径 #430 一致），
          // 否则落库文档违反「每条文档必有 _id」，驱动侧 upsertedId 也拿不到主键。
          if (merged._id === undefined) merged._id = ObjectId.generate();
          await engine.insert(coll, merged);
          upsertedId = merged._id;
          value = doc.new ? { ...merged } : null;
        }
        // A23-S6-02：upsert 插入新文档时 lastErrorObject 必须回 upserted 主键，
        // 驱动侧据此回填 upsertedId（与 update 命令路径 upserted:[{index,_id}] 对齐）。
        const lastErrorObject = { n: found ? 1 : (doc.upsert ? 1 : 0), updatedExisting: !!found };
        if (upsertedId !== undefined) lastErrorObject.upserted = upsertedId;
        return this._withWriteConcern({ ok: 1, value, lastErrorObject }, doc);
      }
      case 'distinct': {
        const coll = String(doc.distinct);
        const engine = await this._getEngine(this._dbOf(doc));
        const key = String(doc.key || '');
        const rows = await this._matching(engine, coll, doc.query);
        const seen = new Set();
        const values = [];
        for (const r of rows) {
          // #216：distinct 支持 dot notation，复用 getPath
          const v = getPath(r, key);
          if (v === undefined) continue;
          // Mongo 语义：字段值是数组时逐个取出元素参与去重，不能把整个数组当单个值
          const elements = Array.isArray(v) ? v : [v];
          for (const el of elements) {
            if (el === undefined) continue;
            // ObjectId 与同 hex String 是不同的值：\0 前缀不会与 JSON.stringify 结果冲突
            const dk = el instanceof ObjectId ? '\0oid:' + el.toString() : JSON.stringify(el);
            if (!seen.has(dk)) { seen.add(dk); values.push(el); }
          }
        }
        // A21-S6-06：distinct 去重后按值升序返回（Mongo 语义）
        values.sort((a, b) => {
          if (a instanceof ObjectId && b instanceof ObjectId) return a.toString() < b.toString() ? -1 : 1;
          const an = typeof a === 'number', bn = typeof b === 'number';
          if (an && bn) return a - b;
          if (an) return -1;
          if (bn) return 1;
          if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
          return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
        });
        return { ok: 1, values };
      }
      case 'dropDatabase': {
        const dbName = String(doc.$db || 'test');
        // 共享引擎路径（MultiServer）：与 MySQL DROP DATABASE 对齐——停引擎、摘注册表、
        // 登记 _dropped，阻断陈旧连接在已删库上复活/续写。standalone 路径走下方兜底清表。
        if (typeof this._dropSharedDatabase === 'function') {
          await this._dropSharedDatabase(dbName);
          this._dbCollections.delete(dbName);
          return { ok: 1, dropped: dbName };
        }
        const engine = await this._getEngine(dbName);
        const colls = this._dbCollections.get(dbName);
        if (colls) {
          for (const c of colls) {
            // 同上：await 接住 async dropTable 的 rejection。
            // 此处为尽力清理：集合元数据随后统一失效，drop 失败不会残留可见表。
            try { await engine.dropTable(c); } catch (_) { /* 尽力清理，见上 */ }
          }
          this._dbCollections.delete(dbName);
        }
        return { ok: 1, dropped: dbName };
      }
      case 'find': {
        const coll = String(doc.find);
        const engine = await this._getEngine(this._dbOf(doc));
        let rows = await this._matching(engine, coll, doc.filter);
        // sort 必须先于 skip/limit：否则分页取到的是存储顺序的页
        if (doc.sort && typeof doc.sort === 'object' && !Array.isArray(doc.sort)) {
          rows = sortRows(rows, doc.sort);
        }
        // audit9 A9-C#7：skip 必须为非负整数；负数/非整数属非法查询，直接报错，
        // 不能像此前那样被 `skip > 0` 判否后静默归零、等价于不跳过。
        // A22-S6-15：非数字字符串兜底成 0 会绕过整数校验；limit 同口径校验。
        const skipErr = this._validateSkip(doc.skip);
        if (skipErr) return skipErr;
        const skip = typeof doc.skip === 'number' ? doc.skip : 0;
        if (skip > 0) rows = rows.slice(skip);
        const limitErr = this._validateLimit(doc.limit);
        if (limitErr) return limitErr;
        const limit = typeof doc.limit === 'number' ? doc.limit : 0;
        // #316：MongoDB 的 find 负 limit 表示「取 |limit| 条并单批返回」。
        // 此前只判断 limit > 0，负值落到「不截断」分支，把整批文档全返回了。
        const effLimit = limit < 0 ? -limit : limit;
        if (effLimit > 0) rows = rows.slice(0, effLimit);
        const projection = doc.projection || doc.fields;
        if (projection) {
          const matcher = (el, cond) => this._elemMatches(el, cond);
          rows = rows.map(r => applyProjection(r, projection, matcher));
        }
        // #278：尊重 batchSize，剩余行留在游标里由 getMore 取
        const batchSize = Number(doc.batchSize) > 0 ? Math.trunc(Number(doc.batchSize)) : 101;
        const ns = `${this._dbOf(doc)}.${coll}`;
        const firstBatch = rows.slice(0, batchSize);
        let cursorId = 0;
        if (rows.length > firstBatch.length) {
          cursorId = this._nextCursorId++;
          this._cursors.set(cursorId, { rows: rows.slice(firstBatch.length), ns, coll, db: this._dbOf(doc), batchSize, lastActive: Date.now(), connId });
        }
        return { ok: 1, cursor: { id: { $long: cursorId }, ns, firstBatch } };
      }
      case 'getMore': {
        const id = this._parseCursorId(doc.getMore);
        const cur = this._cursors.get(id);
        if (!cur) return { ok: 0, errmsg: 'cursor not found', code: 43 };
        // #459：游标与创建它的连接绑定；其他连接 getMore 一律回 cursorNotFound(43)。
        if (cur.connId !== connId) return { ok: 0, errmsg: 'cursor not found', code: 43 };
        // A22-S6-05：游标同时绑定命名空间；命令自带的 collection/$db 与登记 ns
        // 不一致时按 cursorNotFound(43) 拒绝，不能跨集合名取走原批次。
        const cmdColl = doc.collection != null ? String(doc.collection) : null;
        const cmdDb = this._dbOf(doc);
        if (cmdColl !== null && (cur.coll !== cmdColl || cur.db !== cmdDb)) {
          return { ok: 0, errmsg: 'cursor not found', code: 43 };
        }
        // #428：空闲超时后游标已被清扫，再 getMore 回 cursorNotFound(43)。
        if (Date.now() - (cur.lastActive || 0) > this._cursorIdleTimeoutMs) {
          this._cursors.delete(id);
          return { ok: 0, errmsg: 'cursor not found', code: 43 };
        }
        cur.lastActive = Date.now();
        // A20-S6-10：getMore 命令自带的 batchSize 覆盖 find 时登记的批量大小；
        // 缺失/非法时回退游标登记值。
        const effBatch = Number(doc.batchSize) > 0 ? Math.trunc(Number(doc.batchSize)) : cur.batchSize;
        const nextBatch = cur.rows.slice(0, effBatch);
        cur.rows = cur.rows.slice(nextBatch.length);
        let nextId = id;
        if (cur.rows.length === 0) { this._cursors.delete(id); nextId = 0; }
        return { ok: 1, cursor: { id: { $long: nextId }, ns: cur.ns, nextBatch } };
      }
      case 'killCursors': {
        // #428：主动销毁游标。按 MongoDB 口径回
        // cursorsKilled / cursorsNotFound / cursorsAlive / cursorsUnknown。
        const ids = Array.isArray(doc.cursors) ? doc.cursors : [];
        const cursorsKilled = [];
        const cursorsNotFound = [];
        const cursorsAlive = [];
        const cursorsUnknown = [];
        for (const raw of ids) {
          const id = this._parseCursorId(raw);
          if (this._cursors.has(id)) {
            this._cursors.delete(id);
            cursorsKilled.push(raw);
          } else {
            cursorsNotFound.push(raw);
          }
        }
        return { ok: 1, cursorsKilled, cursorsNotFound, cursorsAlive, cursorsUnknown };
      }
      case 'update': {
        const coll = String(doc.update);
        const updates = doc.updates || [];
        // #568 等价写法：非 upsert 的 update 在缺失集合上是空操作，不应登记空壳集合；
        // 只有条目声明了 upsert（可能插入新文档）时才按需建表。
        const hasUpsert = updates.some(u => u && u.upsert);
        const engine = hasUpsert
          ? await this._ensureCollection(coll, this._dbOf(doc))
          : await this._getEngine(this._dbOf(doc));
        let n = 0, nModified = 0;
        const upserted = [];
        try {
        for (let ui = 0; ui < updates.length; ui++) {
          const u = updates[ui];
          const q = u.q || {};
          const updateDoc = u.u || {};
          const isModifier = Object.keys(updateDoc).some(k => k.startsWith('$'));
          const multi = u.multi === true;
          const targets = await this._matching(engine, coll, q);
          if (!targets.length && u.upsert) {
            // #224：upsert 时对查询等值字段应用修饰符
            let merged;
            if (isModifier) {
              merged = this._nonDollarQuery(q);
              const eff = this._expandArrayFilters(updateDoc, u.arrayFilters, merged, q);
              applyModifier(merged, eff, { strict: true, isInsert: true });
            } else {
              merged = cloneDoc(updateDoc);
            }
            if (merged._id === undefined && q._id !== undefined) merged._id = q._id;
            // #669：update 命令 upsert 分支兜底生成 _id，与 insert / findAndModify 口径一致。
            if (merged._id === undefined) merged._id = ObjectId.generate();
            await engine.insert(coll, merged);
            n++;
            // #427：upsert 单独回 upserted，不计入 nModified
            upserted.push({ index: ui, _id: merged._id });
            continue;
          }
          const applyOne = async (target) => {
            // #414：$[id] 按 arrayFilters 与当前文档展开；$[] 全位置无需过滤器
            const eff = this._expandArrayFilters(updateDoc, u.arrayFilters, target, q);
            let patched;
            if (isModifier) {
              patched = cloneDoc(target);
              applyModifier(patched, eff, { strict: true });
            } else {
              patched = cloneDoc(eff || {});
              if (target._id !== undefined) patched._id = target._id;
            }
            // #immutable：_id 是不可变主键，$set（或整体替换）不允许把 _id 改成另一个值，
            // 否则旧主键行被孤儿化、新主键落库；与 MongoDB 协议报错口径一致。
            if (!deepEqualMongo(target._id, patched._id)) {
              throw new Error("Performing an update on the path '_id' would modify the immutable field '_id'");
            }
            // #427：只有前后值真的变化才算 modified（no-op 不计）
            const changed = !deepEqualMongo(patched, target)
              || Object.keys(target).some(k => !(k in patched));
            if (isModifier) await this._patchRows(engine, coll, [target], eff);
            else await this._replaceRows(engine, coll, [target], eff);
            n++;
            if (changed) nModified++;
          };
          if (multi) {
            for (const target of targets) await applyOne(target);
          } else if (targets[0]) {
            await applyOne(targets[0]);
          }
        }
        } catch (e) {
          // audit13 E/01：唯一索引冲突由 _checkUniqueIndexes 打上 11000，
          // 此处 catch 不能无条件覆写成 9；保留原始错误码（无码时兜底 9）。
          return this._withWriteConcern({ ok: 0, errmsg: e.message, code: e.code || 9, n, nModified }, doc);
        }
        const reply = { ok: 1, n, nModified };
        if (upserted.length > 0) reply.upserted = upserted;
        return this._withWriteConcern(reply, doc);
      }
      case 'delete': {
        const coll = String(doc.delete);
        // #568 等价写法：delete 对缺失集合是空操作，走只读引擎取数，不登记空壳集合。
        const engine = await this._getEngine(this._dbOf(doc));
        let n = 0;
        for (const d of (doc.deletes || [])) {
          const rows = await this._matching(engine, coll, d.q || {});
          // MongoDB delete: limit=1 means delete only one, limit=0 means delete all；
          // audit9 A9-C#10：其他取值非法，必须报错，不能静默落入全删分支。
          if (d.limit !== undefined && d.limit !== null && d.limit !== 0 && d.limit !== 1) {
            return this._withWriteConcern({ ok: 0, code: 2, errmsg: `Invalid limit in delete: ${d.limit}; must be 0 or 1` }, doc);
          }
          const toDelete = d.limit === 1 ? rows.slice(0, 1) : rows;
          if (toDelete.length > 0) await this._removeRows(engine, coll, toDelete);
          n += toDelete.length;
        }
        return this._withWriteConcern({ ok: 1, n }, doc);
      }
      case 'createIndexes': {
        // #221：登记唯一/普通索引定义，供 insert/update 校验与 listIndexes 返回
        const coll = String(doc.createIndexes);
        const dbName = this._dbOf(doc);
        await this._ensureCollection(coll, dbName);
        const key = dbName + '.' + coll;
        const list = await this._restoreIndexes(dbName, coll);
        // #570：登记前的索引数量，不能硬编码为 1
        const numIndexesBefore = list.length;
        for (const spec of (doc.indexes || [])) {
          const keySpec = spec.key || {};
          const columns = Object.keys(keySpec);
          if (columns.length === 0) continue;
          // A23-S6-07：自动命名按方向生成 key_1 / key_-1，不能把方向后缀硬编码 _1。
          const name = spec.name || columns.map(c => c + '_' + (keySpec[c] === -1 ? '-1' : '1')).join('_');
          // #281：保留方向（{a:-1}），listIndexes 原样回包
          // audit15 E-06：登记 TTL 选项 expireAfterSeconds（秒），供 listIndexes 回传与过期过滤
          // A23-S6-10：文本索引 weights / default_language / language_override 原样登记并回显。
          const entry = {
            name, columns, keySpec, unique: !!spec.unique, sparse: !!spec.sparse,
            ...(spec.partialFilterExpression !== undefined ? { partialFilterExpression: spec.partialFilterExpression } : {}),
            ...(typeof spec.expireAfterSeconds === 'number' ? { expireAfterSeconds: spec.expireAfterSeconds } : {}),
            ...(spec.weights !== undefined ? { weights: spec.weights } : {}),
            ...(spec.default_language !== undefined ? { default_language: spec.default_language } : {}),
            ...(spec.language_override !== undefined ? { language_override: spec.language_override } : {}),
          };
          const at = list.findIndex(i => i.name === name);
          if (at >= 0) {
            // A22-S6-09：同名索引规格不一致必须回 IndexOptionsConflict(86)，
            // 不能静默覆盖既有定义；规格完全一致才视为幂等重建。
            const old = list[at];
            const sameSpec = JSON.stringify(old.keySpec || {}) === JSON.stringify(keySpec)
              && !!old.unique === !!spec.unique
              && !!old.sparse === !!spec.sparse;
            if (!sameSpec) {
              return {
                ok: 0, code: 86, codeName: 'IndexOptionsConflict',
                errmsg: `Index already exists with a different configuration: ${name}`,
                ns: `${dbName}.${coll}`,
              };
            }
            list[at] = entry;
          } else {
            list.push(entry);
          }
        }
        this._indexesByColl.set(key, list);
        await this._persistIndexes(dbName, coll, list);
        return { ok: 1, createdCollectionAutomatically: false, numIndexesBefore, numIndexesAfter: list.length };
      }
      case 'listIndexes': {
        const coll = String(doc.listIndexes);
        const dbName = this._dbOf(doc);
        const key = dbName + '.' + coll;
        // #315：对不存在的集合必须按协议报 nsNotFound(26)，
        // 此前兜底塞了一条虚构的 _id_ 索引并回 ok:1，
        // 元数据巡检工具会把不存在的集合误判为「已有 _id_ 索引」。
        if (!this._indexesByColl.has(key) && !(await this._collectionExists(coll, dbName))) {
          return { ok: 0, errmsg: 'ns not found', code: 26 };
        }
        const list = await this._restoreIndexes(dbName, coll);
        const ns = `${dbName}.${coll}`;
        const firstBatch = list.map(i => {
          const idx = {
            v: 2, key: i.keySpec || Object.fromEntries(i.columns.map(c => [c, 1])), name: i.name, ns,
            // A20-S6-13：原样回显 unique/sparse/partialFilterExpression 索引选项
          };
          if (i.unique) idx.unique = true;
          if (i.sparse) idx.sparse = true;
          if (i.partialFilterExpression !== undefined) idx.partialFilterExpression = i.partialFilterExpression;
          if (typeof i.expireAfterSeconds === 'number') idx.expireAfterSeconds = i.expireAfterSeconds;
          // A23-S6-10：文本索引专属选项原样回显。
          if (i.weights !== undefined) idx.weights = i.weights;
          if (i.default_language !== undefined) idx.default_language = i.default_language;
          if (i.language_override !== undefined) idx.language_override = i.language_override;
          return idx;
        });
        return { ok: 1, cursor: { id: { $long: 0 }, ns, firstBatch } };
      }
      case 'dropIndexes': {
        const coll = String(doc.dropIndexes);
        const dbName = this._dbOf(doc);
        const key = dbName + '.' + coll;
        const list = await this._restoreIndexes(dbName, coll);
        // A22-S6-03：nIndexesWas 表示删除前的索引数量，必须在清空/过滤前记录。
        const was = list.length;
        const spec = doc.index;
        if (spec === '*') {
          list.length = 0;
          list.push({ name: '_id_', columns: ['_id'], unique: true });
          this._indexesByColl.set(key, list);
        } else {
          const name = typeof spec === 'string' ? spec : Object.keys(spec || {}).map(c => c + '_' + (spec[c] < 0 ? '-1' : '1')).join('_');
          this._indexesByColl.set(key, list.filter(i => i.name !== name));
        }
        await this._persistIndexes(dbName, coll, this._indexesByColl.get(key));
        return { ok: 1, nIndexesWas: was };
      }
      case 'count': {
        const coll = String(doc.count);
        const engine = await this._getEngine(this._dbOf(doc));
        let rows = await this._matching(engine, coll, doc.query);
        // A20-S6-07：skip 非法（负数/非整数/非数字）必须像 find 一样报错，
        // 不能静默兜底成 0。
        const skipErr = this._validateSkip(doc.skip);
        if (skipErr) return skipErr;
        const skip = typeof doc.skip === 'number' ? Math.trunc(doc.skip) : 0;
        if (skip > 0) rows = rows.slice(skip);
        // A22-S6-04：limit 必须为非负整数；字符串/浮点/负数回 BadValue，不静默兜底。
        const limitErr = this._validateLimit(doc.limit, { nonNeg: true });
        if (limitErr) return limitErr;
        const limit = typeof doc.limit === 'number' ? Math.trunc(doc.limit) : 0;
        return { ok: 1, n: limit > 0 ? Math.min(rows.length, limit) : rows.length };
      }
      case 'countDocuments': {
        // 官方驱动的 collection.countDocuments() 发送此命令；filter 字段名与 count 的 query 不同。
        const coll = String(doc.countDocuments);
        const engine = await this._getEngine(this._dbOf(doc));
        let rows = await this._matching(engine, coll, doc.filter);
        const skipErr = this._validateSkip(doc.skip);
        if (skipErr) return skipErr;
        const skip = typeof doc.skip === 'number' ? Math.trunc(doc.skip) : 0;
        if (skip > 0) rows = rows.slice(skip);
        const limitErr = this._validateLimit(doc.limit, { nonNeg: true });
        if (limitErr) return limitErr;
        const limit = typeof doc.limit === 'number' ? Math.trunc(doc.limit) : 0;
        return { ok: 1, n: limit > 0 ? Math.min(rows.length, limit) : rows.length };
      }
      case 'aggregate': {
        const coll = String(doc.aggregate);
        const engine = await this._getEngine(this._dbOf(doc));
        try {
          const rows = await this._runPipeline(await this._safeFind(engine, coll), doc.pipeline || [], doc, connId);
          // A23-S6-04：尊重 cursor.batchSize 切首屏，剩余行登记到可续游标由 getMore 取。
          const rawCursor = doc.cursor && typeof doc.cursor === 'object' && !Array.isArray(doc.cursor) ? doc.cursor : {};
          const batchSize = Number(rawCursor.batchSize) > 0 ? Math.trunc(Number(rawCursor.batchSize)) : 101;
          const ns = `${this._dbOf(doc)}.${coll}`;
          const firstBatch = rows.slice(0, batchSize);
          let cursorId = 0;
          if (rows.length > firstBatch.length) {
            cursorId = this._nextCursorId++;
            this._cursors.set(cursorId, { rows: rows.slice(firstBatch.length), ns, coll, db: this._dbOf(doc), batchSize, lastActive: Date.now(), connId });
          }
          return { ok: 1, cursor: { id: { $long: cursorId }, ns, firstBatch } };
        } catch (e) {
          if (e && e.code === 40324) return { ok: 0, errmsg: e.message, code: 40324 };
          throw e;
        }
      }
      case 'renameCollection': {
        const dbName = this._dbOf(doc);
        const src = this._parseNs(doc.renameCollection, dbName);
        const tgt = this._parseNs(doc.to, dbName);
        if (src.db !== tgt.db) {
          return { ok: 0, code: 13136, errmsg: 'renameCollection across databases is not supported' };
        }
        const engine = await this._getEngine(src.db);
        try {
          await engine.renameTable(src.coll, tgt.coll);
          // 同步迁移登记在内存 Map 里的索引定义
          const srcKey = src.db + '.' + src.coll, tgtKey = tgt.db + '.' + tgt.coll;
          const idx = this._indexesByColl.get(srcKey);
          if (idx) { this._indexesByColl.set(tgtKey, idx); this._indexesByColl.delete(srcKey); }
          await this._persistIndexes(tgt.db, tgt.coll, this._indexesByColl.get(tgtKey) || []);
          return { ok: 1, ns: `${tgt.db}.${tgt.coll}` };
        } catch (e) {
          // A22-S6-16：目标集合已存在归一为 MongoDB NamespaceExists(48)，
          // 不透传底层 SQL/表引擎的 1050（Table already exists）。
          const exists = e && (e.code === 1050 || /already exists/i.test(e.message || ''));
          if (exists) {
            return { ok: 0, code: 48, errmsg: `Collection already exists: ${tgt.db}.${tgt.coll}`, ns: `${tgt.db}.${tgt.coll}` };
          }
          return { ok: 0, code: (e && e.code) || 9, errmsg: (e && e.message) || 'renameCollection failed' };
        }
      }
      case 'collStats': {
        const coll = String(doc.collStats);
        const engine = await this._getEngine(this._dbOf(doc));
        let rows = [];
        try { rows = await engine.find(coll, {}); } catch (_) { /* 不存在的集合按空统计 */ }
        const dataSize = JSON.stringify(rows).length;
        const idxCount = (this._indexesByColl.get(this._dbOf(doc) + '.' + coll) || []).length;
        return {
          ok: 1, ns: `${this._dbOf(doc)}.${coll}`, count: rows.length, size: dataSize,
          avgObjSize: rows.length ? Math.round(dataSize / rows.length) : 0,
          storageSize: dataSize, nindexes: idxCount,
        };
      }
      case 'dbStats': {
        const dbName = this._dbOf(doc);
        const engine = await this._getEngine(dbName);
        const tables = engine && engine._tables ? Object.keys(engine._tables) : [];
        let objects = 0, dataSize = 0;
        for (const t of tables) {
          try { const r = await engine.find(t, {}); objects += r.length; dataSize += JSON.stringify(r).length; } catch (_) { /* 跳过不可读表 */ }
        }
        return {
          ok: 1, db: dbName, collections: tables.length, objects,
          avgObjSize: objects ? Math.round(dataSize / objects) : 0,
          dataSize, storageSize: dataSize, indexSize: 0,
        };
      }
      case 'explain': {
        const inner = doc.explain && typeof doc.explain === 'object' ? doc.explain : {};
        const coll = String(inner.find || inner.count || inner.countDocuments || inner.aggregate || '');
        // A23-S6-11：按 verbosity（queryPlanner / executionStats / allPlansExecution）展开；
        // 此前固定回单一 COLLSCAN 阶段，完全忽略请求的详细程度。
        const verbosity = typeof doc.verbosity === 'string' ? doc.verbosity : 'queryPlanner';
        let nReturned = 0;
        try {
          nReturned = (await this._safeFind(await this._getEngine(this._dbOf(doc)), coll)).length;
        } catch (_) { /* 集合缺失按 0 统计 */ }
        const namespace = `${this._dbOf(doc)}.${coll}`;
        const scanStage = { stage: 'COLLSCAN', nReturned, totalDocsExamined: nReturned };
        const reply = {
          ok: 1,
          queryPlanner: { namespace, stages: [scanStage] },
          command: inner,
        };
        if (verbosity === 'executionStats' || verbosity === 'allPlansExecution') {
          reply.executionStats = {
            nReturned,
            totalDocsExamined: nReturned,
            totalKeysExamined: 0,
            executionTimeMillis: 0,
            executionStages: { stage: 'COLLSCAN', nReturned, totalDocsExamined: nReturned },
          };
        }
        return reply;
      }
      default:
        // #222：未知命令必须按协议返回 CommandNotFound，而不是伪成功
        return { ok: 0, errmsg: `no such command: ${String(cmd)}`, code: 59 };
    }
  }

  /** 执行聚合管道；$lookup 子管道复用同一实现 */
  async _runPipeline(rows, pipeline, doc, connId, vars) {
    const STAGES = new Set(['$match', '$count', '$limit', '$skip', '$sort', '$project', '$unwind', '$lookup', '$group', '$addFields', '$set']);
    for (const stage of pipeline) {
      const stageName = Object.keys(stage || {})[0];
      if (!STAGES.has(stageName)) {
        const e = new Error(`Unrecognized pipeline stage name: '${stageName}'`);
        e.code = 40324;
        throw e;
      }
      if (stage.$match) rows = rows.filter((r) => this._match(r, stage.$match, vars));
      else if (stage.$count) rows = [{ [stage.$count]: rows.length }];
      else if (stage.$limit !== undefined) {
        // A22-S6-08：$limit 必须为非负整数；字符串/浮点进入 slice 静默兜底，直接报 40324。
        const lim = stage.$limit;
        if (typeof lim !== 'number' || !Number.isInteger(lim) || lim < 0) {
          const e = new Error(`$limit requires a non-negative integer, got ${lim}`);
          e.code = 40324; throw e;
        }
        rows = rows.slice(0, lim);
      }
      else if (stage.$skip !== undefined) {
        const sk = stage.$skip;
        if (typeof sk !== 'number' || !Number.isInteger(sk) || sk < 0) {
          const e = new Error(`$skip requires a non-negative integer, got ${sk}`);
          e.code = 40324; throw e;
        }
        rows = rows.slice(sk);
      }
      else if (stage.$sort) {
        rows = sortRows(rows, stage.$sort);
      }
      else if (stage.$project) {
        const plain = {};
        const exprFields = {};
        for (const [k, v] of Object.entries(stage.$project)) {
          // 字段引用（如 age: '$_id'）必须按表达式求值取源字段，
          // 此前裸字符串落入 plain 被当成同名 inclusion，getPath(doc,'age')
          // 取不到值导致重命名列被静默丢弃。
          if (typeof v === 'string' && v.startsWith('$')) exprFields[k] = v;
          else if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof ObjectId)) exprFields[k] = v;
          else plain[k] = v;
        }
        // 派生字段（表达式/字段引用）属于 inclusion 投影：未列出的原始字段必须裁剪。
        // 把表达式字段并入投影规格（按 1 处理），复用 applyProjection 的裁剪逻辑；
        // 求值结果随后覆盖写出的派生字段。
        const projSpec = { ...plain };
        for (const k of Object.keys(exprFields)) projSpec[k] = 1;
            const matcher = (el, cond) => this._elemMatches(el, cond);
            rows = rows.map((r) => {
              const out = applyProjection(r, projSpec, matcher);
              for (const [k, e] of Object.entries(exprFields)) setPath(out, k, evalMongoExpr(e, r, vars));
              return out;
            });
      }
      else if (stage.$addFields || stage.$set) {
        // #328：$addFields 是 MongoDB 4.2 起的标准 stage，$set 是它的别名。
        // 之前只列在 doc/mongodb.md 的支持表里，实现里没有分支，v6.8.21 把未知 stage
        // 改成显式 40324 之后，按文档写管道的用户会直接失败。
        const spec = stage.$addFields || stage.$set;
        rows = rows.map((r) => {
              const out = Object.assign({}, r);
              for (const [k, e] of Object.entries(spec || {})) setPath(out, k, evalMongoExpr(e, r, vars));
              return out;
        });
      }
      else if (stage.$unwind) {
        const cfg = typeof stage.$unwind === 'string'
          ? { path: stage.$unwind }
          : (stage.$unwind || {});
        const field = String(cfg.path || '').replace(/^\$/, '');
        const preserve = cfg.preserveNullAndEmptyArrays === true;
        // #571：includeArrayIndex 把数组下标写入输出文档；非数组/空数组为 null
        const idxField = typeof cfg.includeArrayIndex === 'string' && cfg.includeArrayIndex
          ? cfg.includeArrayIndex : null;
        const out = [];
        const pushNoIndex = (r, idx) => {
          const nr = cloneDoc(r);
          if (idxField) setPath(nr, idxField, idx === undefined ? null : idx);
          out.push(nr);
        };
        for (const r of rows) {
          const arr = getPath(r, field);
          // #282：非数组标量按单元素数组展开（保留文档），缺失/NULL 才按 preserve 处理
          if (!Array.isArray(arr)) {
            if (arr === undefined || arr === null) { if (preserve) pushNoIndex(r, null); continue; }
            // audit17 U5-08：非数组标量按单元素数组处理，includeArrayIndex 应为 0（不是 null）
            pushNoIndex(r, 0);
            continue;
          }
          if (arr.length === 0) {
            if (preserve) pushNoIndex(r, null);
            continue;
          }
          for (let i = 0; i < arr.length; i++) {
            const nr = cloneDoc(r);
            setPath(nr, field, cloneDoc(arr[i]));
            if (idxField) setPath(nr, idxField, i);
            out.push(nr);
          }
        }
        rows = out;
      }
      else if (stage.$lookup) {
        const cfg = stage.$lookup || {};
        const from = String(cfg.from || '');
        const localField = String(cfg.localField || '');
        const foreignField = String(cfg.foreignField || '');
        const as = String(cfg.as || '');
        const hasPipeline = Array.isArray(cfg.pipeline) && cfg.pipeline.length > 0;
        if (!from || !as || (!hasPipeline && (!localField || !foreignField))) {
          throw new Error('$lookup requires from, as and (localField/foreignField or pipeline)');
        }
        // #568 等价写法：外集合缺失时 $lookup 按空数组处理，不能 _ensureCollection 登记空壳集合。
        const foreignEngine = await this._getEngine(this._dbOf(doc));
        const foreignRows = await this._safeFind(foreignEngine, from);
        // 子管道逐外层文档执行；let 变量按当前外层文档求值后注入作用域
        rows = await Promise.all(rows.map(async (r) => {
          let candidates = foreignRows;
          const lv = getPath(r, localField);
          if (localField && foreignField) {
            const locals = Array.isArray(lv) ? lv : [lv];
            candidates = foreignRows.filter(fr =>
              orAnyElement(getPath(fr, foreignField), el => locals.some(l => valuesEqual(l, el))));
          }
          let matched = candidates;
          if (hasPipeline) {
            const scope = { ...(vars || {}) };
            if (cfg.let && typeof cfg.let === 'object') {
              for (const [k, v] of Object.entries(cfg.let)) {
                scope[k] = evalMongoExpr(v, r, vars);
              }
            }
            matched = await this._runPipeline(candidates, cfg.pipeline, doc, connId, scope);
            if (!Array.isArray(matched)) matched = [];
          }
          const nr = cloneDoc(r);
          setPath(nr, as, matched.map(fr => cloneDoc(fr)));
          return nr;
        }));
      }
      else if (stage.$group) {
        const groups = new Map();
        const groupDef = stage.$group;
        // Pass 1: bucket all rows into groups
        for (const row of rows) {
          let gk;
              if (groupDef._id !== undefined) {
                // #410：对象形态 _id 是表达式对象，逐行求值（含嵌套 $ 引用）
                gk = evalMongoObject(groupDef._id, row, vars);
              } else {
            // no explicit _id: use the row's _id if it's a real user-set value,
            // not a numeric auto-generated one (auto-ids start at 1,2,...N)
            gk = row._id;
          }
              // 规范键：同字节 ObjectId 归并同组；对象按内容归并（#410）
              const gkey = groupKeyOf(gk);
              if (!groups.has(gkey)) groups.set(gkey, { v: gk, rows: [] });
              groups.get(gkey).rows.push(row);
        }
        // Pass 2: compute accumulators per group
        const out = [];
        for (const [, g] of groups) {
          const grow = g.rows;
          const doc = { _id: g.v };
          for (const [k, v] of Object.entries(groupDef)) {
            if (k === '_id' || v == null) continue;
            if (typeof v === 'object') {
              // $sum, $avg, $min, $max, $first, $last, $push, $addToSet
              // #312：$push / $addToSet 此前完全没实现 —— 累加器对象落到
              // 取值链之外，doc[k] 从未被赋值，整个数组列静默缺失。
              const acc = v.$sum ?? v.$avg ?? v.$min ?? v.$max ?? v.$first ?? v.$last
                ?? v.$push ?? v.$addToSet ?? v.$stdDevPop ?? v.$stdDevSamp;
              if (acc !== undefined) {
                // audit15 E-01：累加器形参可为字面量、字段引用（'$x'）或聚合表达式对象
                // （{ $multiply: [...] }、{ name: '$item' }）。对象形态先逐行经
                // evalMongoObject 求值，再进入对应累加器语义；此前对象两条支路都不命中，
                // 整列被静默丢弃。
                const rowVal = (r) => {
                  if (typeof acc === 'number') return acc;
                  if (typeof acc === 'string') return acc.startsWith('$') ? getPath(r, acc.slice(1)) : acc;
                  if (acc && typeof acc === 'object') return evalMongoObject(acc, r, vars);
                  return acc;
                };
                if (typeof acc === 'number') {
                  // literal: $sum:1 (count) / $sum:<k> 按篇累加常量；$avg:3
                  if (v.$sum !== undefined) doc[k] = grow.length * acc;
                  else if (v.$avg !== undefined) doc[k] = (doc[k] || 0) + acc;
                } else if (v.$push !== undefined) {
                  // 数组累加器：按组内文档顺序收集求值结果（MongoDB 语义）
                  doc[k] = grow.map(rowVal);
                } else if (v.$addToSet !== undefined) {
                  // 去重收集：按值深相等去重，保持首次出现顺序
                  // A23-S6-15：缺失/null 字段不进入 $addToSet 集合（与 $avg 空值口径对齐）。
                  const seen = [];
                  for (const r of grow) {
                    const val = rowVal(r);
                    if (val === null || val === undefined) continue;
                    if (!seen.some(x => deepEqualMongo(x, val))) seen.push(val);
                  }
                  doc[k] = seen;
                } else if (v.$stdDevPop !== undefined || v.$stdDevSamp !== undefined) {
                  // A23-S6-09：总体/样本标准差累加器；null/undefined 不计入样本。
                  const vals = grow.map(rowVal)
                    .filter(x => x !== null && x !== undefined)
                    .map(Number)
                    .filter(x => !Number.isNaN(x));
                  const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
                  if (v.$stdDevPop !== undefined) {
                    doc[k] = vals.length
                      ? Math.sqrt(vals.reduce((s, x) => s + (x - mean) * (x - mean), 0) / vals.length)
                      : null;
                  } else {
                    // 样本标准差：样本数 < 2 时 MongoDB 返回 null。
                    doc[k] = vals.length < 2
                      ? null
                      : Math.sqrt(vals.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (vals.length - 1));
                  }
                } else if (v.$sum !== undefined) {
                  doc[k] = grow.reduce((s, r) => s + (Number(rowVal(r)) || 0), 0);
                } else if (v.$avg !== undefined) {
                  // Issue #45：null/undefined 不计入分子的同时也不计入分母；
                  // 全空组返回 null（MongoDB 语义），而不是 0。
                  const vals = grow
                    .map(rowVal)
                    .filter(x => x !== null && x !== undefined)
                    .map(Number)
                    .filter(x => !Number.isNaN(x));
                  doc[k] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
                } else if (v.$min !== undefined) {
                  const vals = grow.map(rowVal).filter(x => x != null);
                  let best = null;
                  for (const x of vals) if (best === null || x < best) best = x;
                  doc[k] = best;
                } else if (v.$max !== undefined) {
                  const vals = grow.map(rowVal).filter(x => x != null);
                  let best = null;
                  for (const x of vals) if (best === null || x > best) best = x;
                  doc[k] = best;
                } else if (v.$first !== undefined) {
                  doc[k] = grow[0] ? rowVal(grow[0]) : null;
                } else if (v.$last !== undefined) {
                  doc[k] = grow[grow.length - 1] ? rowVal(grow[grow.length - 1]) : null;
                }
              }
            } else if (typeof v === 'string' && v.startsWith('$')) {
              // direct field reference as accumulator value
              const field = v.slice(1);
              if (!doc.hasOwnProperty(k)) doc[k] = grow[0] ? getPath(grow[0], field) : null;
            }
          }
          out.push(doc);
        }
        rows = out;
      }
    }    return rows;
  }

  _idOf(row) {
    return row._id != null ? row._id : row.id;
  }

  /** #568：读路径遇到不存在的表返回空结果，而不是抛 Table doesn't exist */
  async _safeFind(engine, coll) {
    try {
      const rows = await engine.find(coll, {});
      // audit15 E-06：读路径按 TTL 索引过滤已过期文档（懒清理，时机见 PR Notes）
      return this._filterTtl(rows, this._ttlDefsFor(coll));
    } catch (e) {
      if (/doesn't exist|does not exist|not found/i.test(String(e && e.message))) return [];
      throw e;
    }
  }

  /**
   * A20-S6-01：从引擎 meta 重建某集合的索引登记表（重启后 Map 为空时兜底）。
   * 索引定义随集合 schema 一起持久化到 meta.tables[coll].mongoIndexes，
   * 避免重启后二级/唯一索引与唯一约束全部丢失。
   */
  async _restoreIndexes(dbName, coll) {
    const key = dbName + '.' + coll;
    if (this._indexesByColl.has(key)) return this._indexesByColl.get(key);
    const engine = await this._getEngine(dbName);
    const meta = engine && engine._meta && engine._meta.tables && engine._meta.tables[coll];
    const stored = meta && Array.isArray(meta.mongoIndexes) ? meta.mongoIndexes : [];
    const list = [{ name: '_id_', columns: ['_id'], unique: true }, ...stored];
    this._indexesByColl.set(key, list);
    return list;
  }

  /** A20-S6-01：把索引定义写回引擎 meta 并刷盘。 */
  async _persistIndexes(dbName, coll, list) {
    const engine = await this._getEngine(dbName);
    if (!engine || !engine._meta || !engine._meta.tables) return;
    const meta = engine._meta.tables[coll];
    if (!meta) return;
    const persist = list.filter(i => i.name !== '_id_');
    if (persist.length) meta.mongoIndexes = persist;
    else delete meta.mongoIndexes;
    if (typeof engine._saveMeta === 'function') {
      try { engine._saveMeta(); } catch (_) { /* 持久化失败不阻断写入 */ }
    }
  }

  /** A22-S6-13：drop 集合时同步摘除内存索引登记与持久化索引元数据，
   *  否则旧唯一索引约束会残留在重建后的同名集合上。 */
  async _dropIndexRegistry(dbName, coll) {
    const key = dbName + '.' + String(coll);
    this._indexesByColl.delete(key);
    const engine = await this._getEngine(dbName);
    if (engine && engine._meta && engine._meta.tables) {
      const meta = engine._meta.tables[String(coll)];
      if (meta) delete meta.mongoIndexes;
    }
  }

  /** audit15 E-06：集合上登记了 expireAfterSeconds 的 TTL 索引定义 */
  _ttlDefsFor(coll) {
    const defs = [];
    for (const [key, list] of this._indexesByColl) {
      const dot = key.lastIndexOf('.');
      if (dot < 0 || key.slice(dot + 1) !== coll) continue;
      for (const ix of list) {
        if (typeof ix.expireAfterSeconds === 'number' && ix.columns && ix.columns[0]) defs.push(ix);
      }
    }
    return defs;
  }

  /** audit15 E-06：日期字段值早于 now - expireAfterSeconds 秒即视为过期 */
  _filterTtl(rows, defs) {
    if (!defs.length || !rows.length) return rows;
    const now = Date.now();
    return rows.filter(r => !defs.some(ix => {
      const v = getPath(r, ix.columns[0]);
      const t = v instanceof Date ? v.getTime()
        : (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : NaN);
      return Number.isFinite(t) && now - t > ix.expireAfterSeconds * 1000;
    }));
  }

  async _matching(engine, coll, filter) {
    const rows = await this._safeFind(engine, coll);
    return rows.filter((r) => this._match(r, filter || {}));
  }

  _rowKey(engine, coll, row) {
    const table = engine._tables && engine._tables[coll];
    const pk = table && (table._primaryKey || table._autoIncrementField);
    // 有主键用主键值；Mongo 自建集合没有主键，传行对象走深度匹配
    return pk ? row[pk] : { ...row };
  }

  async _patchRows(engine, coll, rows, updateDoc) {
    const entries = [];
    const hasModifier = Object.keys(updateDoc || {}).some(k => k.startsWith('$'));
    for (const r of rows) {
      const key = this._rowKey(engine, coll, r);
      if (key === undefined) continue;
      if (!hasModifier) {
        entries.push([key, { ...updateDoc }]);
        continue;
      }
      // 完整深拷贝后应用运算符，避免嵌套对象被原地污染；未知运算符显式报错
      const doc = cloneDoc(r);
      applyModifier(doc, updateDoc, { strict: true });
      // updateByIds 是 Object.assign 合并：被 $unset 删除的顶层字段需显式置 undefined
      for (const k of Object.keys(r)) if (!(k in doc)) doc[k] = undefined;
      this._checkUniqueIndexes(engine, coll, doc, r);
      entries.push([key, doc]);
    }
    if (entries.length > 0) {
      await engine.updateByIds(coll, entries);
      // #223：$unset 必须真正删除键，不能留 undefined（BSON 会编码成 null）
      const table = engine._tables && engine._tables[coll];
      if (table && Array.isArray(table._rows)) {
        for (const row of table._rows) {
          for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
        }
      }
    }
  }

  /** #218：replacement 语义 —— 整体替换文档，只保留 _id */
  async _replaceRows(engine, coll, rows, replacement) {
    const ids = [];
    const docs = [];
    for (const r of rows) {
      const key = this._rowKey(engine, coll, r);
      if (key === undefined) continue;
      const d = cloneDoc(replacement || {});
      if (r._id !== undefined) d._id = r._id;
      this._checkUniqueIndexes(engine, coll, d, r);
      ids.push(key);
      docs.push(d);
    }
    if (ids.length === 0) return;
    await engine.removeByIds(coll, ids);
    for (const d of docs) await engine.insert(coll, d);
  }

  /** #414：$[identifier] 按 arrayFilters 匹配到的数组下标展开为具体路径 */
  _expandArrayFilters(updateDoc, arrayFilters, target, query) {
    const filters = new Map();
    for (const f of (Array.isArray(arrayFilters) ? arrayFilters : [])) {
      for (const [k, v] of Object.entries(f || {})) filters.set(k, v);
    }
    const matchEl = (el, cond, idx) => {
      // 纯非负整数条件按数组下标定位（issue #414 的 {i:0} 形态）；
      // 操作符条件按元素值匹配。
      if (typeof cond === 'number' && Number.isInteger(cond) && cond >= 0) return idx === cond;
      const isOp = cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof ObjectId)
        && Object.keys(cond).some(k => k.startsWith('$'));
      return isOp ? this._fieldMatch(el, cond) : valuesEqual(el, cond);
    };
    // 旧式裸位置符 `prefix.$` 的查询条件是「元素值匹配」，不能套用 arrayFilters
    // 裸整数按下标定位的启发式：否则 {scores: 90} 会被当成下标 90 查找，
    // 永远命中不了元素，更新静默 no-op。
    const matchPositionalValue = (el, cond) => {
      const isOp = cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof ObjectId)
        && !(cond instanceof RegExp) && Object.keys(cond).some(k => k.startsWith('$'));
      return isOp ? this._fieldMatch(el, cond) : valuesEqual(el, cond);
    };
    // audit15 E-02：旧式位置符 `items.$.qty`（裸 $）指代查询条件命中的第一个数组元素。
    // 收集前缀数组在查询中的子条件（如 {'items.sku':'b'} → 前缀 items、子路径 sku）。
    const positionalConds = (prefix) => {
      const conds = [];
      for (const [qk, qcond] of Object.entries(query || {})) {
        if (qk.startsWith('$')) continue;
        if (qk === prefix) conds.push({ sub: '', qcond });
        else if (qk.startsWith(prefix + '.')) conds.push({ sub: qk.slice(prefix.length + 1), qcond });
      }
      return conds;
    };
    const matchPositional = (el, conds, idx) => conds.every(({ sub, qcond }) => {
      if (!sub) return matchPositionalValue(el, qcond);
      return this._match(el, { [sub]: qcond });
    });
    const out = {};
    for (const [mod, spec] of Object.entries(updateDoc || {})) {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { out[mod] = spec; continue; }
      const expanded = {};
      let hasPositional = false;
      for (const [path, val] of Object.entries(spec)) {
        let m = String(path).match(/^(.*)\.\$\[([A-Za-z_$][A-Za-z0-9_$]*|)\](.*)$/);
        if (m) {
          const ident = m[2];
          // `$[]` 是空标识符的全位置操作符，不需要 arrayFilters；
          // `$[identifier]` 仍须在过滤器表里命中才展开。
          if (ident && !filters.has(ident)) { expanded[path] = val; continue; }
          hasPositional = true;
          const arr = getPath(target, m[1]);
          if (!Array.isArray(arr)) continue;
          for (let i = 0; i < arr.length; i++) {
            if (!ident || matchEl(arr[i], filters.get(ident), i)) expanded[m[1] + '.' + i + m[3]] = val;
          }
          continue;
        }
        // audit15 E-02：旧式裸位置符 `prefix.$` 或 `prefix.$.rest`
        m = String(path).match(/^(.*)\.\$(?:\.(.*))?$/);
        if (!m) { expanded[path] = val; continue; }
        const prefix = m[1];
        const rest = m[2];
        const arr = getPath(target, prefix);
        if (!Array.isArray(arr)) { expanded[path] = val; continue; }
        const conds = positionalConds(prefix);
        let idx = -1;
        for (let i = 0; i < arr.length; i++) {
          if (matchPositional(arr[i], conds, i)) { idx = i; break; }
        }
        if (idx < 0) { expanded[path] = val; continue; }
        hasPositional = true;
        const newPath = prefix + '.' + idx + (rest ? '.' + rest : '');
        expanded[newPath] = val;
      }
      out[mod] = hasPositional ? expanded : spec;
    }
    return out;
  }

  _nonDollarQuery(q) {
    const out = {};
    for (const [k, v] of Object.entries(q || {})) if (!k.startsWith('$')) out[k] = v;
    return out;
  }

  /** #221：写入/更新前按二级唯一索引查重 */
  _checkUniqueIndexes(engine, coll, doc, excludeRow) {
    // A21-S6-08：按完整命名空间 db.coll 匹配，避免其他库同名表的唯一索引误作用于本库
    let dbName = null;
    for (const [n, e] of this._engineByDb) { if (e === engine) { dbName = n; break; } }
    const ns = dbName != null ? `${dbName}.${coll}` : null;
    let defs = [];
    for (const [key, list] of this._indexesByColl) {
      const matches = ns ? key === ns : key.endsWith('.' + coll);
      if (matches) defs = defs.concat(list.filter(ix => ix.unique && ix.name !== '_id_'));
    }
    if (defs.length === 0) return;
    const table = engine && engine._tables && engine._tables[coll];
    if (!table || !Array.isArray(table._rows)) return;
    // 目标行来自 engine.find 的浅拷贝，与表内原始行不是同一引用；按行键（主键值，
    // 无主键时深度比较整行）排除自身，避免更新未改唯一键时被误判成 E11000 自撞。
    const excludeKey = excludeRow ? this._rowKey(engine, coll, excludeRow) : undefined;
    for (const ix of defs) {
      if (ix.columns.some(c => getPath(doc, c) === undefined || getPath(doc, c) === null)) continue;
      // A20-S6-05：部分唯一索引豁免不满足过滤表达式的文档。
      if (ix.partialFilterExpression && !this._match(doc, ix.partialFilterExpression)) continue;
      for (const row of table._rows) {
        if (excludeKey !== undefined && deepEqualMongo(this._rowKey(engine, coll, row), excludeKey)) continue;
        if (ix.partialFilterExpression && !this._match(row, ix.partialFilterExpression)) continue;
        if (ix.columns.every(c => deepEqualMongo(getPath(row, c), getPath(doc, c)))) {
          const err = new Error(`E11000 duplicate key error collection: ${coll} index: ${ix.name} dup key: ${JSON.stringify(Object.fromEntries(ix.columns.map(c => [c, getPath(doc, c)])))}`);
          err.code = 11000;
          err.keyPattern = Object.fromEntries(ix.columns.map(c => [c, 1]));
          throw err;
        }
      }
    }
  }

  /** #428：清扫超过空闲超时仍未被 getMore 访问的游标，释放结果集快照。 */
  _sweepIdleCursors() {
    const now = Date.now();
    for (const [id, cur] of this._cursors) {
      if (now - (cur.lastActive || 0) > this._cursorIdleTimeoutMs) this._cursors.delete(id);
    }
  }

  /** 解析游标 id（兼容 number / `$long` / `$numberLong` 标记）。 */
  _parseCursorId(raw) {
    if (raw && typeof raw === 'object') {
      return Number(raw.$long ?? raw.$numberLong ?? raw.low ?? 0);
    }
    return Number(raw || 0);
  }

  async _removeRows(engine, coll, rows) {
    // 收集所有需要删除的行的 id，走 engine.removeByIds
    // 这样会写 WAL、触发 hooks、检查约束
    const ids = [];
    for (const r of rows) {
      const key = this._rowKey(engine, coll, r);
      if (key !== undefined) ids.push(key);
    }
    if (ids.length > 0) await engine.removeByIds(coll, ids);
  }

  /** $elemMatch 单元素求值：对象元素按子文档匹配；标量/数组元素只在操作符条件下可能命中 */
  _elemMatches(el, cond) {
    if (el !== null && typeof el === 'object' && !Array.isArray(el)) return this._match(el, cond);
    // 标量元素：{$elemMatch:{$gt:5}} 这类操作符条件包成 {_val: el} 求值；
    // {$elemMatch:{k:1}} 这类子文档条件对标量元素恒为 false。
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return false;
    const keys = Object.keys(cond);
    return keys.length > 0 && keys.every(c => c[0] === '$')
      && this._match({ _val: el }, { _val: cond });
  }

  /** A23-S6-01：单个 $type 标量操作数（别名/类型码）与字段值类型判别。 */
  _typeMatchesScalar(rv, v) {
    if (v === 'objectId' || v === 'objectid') return rv instanceof ObjectId;
    // #220：按 BSON 类型判别，不能直接用 typeof（数组/null 永远对不上）
    const actual = bsonTypeOf(rv);
    const wanted = String(v).toLowerCase();
    const aliases = {
      bool: 'bool', boolean: 'bool',
      int: 'int', long: 'long', double: 'double', number: 'number',
      null: 'null', array: 'array', object: 'object',
      string: 'string', date: 'date', objectid: 'objectId',
      bindata: 'binData', decimal: 'decimal', minkey: 'minKey', maxkey: 'maxKey',
      undefined: 'undefined',
    };
    // audit9 A9-C#3：$type 同时接受别名与 BSON 数值类型码（1 double/2 string/3 object/
    // 4 array/5 binData/7 objectId/8 bool/9 date/10 null/13 undefined/16 int/18 long/19 decimal/27 minKey/28 maxKey）。
    const typeCodes = { 1: 'double', 2: 'string', 3: 'object', 4: 'array', 5: 'binData', 7: 'objectId', 8: 'bool', 9: 'date', 10: 'null', 13: 'undefined', 16: 'int', 18: 'long', 19: 'decimal', 27: 'minKey', 28: 'maxKey' };
    const wantedType = aliases[wanted] || typeCodes[Number(v)] || wanted;
    // `number` 是 int/long/double/decimal 的泛化别名；数值子类型必须互不区分地匹配
    if (wantedType === 'number') {
      return actual === 'int' || actual === 'long' || actual === 'double' || actual === 'decimal';
    }
    return actual === wantedType;
  }

  // 单个字段值的操作符求值；$not 递归取反。返回 false 表示不匹配。
  _fieldMatch(rv, cond) {
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof ObjectId)) {
      const keys = Object.keys(cond);
      // 零枚举键对象（Date 等）是「值」不是条件：落进下面的操作符循环会
      // 一次都不执行、vacuous 返回 true —— {d: <Date>} 匹配全表（update/delete
      // 同路径）。按值相等处理。
      if (keys.length === 0) return orAnyElement(rv, el => valuesEqual(el, cond));
      // A20-S6-02：BSON 数值标记是「值」不是算子容器，按等值比较。
      if (isBsonNumericMarker(cond)) {
        return orAnyElement(rv, el => valuesEqual(bsonScalarValue(el), bsonScalarValue(cond)));
      }
      // #219：条件是不含任何 $ 运算符的普通子文档时，按整文档深相等匹配
      if (keys.every(k => k[0] !== '$')) {
        return deepEqualMongo(rv, cond);
      }
    }
    for (const [op, v] of Object.entries(cond)) {
      if (op === '$not') { if (this._fieldMatch(rv, v)) return false; continue; }
      if (op === '$options') continue;
      // A20-S6-09：未识别的 `$` 算子必须报错，不能静默放行成 vacuous 全表命中。
      if (op.startsWith('$') && !FIELD_OPS.has(op)) {
        const e = new Error(`unknown query operator: ${op}`);
        e.code = 2;
        throw e;
      }
      // A20-S6-02：等值/范围/$in 比较前归一 Int64/Decimal128 标记对象。
      const nv = bsonScalarValue(v);
      // 等值/$in/$regex 家族带 Mongo 数组语义（任一元素命中即匹配），
      // $ne/$nin 是取反；范围操作符 null/缺失永不命中，数组只按元素比。
      // A21-S6-03：等值 null 同时匹配显式 null 与字段缺失（缺失归一为 null 参与比较）
      const eqCmp = el => {
        const a = el === undefined ? null : bsonScalarValue(el);
        return valuesEqual(a, nv);
      };
      if (op === '$eq' && !orAnyElement(rv, eqCmp)) return false;
      if (op === '$ne') {
        // MongoDB 语义：$ne:null 不匹配缺失该字段的文档（缺失 ≠ 非空）；其余 $ne 取反不变。
        if (v === null && rv === undefined) return false;
        if (orAnyElement(rv, el => valuesEqual(bsonScalarValue(el), nv))) return false;
      }
      if (op === '$gt' && !anyElementRange(rv, el => bsonScalarValue(el) > nv)) return false;
      if (op === '$gte' && !anyElementRange(rv, el => bsonScalarValue(el) >= nv)) return false;
      if (op === '$lt' && !anyElementRange(rv, el => bsonScalarValue(el) < nv)) return false;
      if (op === '$lte' && !anyElementRange(rv, el => bsonScalarValue(el) <= nv)) return false;
      // A21-S6-07：$in/$nin 操作数必须是数组，非法操作数按 BadValue(2) 报错，不静默漏匹配
      if ((op === '$in' || op === '$nin') && !Array.isArray(v)) {
        const e = new Error(`$${op.slice(1)} requires an array`);
        e.code = 2;
        throw e;
      }
      // A21-S6-15：$in 列表元素可为正则，对字段字符串做正则测试
      const inCmp = (t, el) => {
        if (t instanceof RegExp) return typeof el === 'string' && t.test(el);
        return valuesEqual(bsonScalarValue(t), bsonScalarValue(el));
      };
      if (op === '$in' && !orAnyElement(rv, el => v.some(t => inCmp(t, el)))) return false;
      // $nin：任一元素命中列表即排除（与 $in 取反）
      if (op === '$nin' && orAnyElement(rv, el => v.some(t => inCmp(t, el)))) return false;
      if (op === '$exists' && (v ? (rv === undefined) : (rv !== undefined))) return false;
      // 空 target 恒不匹配（[].every() vacuous true 的陷阱，PR #122 修复在合并中丢失）
      if (op === '$all' && !(Array.isArray(v) && v.length > 0 && v.every(t => orAnyElement(rv, el => valuesEqual(bsonScalarValue(el), bsonScalarValue(t)))))) return false;
      if (op === '$regex') {
        // #217：$options 支持 i/m/s/x，全部映射到 JS RegExp 标志
        const opt = String(cond.$options || '');
        const flags = [...new Set(opt.match(/[ims]/g) || [])].join('');
        let pat = String(v);
        if (opt.includes('x')) {
          // A21-S6-13：x（extended）模式先剥离 `#` 到行尾注释，再剥离空白
          pat = pat.split('\n').map(line => {
            const i = line.indexOf('#');
            return i >= 0 ? line.slice(0, i) : line;
          }).join('\n');
          pat = pat.replace(/\s+/g, '');
        }
        const re = new RegExp(pat, flags);
        if (!orAnyElement(rv, el => typeof el === 'string' && re.test(el))) return false;
      }
      if (op === '$type') {
        // A23-S6-01：操作数可为类型数组（多类型白名单），任一类型命中即匹配。
        const candidates = Array.isArray(v) ? v : [v];
        if (!candidates.some(w => this._typeMatchesScalar(rv, w))) return false;
      }
      if (op === '$size') {
        // A23-S6-12：$size 操作数必须为整数；非整数/非数字按 BadValue(2) 报错，
        // 不能宽松比较后静默判不命中。
        const sizeVal = bsonScalarValue(v);
        if (!Number.isInteger(sizeVal)) {
          const e = new Error('$size requires an integer argument');
          e.code = 2;
          throw e;
        }
        if (!(Array.isArray(rv) && rv.length === sizeVal)) return false;
      }
      // #565：$mod [divisor, remainder] 匹配 rv % divisor === remainder
      if (op === '$mod') {
        const div = Array.isArray(v) ? Number(v[0]) : NaN;
        const rem = Array.isArray(v) ? Number(v[1]) : NaN;
        if (!Number.isFinite(div) || div === 0 || !Number.isFinite(rem)) return false;
        if (!orAnyElement(rv, el => Number(el) % div === rem)) return false;
      }
      if (op === '$elemMatch' && !(Array.isArray(rv) && rv.some((el) => this._elemMatches(el, v)))) return false;
    }
    return true;
  }

  _match(row, filter, vars) {
    for (const [k, cond] of Object.entries(filter || {})) {
      if (k === '$or') {
        if (!cond.some((f) => this._match(row, f, vars))) return false;
        continue;
      }
      if (k === '$and') {
        if (!cond.every((f) => this._match(row, f, vars))) return false;
        continue;
      }
      if (k === '$nor') {
        if (cond.some((f) => this._match(row, f, vars))) return false;
        continue;
      }
      if (k === '$not') {
        if (this._match(row, cond, vars)) return false;
        continue;
      }
      if (k === '$expr') {
        // #409：顶层 $expr 走聚合表达式求值，而不是按字段名取列
        if (!evalMongoExpr(cond, row, vars)) return false;
        continue;
      }
      // A20-S6-09：$where（JS 求值）/ $text（全文索引）本服务未实现，
      // 必须显式报错，不能静默 vacuous 命中全表或返回空。
      if (k === '$where' || k === '$text') {
        const e = new Error(`${k} is not supported by this server`);
        e.code = 2;
        throw e;
      }
      const rv = getPath(row, k);
      // ObjectId 是值不是操作符对象：typeof 'object' 但无枚举键，会 vacuous 匹配全表
      if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof ObjectId)) {
        if (!this._fieldMatch(rv, cond)) return false;
      } else if (!orAnyElement(rv, (el) => {
        // A21-S6-03：等值 null 同样匹配字段缺失（缺失归一为 null）
        const a = el === undefined ? null : bsonScalarValue(el);
        return valuesEqual(a, bsonScalarValue(cond));
      })) {
        return false;
      }
    }
    return true;
  }

  get address() {
    return this._server ? this._server.address() : null;
  }

  close(cb) {
    if (this._cursorTimer) { clearInterval(this._cursorTimer); this._cursorTimer = null; }
    for (const s of this._sockets) s.destroy();
    this._sockets.clear();
    this._cursors.clear();
    const done = () => {
      if (this._server) { this._server.close(cb || (() => {})); this._server = null; }
      else if (cb) cb();
    };
    const engines = new Set(this._engineByDb ? this._engineByDb.values() : []);
    if (this._engine) engines.add(this._engine);
    const stops = [];
    for (const e of engines) if (e && typeof e.stop === 'function') stops.push(e.stop());
    if (stops.length > 0) Promise.allSettled(stops).then(done).catch(done);
    else done();
    return this;
  }
}

function createMongoServer(options) {
  return new MongoServer(options || {});
}

module.exports = { MongoServer, createMongoServer, bsonDocument, bsonReadDocument, crc32c };