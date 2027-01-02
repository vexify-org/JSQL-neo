/*
 * JSQL-NEO Redis-compatible server (RESP2, zero dependencies).
 *
 *   const { createRedisServer } = require('jsql-neo');
 *   const srv = createRedisServer({ port: 6379, dataDir: './data' });
 *   srv.listen();
 *
 * Supported commands:
 *   PING, ECHO, SET, GET, SETNX, DEL, UNLINK, EXISTS, KEYS, TYPE, EXPIRE, TTL, PERSIST,
 *   RENAME, RENAMENX, OBJECT, INCR, DECR, INCRBY, DECRBY, APPEND, STRLEN,
 *   HSET, HSETNX, HGET, HGETALL, HDEL, HEXISTS, HLEN, HKEYS, HVALS, HSTRLEN,
 *   LPUSH, RPUSH, LPUSHX, RPUSHX, LPOP, RPOP, LLEN, LRANGE, LINDEX, LREM,
 *   SADD, SREM, SMEMBERS, SISMEMBER, SCARD,
 *   ZADD, ZRANGE, ZREVRANGE, ZSCORE, ZCARD, ZREM, ZINCRBY,
 *   ZRANK, ZREVRANK, ZRANGEBYSCORE, ZCOUNT,
 *   DBSIZE, FLUSHALL, FLUSHDB, SELECT, INFO, AUTH, QUIT,
 *   SCAN, MULTI, EXEC, DISCARD
 *
 * Persistence: keys are held in memory and snapshotted to data.rdb.json
 * (debounced 500ms) plus a final snapshot on shutdown.
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// #401：出站分数必须用 Redis 词法 ±inf，而不是 JS 的 Infinity/-Infinity
// #audit17 pr4：浮点尾数去 IEEE-754 噪声（-3.2 + 1.7 不应回 -1.5000000000000002），
// 规整到最简十进制；内部仍按原始 Number 参与数值排序。
function formatScore(v) {
  if (v === Infinity) return 'inf';
  if (v === -Infinity) return '-inf';
  if (Number.isInteger(v)) return String(v);
  return String(parseFloat(v.toPrecision(12)));
}

// Redis score/increment 必须是完整合法浮点数；parseFloat 会吞掉尾随垃圾（"1abc" → 1）
function parseRedisFloat(raw) {
  const s = String(raw).trim();
  if (/^[+-]?inf(inity)?$/i.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
    throw new Error('ERR value is not a valid float');
  }
  return Number(s);
}

// #175：索引必须是严格十进制整数；parseInt 会把 "x" 变 NaN、把 "1.5" 截断。
function parseRedisInt(raw) {
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new Error('ERR value is not an integer or out of range');
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new Error('ERR value is not an integer or out of range');
  return n;
}

// #420：INCR/DECR 系列是 64 位整数运算，Number 超过 2^53 会丢精度，必须用 BigInt
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const SAFE_INT_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_INT_MAX = BigInt(Number.MAX_SAFE_INTEGER);
function parseRedisBigInt(raw) {
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new Error('ERR value is not an integer or out of range');
  return BigInt(s);
}


// R18-D3：ZSet 分数区间边界，支持 `(` 排他及 ±inf（如 `(90`、`+inf`）。
function parseRedisScoreBound(raw) {
  let s = String(raw).trim();
  let exclusive = false;
  if (s.startsWith('(')) { exclusive = true; s = s.slice(1).trim(); }
  if (s === '') throw new Error('ERR min or max is not a float');
  let value;
  if (/^[+-]?inf(inity)?$/i.test(s)) value = s.startsWith('-') ? -Infinity : Infinity;
  else {
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) throw new Error('ERR min or max is not a float');
    value = Number(s);
  }
  return { value, exclusive };
}

// Redis glob：* / ? / [abc] / [!abc] / [a-c]；其余正则元字符按字面转义
function globToRegex(pattern) {
  const p = String(pattern);
  let src = '^';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    // #241：反斜杠转义下一个字符，按字面量匹配
    if (c === '\\' && i + 1 < p.length) {
      i++;
      src += p[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      continue;
    }
    if (c === '*') { src += '.*'; continue; }
    if (c === '?') { src += '.'; continue; }
    if (c === '[') {
      const close = p.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = p.slice(i + 1, close).replace(/\\/g, '\\\\');
        if (body[0] === '!' || body[0] === '^') body = '^' + body.slice(1);
        src += '[' + body + ']';
        i = close;
        continue;
      }
    }
    src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(src + '$');
}

// #225：bulk 载荷二进制安全。合法 UTF-8 仍按字符串保存（与历史行为/测试一致），
// 非法字节用 \u0001 前缀 + latin1 保真；回包时还原原始字节。
const BIN_PREFIX = '\u0001';
function decodeBulk(buf) {
  const s = buf.toString('utf8');
  if (Buffer.from(s, 'utf8').equals(buf)) {
    // 合法文本恰好以保留前缀开头时再加一层前缀，回包时还原
    return s.startsWith(BIN_PREFIX) ? BIN_PREFIX + BIN_PREFIX + s : s;
  }
  return BIN_PREFIX + buf.toString('latin1');
}
function bulkToBuffer(v) {
  const s = String(v);
  if (s.startsWith(BIN_PREFIX + BIN_PREFIX)) return Buffer.from(s.slice(BIN_PREFIX.length * 2), 'utf8');
  if (s.startsWith(BIN_PREFIX)) return Buffer.from(s.slice(BIN_PREFIX.length), 'latin1');
  return Buffer.from(s, 'utf8');
}

// 与 decodeBulk 对称：Buffer → 保真字符串。合法 UTF-8 走文本，非法字节用 latin1 前缀保真，
// 避免 SETRANGE 等按 utf8 回写时把 0xff/0xfe 替换成 U+FFFD（audit21 S7-14）。
function encodeBuffer(buf) {
  const utf8 = buf.toString('utf8');
  if (Buffer.from(utf8, 'utf8').equals(buf)) {
    return utf8.startsWith(BIN_PREFIX) ? BIN_PREFIX + BIN_PREFIX + utf8 : utf8;
  }
  return BIN_PREFIX + buf.toString('latin1');
}

// 内联（telnet/nc）命令分词：剥离包裹的双/单引号，并处理双引号内的反斜杠转义。
// 此前仅按空白 split，带空格的带引号值被截断，引号字符作为字面量进入参数。
function parseInlineLine(line) {
  const out = [];
  let cur = '';
  // 标记当前字段是否由引号包裹：空引号 "" / '' 产生的是空串实参，
  // 不能被空白分隔分支当成「无实参」丢掉（与 RESP bulk $0 等价）。
  let tokenQuoted = false;
  let inDouble = false, inSingle = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) {
        const next = line[i + 1];
        if (next === '"' || next === '\\') { cur += next; i++; continue; }
        if (next === 'n') { cur += '\n'; i++; continue; }
        if (next === 'r') { cur += '\r'; i++; continue; }
        if (next === 't') { cur += '\t'; i++; continue; }
        cur += ch; continue;
      }
      if (ch === '"') { inDouble = false; continue; }
      cur += ch; continue;
    }
    if (inSingle) {
      if (ch === "'") { inSingle = false; continue; }
      cur += ch; continue;
    }
    // audit17 U6-07：引号外的反斜杠转义（如 a\ b、\"、\\），与 redis-cli 内联解析一致；
    // 此前 \ 被当普通字符，a\ b 被拆成 "a\" 和 "b" 两个参数。
    if (ch === '\\' && i + 1 < line.length) {
      cur += line[i + 1];
      i++;
      continue;
    }
    if (ch === '"') { inDouble = true; tokenQuoted = true; continue; }
    if (ch === "'") { inSingle = true; tokenQuoted = true; continue; }
    if (/\s/.test(ch)) {
      if (cur !== '' || tokenQuoted) { out.push(cur); cur = ''; tokenQuoted = false; }
      continue;
    }
    cur += ch;
  }
  if (cur !== '' || tokenQuoted) out.push(cur);
  return out;
}

const TYPE_SIGNATURES = {
  PING: 0, ECHO: 1, SET: -2, SETNX: 2, GET: 1, DEL: -1, EXISTS: -1, KEYS: 1,
  TYPE: 1, EXPIRE: 2, TTL: 1, PERSIST: 1,
  INCR: 1, DECR: 1, INCRBY: 2, DECRBY: 2, APPEND: 2, STRLEN: 1,
  INCRBYFLOAT: 2, GETSET: 2, GETDEL: 1, GETRANGE: 3, SETRANGE: 3,
  MSET: -2, MSETNX: -2, MGET: -1,
  HSET: -3, HGET: 2, HGETALL: 1, HDEL: -2, HEXISTS: 2, HLEN: 1, HKEYS: 1, HVALS: 1, HINCRBY: 3,
  LPUSH: -2, RPUSH: -2, LPOP: -1, RPOP: -1, LLEN: 1, LRANGE: 3, LINDEX: 2, LREM: 3, LINSERT: 4, RPOPLPUSH: 2,
  SADD: -2, SREM: -2, SMEMBERS: 1, SISMEMBER: 2, SCARD: 1, SUNION: -1, SINTER: -1, SDIFF: -1, SMOVE: 3,
  ZADD: -3, ZRANGE: 3, ZREVRANGE: 3, ZSCORE: 2, ZCARD: 1, ZREM: -2, ZINCRBY: 3,
  ZRANK: -2, ZREVRANK: -2, ZRANGEBYSCORE: -3, ZCOUNT: 3,
  RENAME: 2, RENAMENX: 2, UNLINK: -1, OBJECT: -2,
  LPUSHX: -2, RPUSHX: -2, HSETNX: 3, HSTRLEN: 2,
  DBSIZE: 0, FLUSHALL: 0, FLUSHDB: 0, SELECT: 1, INFO: 0, AUTH: 1, QUIT: 0,
  SCAN: 1, HELLO: 0, CLIENT: -1,
  // audit17 U6-06：客户端/GUI 握手与管理命令兼容（HELLO/CLIENT 由 #804 覆盖）
  CONFIG: -2, COMMAND: 0, ROLE: 0,
  // audit20 S7：PubSub 命令簇
  SUBSCRIBE: -1, PSUBSCRIBE: -1, UNSUBSCRIBE: -1, PUNSUBSCRIBE: -1, PUBLISH: 2, PUBSUB: -1,
  // audit20 S7：Lua 脚本命令簇（脚本注册表 + SHA 校验）
  EVAL: -2, EVALSHA: -2, SCRIPT: -1,
  // audit20 S7：Bitmap 命令簇
  SETBIT: 3, GETBIT: 2, BITCOUNT: -1, BITOP: -3, BITPOS: -2, BITFIELD: -2,
  // audit20 S7：HyperLogLog 命令簇
  PFADD: -2, PFCOUNT: -1, PFMERGE: -2,
  // audit20 S7：Geo 命令簇
  GEOADD: -4, GEODIST: -2, GEOPOS: -2, GEOSEARCH: -3, GEOHASH: -2,
  // audit20 S7：Streams 命令簇
  XADD: -3, XRANGE: -3, XREVRANGE: -3, XLEN: 1, XREAD: -2, XDEL: -2, XTRIM: -2,
  // audit23 S7：Stream 消费者组命令族
  XREADGROUP: -2, XACK: -3, XPENDING: -2, XCLAIM: -3, XAUTOCLAIM: -3,
  XINFO: -2, XGROUP: -3, XSETID: 2,
  // audit20 S7：Set 聚合/随机/批量判定/游标扫描
  SINTERSTORE: -2, SUNIONSTORE: -2, SDIFFSTORE: -2, SINTERCARD: -1, SPOP: -1, SRANDMEMBER: -1,
  SMISMEMBER: -2, SSCAN: -2, ZSCAN: -2,
  // audit20 S7：ZSet 聚合/弹出/随机/字典序/范围删除
  ZUNIONSTORE: -3, ZINTERSTORE: -3, ZDIFFSTORE: -3, ZPOPMIN: -1, ZPOPMAX: -1, ZMSCORE: -2,
  ZRANDMEMBER: -1, ZRANGEBYLEX: -3, ZREVRANGEBYSCORE: -3,
  ZREMRANGEBYRANK: 3, ZREMRANGEBYSCORE: 3, ZREMRANGEBYLEX: 3,
  // audit20 S7：String 命令/选项缺口
  SETEX: 3, PSETEX: 3, GETEX: -1, SUBSTR: 3, LCS: 2,
  // audit20 S7：Hash/List 命令缺口
  HMGET: -2, HINCRBYFLOAT: 3, HSCAN: -2, HRANDFIELD: -1,
  LSET: 3, LPOS: -2, LTRIM: 3, LMOVE: 4, BLPOP: -1, BRPOP: -1,
  // audit20 S7：键级持久化/拷贝/移动/排序/随机键/时间命令
  DUMP: 1, RESTORE: 3, COPY: 2, MOVE: 2, SORT: 1, RANDOMKEY: 0, TIME: 0, LASTSAVE: 0,
    // A22-S7-16：ACL 命令族（WHOAMI/LIST/GETUSER/SETUSER/DELUSER/CAT）
    ACL: -1,
    // audit23 S7：键访问时间与字符串算法入口
    TOUCH: -1, STRALGO: -3,
};

// #177：这些命令的成功回复是 RESP simple string；其余字符串结果一律走 bulk。
const SIMPLE_STRING_CMDS = new Set(['SET', 'MSET', 'SELECT', 'AUTH', 'FLUSHALL', 'FLUSHDB', 'TYPE', 'CLIENT', 'RENAME', 'RENAMENX']);

// audit23 S7-10：CONFIG SET 已知参数白名单与取值域；未知参数/非法取值拒绝
const CONFIG_PARAM_SCHEMA = {
  'maxmemory': 'nonneg-int',
  'maxmemory-samples': 'nonneg-int',
  'timeout': 'nonneg-int',
  'hz': 'pos-int',
  'tcp-keepalive': 'nonneg-int',
  'databases': 'nonneg-int',
  'maxmemory-policy': ['noeviction', 'allkeys-lru', 'volatile-lru', 'allkeys-random', 'volatile-random', 'allkeys-lfu', 'volatile-lfu'],
  'appendonly': ['yes', 'no'],
  'save': 'string',
};

// audit23 S7-13：经纬度 → standard geohash（base32，11 字符）
const GEOHASH_BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
function geohashEncode(lon, lat, precision = 11) {
  let latMin = -90, latMax = 90, lonMin = -180, lonMax = 180;
  let bit = 0, bits = 0, even = true, hash = '';
  while (hash.length < precision) {
    if (even) {
      const mid = (lonMin + lonMax) / 2;
      if (lon > mid) { bit = (bit << 1) | 1; lonMin = mid; } else { bit <<= 1; lonMax = mid; }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat > mid) { bit = (bit << 1) | 1; latMin = mid; } else { bit <<= 1; latMax = mid; }
    }
    even = !even; bits++;
    if (bits === 5) { hash += GEOHASH_BASE32[bit]; bit = 0; bits = 0; }
  }
  return hash;
}

// audit23 S7-14：Stream ID 解析与比较（ms-seq 元组）
function parseStreamId(id) {
  const [m, s] = String(id).split('-');
  return [Number(m), s === undefined || s === '*' ? 0 : Number(s)];
}
function cmpStreamId(a, b) { return a[0] - b[0] || a[1] - b[1]; }

// audit23 S7-15：BITFIELD 位域类型解析与位读写
function parseBitfieldType(t) {
  const m = /^([ui])(\d{1,2})$/.exec(String(t));
  if (!m) throw new Error('ERR Invalid bitfield type');
  const width = Number(m[2]);
  if (width < 1 || width > 64) throw new Error('ERR Invalid bitfield type');
  return { signed: m[1] === 'i', width };
}
function readBits(buf, bitOffset, width) {
  let value = 0;
  for (let k = 0; k < width; k++) {
    const off = bitOffset + k;
    const byteIdx = Math.floor(off / 8);
    const bitPos = 7 - (off % 8);
    const b = byteIdx < buf.length ? (buf[byteIdx] >> bitPos) & 1 : 0;
    value = (value << 1) | b;
  }
  return value;
}
function writeBitsInto(buf, bitOffset, width, value) {
  let out = buf;
  for (let k = 0; k < width; k++) {
    const off = bitOffset + k;
    const byteIdx = Math.floor(off / 8);
    const bitPos = 7 - (off % 8);
    if (byteIdx >= out.length) { const nb = Buffer.alloc(byteIdx + 1); out.copy(nb); out = nb; }
    const b = (value >> (width - 1 - k)) & 1;
    if (b) out[byteIdx] |= (1 << bitPos); else out[byteIdx] &= ~(1 << bitPos);
  }
  return out;
}

class RedisServer {
  constructor(opts = {}) {
    // #680：端口必须是 0–65535 的整数。非数字值会被 net.Server.listen 当成
    // Unix 域套接字路径，在 cwd 建出同名套接字文件且错误被吞掉。
    if (opts.port == null || opts.port === '') {
      this.port = 6379;
    } else {
      const p = Number(opts.port);
      if (!Number.isInteger(p) || p < 0 || p > 65535) {
        throw new Error(`Invalid --port '${opts.port}': must be an integer between 0 and 65535`);
      }
      this.port = p;
    }
    this.host = opts.host || '127.0.0.1';
    this.password = opts.password || null;
    // audit11 A/05：多用户认证映射，与 MySQL/PG 共用同一套 options.auth 配置
    this.auth = opts.auth || null;
    this.dataDir = opts.dataDir || null;
    this.noAuth = opts.noAuth === true;
    // audit17 pr5：仅多协议 serve（gateDefaultAuth）在未配置账号且未显式 noAuth 时默认拒绝；
    // 独立 createRedisServer 保持 FAQ 口径（默认不要求认证）。
    this.gateDefaultAuth = opts.gateDefaultAuth === true;
    this.onQuery = opts.onQuery || null;
    this.onError = opts.onError || null;
    this.databaseCount = opts.databases != null ? Number(opts.databases) : 16;
    if (!Number.isInteger(this.databaseCount) || this.databaseCount < 1 || this.databaseCount > 1024) {
      throw new Error('Redis databases must be an integer between 1 and 1024');
    }
    this.maxBufferSize = opts.maxBufferSize || 64 * 1024 * 1024;
    this.maxBulkLength = opts.maxBulkLength || 64 * 1024 * 1024;
    this.maxMultiBulkLength = opts.maxMultiBulkLength || 1024 * 1024;
    this.maxInlineLength = opts.maxInlineLength || 64 * 1024;
    this._dbs = new Map();
    this._keyVersions = new Map();
    for (let i = 0; i < this.databaseCount; i++) {
      this._dbs.set(i, new Map());
      this._keyVersions.set(i, new Map());
    }
    this.selected = 0;
    this.db = this._versionedDb(0);
    this._selected = new WeakMap();   // socket → db index
    this.snapshotTimer = null;
    this._authedSockets = new WeakMap();
    this._clients = new Set(); // #400 INFO connected_clients
    this._tx = new WeakMap();   // socket → 事务命令队列（MULTI/EXEC）
    this._txDirect = null;      // 无 socket 上下文（直接 execute()）时的事务队列
    this._watches = new WeakMap(); // socket → 监视键快照 Map(key → { db, version })
    this._watchDirect = null;   // 无 socket 上下文时的监视表
    // audit20 S7-03：连接级状态（名字 / 自增 ID）
    this._clientIds = new WeakMap();
    this._clientSeq = 0;
    this._clientNames = new WeakMap();
    // audit20 S7-06：PubSub 订阅表（频道 → socket 集合；模式 → socket 集合）
    this._subs = new Map();
    this._psubs = new Map();
    // audit20 S7-07：Lua 脚本注册表（SHA1 → 源码）
    this._scripts = new Map();
    // audit20 S7-16：最后落盘时间戳（秒）
    this._lastSave = Math.floor(Date.now() / 1000);
    // A22-S7-15 / S7-08：阻塞命令待唤醒注册表（BLPOP/BRPOP/XREAD BLOCK）
    this._pendingWaits = new Set();
    // A22-S7-17：连接订阅模式标志（socket → true）
    this._pubSubMode = new WeakMap();
    // A22-S7-16：连接当前认证用户名
    this._authUsers = new WeakMap();
    this._load();
  }

  snapshotPath() {
    // #187：':memory:' 是统一的纯内存哨兵，不能当成字面目录落盘
    if (!this.dataDir || this.dataDir === ':memory:') return null;
    return path.join(this.dataDir, 'data.rdb.json');
  }

  _restoreEntry(map, k, v) {
    // Restore type info: { _t: 'set', _v: [...] } → Set, { _t: 'date', _v: ... } → Date
    if (v && v._t === 'set' && Array.isArray(v._v)) map.set(k, new Set(v._v));
    else if (v && v._t === 'date') map.set(k, new Date(v._v));
    else map.set(k, v);
  }

  _applySnapshot(raw) {
    if (raw && raw.__jsql_redis__ === 2 && raw.databases && typeof raw.databases === 'object') {
      // v2：多 DB 快照 { __jsql_redis__: 2, databases: { "0": {...}, "1": {...} } }
      for (const [idxStr, entries] of Object.entries(raw.databases)) {
        const idx = Number(idxStr);
        const map = this._dbs.get(idx);
        if (!map || !entries || typeof entries !== 'object') continue;
        for (const [k, v] of Object.entries(entries)) this._restoreEntry(map, k, v);
      }
    } else {
      // v1：旧版只有单个 db，全部落到 0 号库
      for (const [k, v] of Object.entries(raw || {})) this._restoreEntry(this._dbs.get(0), k, v);
    }
  }

  _reportLoadError(message) {
    const err = new Error(message);
    if (this.onError) {
      try { this.onError(err); } catch (_) { /* 回调失败不影响启动 */ }
    }
    console.error('[jsql-neo] ' + message);
  }

  _load() {
    const p = this.snapshotPath();
    if (!p) return;
    const tmp = p + '.tmp';
    let raw = null;
    let source = null;

    if (fs.existsSync(p)) {
      try {
        raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        source = p;
      } catch (e) {
        // #179：快照损坏不能静默当空库；先保留现场，再尝试 .tmp
        const backup = p + '.corrupt-' + Date.now();
        try { fs.renameSync(p, backup); } catch (_) { /* 备份失败也要继续报告 */ }
        this._reportLoadError(`redis snapshot corrupt (${p}): ${e.message}; backed up to ${backup}`);
      }
    }

    if (!raw && fs.existsSync(tmp)) {
      try {
        raw = JSON.parse(fs.readFileSync(tmp, 'utf8'));
        source = tmp;
      } catch (e) {
        const backup = tmp + '.corrupt-' + Date.now();
        let backedUp = true;
        try { fs.renameSync(tmp, backup); } catch (renameErr) { backedUp = false; }
        this._reportLoadError(
          `redis snapshot temp corrupt (${tmp}): ${e.message}; ` +
          (backedUp ? `backed up to ${backup}` : `backup rename ALSO FAILED: ${renameErr.message}`)
        );
      }
    }

    if (!raw) return;
    this._applySnapshot(raw);
    if (source === tmp) {
      try { fs.renameSync(tmp, p); } catch (_) { /* 恢复失败不影响已加载数据 */ }
    }
  }

  _scheduleSnapshot() {
    if (!this.dataDir) return;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this._snapshot(), 500);
  }

  _snapshot() {
    if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null; }
    const p = this.snapshotPath();
    if (!p) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const out = { __jsql_redis__: 2, databases: {} };
    const now = Date.now();
    for (const [idx, map] of this._dbs) {
      const entries = {};
      for (const [k, v] of map) {
        if (v && v.ttl && v.ttl <= now) continue;
        // Preserve type info: Set → { _t: 'set', _v: [...] }, Date → ISO string
        if (v instanceof Set) entries[k] = { _t: 'set', _v: [...v] };
        else if (v instanceof Date) entries[k] = { _t: 'date', _v: v.toISOString() };
        else entries[k] = v;
      }
      if (Object.keys(entries).length > 0) out.databases[String(idx)] = entries;
    }
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    try { fs.renameSync(tmp, p); } catch (e) { fs.unlinkSync(tmp); }
    // audit21 S7-06：落盘成功后回写 LASTSAVE 时间戳，与 Redis 口径一致。
    this._lastSave = Math.floor(Date.now() / 1000);
  }

  stop() {
    if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null; }
    this._snapshot();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  /* ---------- value helpers ---------- */
  _get(key) {
    const v = this.db.get(key);
    if (!v) return null;
    if (v.ttl && v.ttl <= Date.now()) { this.db.delete(key); return null; }
    return v;
  }

  // audit21 S7-03：哈希字段必须挂在无原型对象上，`__proto__`/`constructor` 这类
  // 字符串字段名才不会触发特殊属性赋值而静默丢失。
  _hashClone(src) {
    return Object.assign(Object.create(null), src || {});
  }

  // audit21 S7-02：对外暴露的 TYPE 名对齐 Redis 标准编码。内部 bitmap/hll 是 string，
  // geo 是 zset；存储层保留内部标签以隔离专用命令守卫。
  _exposedType(v) {
    if (!v) return 'none';
    if (v.type === 'bitmap') return 'string';
    if (v.type === 'hll') return 'string';
    if (v.type === 'geo') return 'zset';
    return v.type;
  }

  // audit21 S7-16：GEO 距离单位白名单，非法单位报错而不是静默按 km 处理。
  _geoRadius(unit) {
    const u = String(unit || 'km').toLowerCase();
    const R = { m: 6371000, km: 6371, mi: 3958.8, ft: 20902231 };
    if (!R[u]) throw new Error('ERR Invalid unit');
    return R[u];
  }

  /* ---------- 事务队列（MULTI/EXEC/DISCARD） ---------- */
  // 队列按连接隔离：socket 走 WeakMap；无 socket 的直接 execute() 落到实例级队列。
  _txQueue(socket) {
    if (socket) {
      let q = this._tx.get(socket);
      if (!q) { q = []; this._tx.set(socket, q); }
      return q;
    }
    if (!this._txDirect) this._txDirect = [];
    return this._txDirect;
  }

  _txHas(socket) { return socket ? this._tx.has(socket) : !!this._txDirect; }

  _txClear(socket) {
    if (socket) this._tx.delete(socket);
    else this._txDirect = null;
  }

  /* ---------- audit15 D-04：WATCH 乐观锁（版本号 + 连接级监视快照） ---------- */
  // 每个 db 维护一份按键版本号：set/delete 统一 bump，写路径无需逐处接入。
  _versionedDb(idx) {
    const raw = this._dbs.get(idx);
    const versions = this._keyVersions.get(idx);
    const bump = (k) => versions.set(k, (versions.get(k) || 0) + 1);
    return new Proxy(raw, {
      get(t, prop) {
        if (prop === 'set') return (k, v) => { t.set(k, v); bump(k); };
        if (prop === 'delete') return (k) => { const had = t.delete(k); bump(k); return had; };
        if (prop === 'clear') return () => { for (const k of t.keys()) bump(k); t.clear(); };
        const val = t[prop];
        return typeof val === 'function' ? val.bind(t) : val;
      }
    });
  }

  _keyVersion(dbIdx, key) {
    return (this._keyVersions.get(dbIdx) && this._keyVersions.get(dbIdx).get(key)) || 0;
  }

  // audit20 S7-16：跨库直读/直写（MOVE/COPY），带过期清理与版本 bump
  _dbGet(dbIdx, key) {
    const map = this._dbs.get(dbIdx);
    if (!map) return null;
    const v = map.get(key);
    if (!v) return null;
    if (v.ttl && v.ttl <= Date.now()) { map.delete(key); return null; }
    return v;
  }

  _dbSet(dbIdx, key, v) {
    const map = this._dbs.get(dbIdx);
    if (!map) return;
    map.set(key, v);
    const versions = this._keyVersions.get(dbIdx);
    if (versions) versions.set(key, (versions.get(key) || 0) + 1);
  }

  _dbDelete(dbIdx, key) {
    const map = this._dbs.get(dbIdx);
    if (!map) return false;
    const had = map.delete(key);
    const versions = this._keyVersions.get(dbIdx);
    if (versions) versions.set(key, (versions.get(key) || 0) + 1);
    return had;
  }

  _watchMap(socket) {
    if (socket) {
      let w = this._watches.get(socket);
      if (!w) { w = new Map(); this._watches.set(socket, w); }
      return w;
    }
    if (!this._watchDirect) this._watchDirect = new Map();
    return this._watchDirect;
  }

  _watchClear(socket) {
    if (socket) this._watches.delete(socket);
    else this._watchDirect = null;
  }

  _watchSnapshot(socket) {
    return socket ? this._watches.get(socket) : this._watchDirect;
  }

  /* ---------- audit20 S7-06：PubSub 订阅表 ---------- */
  _subCount(socket) {
    let n = 0;
    for (const set of this._subs.values()) if (set.has(socket)) n++;
    for (const set of this._psubs.values()) if (set.has(socket)) n++;
    return n;
  }

  // audit21 S7-13：连接关闭后必须从订阅表摘除，否则死连接残留在集合里，
  // PUBLISH 仍会向其投递并虚增接收计数。
  _unsubscribeSocket(socket) {
    if (!socket) return;
    for (const map of [this._subs, this._psubs]) {
      for (const [ch, set] of map) {
        set.delete(socket);
        if (set.size === 0) map.delete(ch);
      }
    }
  }

  _handleSubscription(socket, cmd, args) {
    const isPattern = cmd === 'PSUBSCRIBE' || cmd === 'PUNSUBSCRIBE';
    const map = isPattern ? this._psubs : this._subs;
    const replyKind = cmd === 'SUBSCRIBE' ? 'subscribe' : cmd === 'PSUBSCRIBE' ? 'psubscribe'
      : cmd === 'UNSUBSCRIBE' ? 'unsubscribe' : 'punsubscribe';
    const targets = args.length ? args : [...map.keys()];
    for (const ch of targets) {
      const set = map.get(ch);
      if (cmd === 'SUBSCRIBE' || cmd === 'PSUBSCRIBE') {
        if (!set) { const s = new Set(); map.set(ch, s); }
        map.get(ch).add(socket);
        // A22-S7-17：进入订阅模式，连接只允许订阅/退订/PING/QUIT
        this._pubSubMode.set(socket, true);
      } else if (set) {
        set.delete(socket);
        if (set.size === 0) map.delete(ch);
      }
      this._send(socket, [replyKind, ch, this._subCount(socket)]);
    }
    // 退订后若无任何订阅，退出订阅模式
    if (cmd === 'UNSUBSCRIBE' || cmd === 'PUNSUBSCRIBE') {
      if (this._subCount(socket) === 0) this._pubSubMode.delete(socket);
    }
  }

  /* ---------- audit20 S7-15：阻塞弹出（BLPOP/BRPOP） ---------- */
  _blockingPop(socket, cmd, args) {
    const timeout = parseRedisFloat(args[args.length - 1]);
    const keys = args.slice(0, args.length - 1);
    if (timeout < 0) throw new Error('ERR value is out of range, must be positive');
    const tryPop = () => {
      for (const k of keys) {
        const v = this._get(k);
        if (!v) continue;
        if (v.type !== 'list') { this._send(socket, new Error('WRONGTYPE Operation against a key holding the wrong kind of value')); return true; }
        if (v.val.length === 0) continue;
        const elem = cmd === 'BLPOP' ? v.val.shift() : v.val.pop();
        if (v.val.length === 0) this.db.delete(k); else this.db.set(k, v);
        this._scheduleSnapshot();
        this._send(socket, [k, elem]);
        return true;
      }
      return false;
    };
    if (tryPop()) return;
    // A22-S7-15：timeout 0 进入无限阻塞队列（新元素/断开才唤醒）；正数超时按原值计时，不再截断到 5s
    const waiter = { socket, tryPop };
    this._pendingWaits.add(waiter);
    if (timeout > 0) {
      waiter.timer = setTimeout(() => {
        this._pendingWaits.delete(waiter);
        if (!tryPop()) this._send(socket, null);
      }, timeout * 1000);
    }
  }

  /* ---------- A22-S7-08 / S7-18：XREAD 参数解析与扫描 ---------- */
  _xreadPlan(args) {
    let count = 1, blockMs = null;
    let i = 0;
    for (; i < args.length; i++) {
      const opt = String(args[i]).toUpperCase();
      if (opt === 'COUNT') count = parseRedisInt(args[++i]);
      else if (opt === 'BLOCK') blockMs = parseRedisInt(args[++i]);
      else if (opt === 'STREAMS') { i++; break; }
      else throw new Error('ERR syntax error');
    }
    const rest = args.slice(i);
    // A22-S7-18：STREAMS 后键名与 ID 必须一一对应，数量不成对报参数错误
    if (rest.length % 2 !== 0) throw new Error(`ERR wrong number of arguments for 'xread' command`);
    const keys = rest.slice(0, rest.length / 2);
    const ids = rest.slice(rest.length / 2);
    return { count, blockMs, keys, ids };
  }

  _xreadScan(plan) {
    const out = [];
    for (let k = 0; k < plan.keys.length; k++) {
      const v = this._get(plan.keys[k]);
      if (!v || v.type !== 'stream') continue;
      const since = plan.ids[k] === '$' ? [Infinity, Infinity] : plan.ids[k].split('-').map(Number);
      const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
      const fresh = v.val.entries.filter(e => cmp(e.id.split('-').map(Number), since) > 0).slice(0, plan.count);
      if (fresh.length) out.push([plan.keys[k], fresh.map(e => [e.id, e.fields])]);
    }
    return out;
  }

  _xreadBlocking(socket, plan) {
    // 阻塞登记时快照各流顶部条目；`$` 语义为「登记之后到达的新条目」，唤醒时按快照比对。
    const baseline = {};
    for (const k of plan.keys) {
      const v = this._get(k);
      baseline[k] = v && v.type === 'stream' ? v.val.entries[v.val.entries.length - 1] : null;
    }
    const scan = () => {
      const out = [];
      for (let k = 0; k < plan.keys.length; k++) {
        const v = this._get(plan.keys[k]);
        if (!v || v.type !== 'stream') continue;
        const want = plan.ids[k];
        const base = baseline[plan.keys[k]];
        const since = want === '$'
          ? (base ? base.id.split('-').map(Number) : [-Infinity, -Infinity])
          : want.split('-').map(Number);
        const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
        const fresh = v.val.entries.filter(e => cmp(e.id.split('-').map(Number), since) > 0).slice(0, plan.count);
        if (fresh.length) out.push([plan.keys[k], fresh.map(e => [e.id, e.fields])]);
      }
      this._send(socket, out.length ? out : null);
      return true;
    };
    const waiter = { socket, tryPop: scan };
    this._pendingWaits.add(waiter);
    if (plan.blockMs != null && plan.blockMs > 0) {
      waiter.timer = setTimeout(() => {
        this._pendingWaits.delete(waiter);
        scan();
      }, plan.blockMs);
    }
  }

  _wakePendingWaits() {
    for (const w of [...this._pendingWaits]) {
      let hit = false;
      try { hit = w.tryPop(); } catch (_) { hit = true; }
      if (hit) {
        this._pendingWaits.delete(w);
        if (w.timer) clearTimeout(w.timer);
      }
    }
  }

  _dropPendingWaits(socket) {
    for (const w of [...this._pendingWaits]) {
      if (w.socket !== socket) continue;
      this._pendingWaits.delete(w);
      if (w.timer) clearTimeout(w.timer);
    }
  }

  _clientIdFor(socket) {
    let id = this._clientIds.get(socket);
    if (id === undefined) {
      id = ++this._clientSeq;
      this._clientIds.set(socket, id);
    }
    return id;
  }

  _handleClient(socket, args) {
    const sub = String(args[0] || '').toUpperCase();
    if (sub === 'SETNAME') {
      if (args.length !== 2) throw new Error(`ERR wrong number of arguments for 'client|setname' command`);
      const name = String(args[1]);
      if (name === '' || /[\r\n\s]/.test(name)) {
        throw new Error('ERR Client names cannot be empty and cannot contain spaces, newlines or "".');
      }
      this._clientNames.set(socket, name);
      return 'OK';
    }
    if (sub === 'GETNAME') {
      return this._clientNames.get(socket) || null;
    }
    if (sub === 'ID') {
      return this._clientIdFor(socket);
    }
    if (sub === 'SETINFO') return 'OK';
    if (sub === 'LIST' || sub === 'INFO') {
      // audit23 S7-09：汇总当前连接，拼成多行客户端描述（bulk 字符串）
      const describe = (sock) => {
        const id = this._clientIdFor(sock);
        const name = this._clientNames.get(sock) || '';
        const addr = sock.remoteAddress && sock.remotePort ? `${sock.remoteAddress}:${sock.remotePort}` : '?:?';
        return `id=${id} addr=${addr} name=${name} age=0 idle=0 db=${this.selected || 0}`;
      };
      if (sub === 'INFO') return describe(socket);
      return [...this._clients].map(describe).join('\r\n');
    }
    throw new Error(`ERR Unknown subcommand or wrong number of arguments for '${args[0] || ''}'. Try CLIENT HELP.`);
  }

  /**
   * audit11 A/05：校验 AUTH 参数。
   * 多用户 `auth` 映射优先；仅单用户时兼容 `AUTH <password>`；
   * 未配置映射时回退既有单口令模式（向后兼容）。失败抛错。
   */
  _checkAuthArgs(args) {
    if (this.auth) {
      if (args.length === 2) {
        const entry = this.auth[args[0]];
        if (entry === undefined) throw new Error('ERR invalid username or password');
        const want = entry && typeof entry === 'object' ? entry.password : entry;
        if (String(want || '') !== String(args[1] || '')) throw new Error('ERR invalid password');
        return true;
      }
      const users = Object.keys(this.auth);
      if (users.length === 1) {
        const entry = this.auth[users[0]];
        const want = entry && typeof entry === 'object' ? entry.password : entry;
        if (String(want || '') !== String(args[0] || '')) throw new Error('ERR invalid password');
        return true;
      }
      throw new Error('ERR username required');
    }
    if (!this.password) throw new Error('ERR Client sent AUTH, but no password is set');
    const pass = args.length === 2 ? args[1] : args[0];
    if (pass !== this.password) throw new Error('ERR invalid password');
    return true;
  }

  /**
   * audit23 S7-10：校验 CONFIG SET 参数名与取值域；非法项/非法值抛错。
   */
  _validateConfigParam(key, value) {
    const spec = CONFIG_PARAM_SCHEMA[key];
    if (spec === undefined) throw new Error(`ERR unknown CONFIG parameter '${key}'`);
    if (spec === 'nonneg-int') {
      if (!/^\d+$/.test(value)) throw new Error(`ERR Invalid argument for CONFIG SET on '${key}'`);
    } else if (spec === 'pos-int') {
      if (!/^\d+$/.test(value) || Number(value) <= 0) throw new Error(`ERR Invalid argument for CONFIG SET on '${key}'`);
    } else if (Array.isArray(spec)) {
      if (!spec.includes(value.toLowerCase())) throw new Error(`ERR Invalid argument for CONFIG SET on '${key}'`);
    }
  }

  /**
   * audit23 S7-02：COMMAND GETKEYS —— 按被查询命令的键位规则提取键名。
   */
  _commandGetKeys(queryCmd, rest) {
    const q = String(queryCmd).toUpperCase();
    if (TYPE_SIGNATURES[q] === undefined) throw new Error(`ERR unknown command '${queryCmd}'`);
    const keys = [];
    switch (q) {
      case 'MSET': case 'MSETNX': case 'MGET': case 'HMGET':
        for (let i = 0; i < rest.length; i += 2) keys.push(rest[i]);
        break;
      case 'RPOPLPUSH': case 'LMOVE': case 'SMOVE':
        keys.push(rest[0], rest[1]);
        break;
      case 'SINTERSTORE': case 'SUNIONSTORE': case 'SDIFFSTORE':
        keys.push(rest[0], ...rest.slice(1));
        break;
      case 'ZUNIONSTORE': case 'ZINTERSTORE': case 'ZDIFFSTORE': {
        const n = parseRedisInt(rest[1]);
        keys.push(rest[0], ...rest.slice(2, 2 + n));
        break;
      }
      default:
        keys.push(rest[0]);
    }
    return keys.filter(k => k != null);
  }

  /**
   * 最长公共序列/串计算（与 legacy LCS 命令同一套 DP；算法口径见 A21-S7-17）。
   */
  _lcsCompute(sa, sb, withLen) {
    let best = 0, endAt = 0;
    const dp = new Array(sb.length + 1).fill(0);
    for (let i = 1; i <= sa.length; i++) {
      let prev = 0;
      for (let j = 1; j <= sb.length; j++) {
        const tmp = dp[j];
        if (sa[i - 1] === sb[j - 1]) {
          dp[j] = prev + 1;
          if (dp[j] > best) { best = dp[j]; endAt = i; }
        } else dp[j] = 0;
        prev = tmp;
      }
    }
    return withLen ? best : sa.slice(endAt - best, endAt);
  }

  /** audit23 S7-14：读取 stream 键并做类型守卫；不存在返回 null。 */
  _streamValue(key) {
    const v = this._get(key);
    if (v && v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
    return v;
  }

  /** audit23 S7-14：惰性取/建流上的消费组表。 */
  _streamGroups(v) {
    if (!v.val.groups) v.val.groups = {};
    return v.val.groups;
  }

  /**
   * arity 表校验：execute 路径与 MULTI 入队路径共用。
   * 负 sig 表示最少参数个数（-2/-3 等）；unknown command 同样在此抛出。
   */
  _arityCheck(cmd, args, rawCmd) {
    const name = String(cmd).toLowerCase();
    const sig = TYPE_SIGNATURES[cmd];
    // #573：unknown command 原样回显客户端令牌大小写，不用归一后的 cmd
    if (sig === undefined) throw new Error(`ERR unknown command '${rawCmd || cmd}'`);
    // #172：负 arity 表示最少参数个数，-2/-3 等也必须校验
    if (sig >= 0 && args.length < sig) throw new Error(`ERR wrong number of arguments for '${name}' command`);
    if (sig < 0 && args.length < -sig) throw new Error(`ERR wrong number of arguments for '${name}' command`);
  }

  /* ---------- command execution ---------- */
  execute(cmd, args, rawCmd, socket) {
    const name = String(cmd).toLowerCase();   // #572：arity 错误引用规范小写命令名
    this._arityCheck(cmd, args, rawCmd);
    switch (cmd) {
      case 'PING':
        // #402：PING 只接受 0/1 个参数，多传必须报错而不是静默取第一个
        if (args.length > 1) throw new Error(`ERR wrong number of arguments for '${name}' command`);
        return args.length ? args[0] : 'PONG';
      case 'ECHO':
        if (args.length !== 1) throw new Error(`ERR wrong number of arguments for '${name}' command`);
        return args[0];
      case 'AUTH': {
        if (args.length > 2) throw new Error(`ERR wrong number of arguments for '${name}' command`);
        this._checkAuthArgs(args);
        if (socket) {
          if (args.length === 2) this._authUsers.set(socket, String(args[0]));
          else if (this.auth) { const u = Object.keys(this.auth)[0]; if (u) this._authUsers.set(socket, u); }
        }
        return 'OK';
      }
      case 'HELLO': {
        // RESP 握手：`HELLO [proto] [AUTH <user> <pw> | AUTH <pw>]`。
        // 本服务只讲 RESP2；请求 RESP3 时回 NOPROTO，客户端据此降级回 RESP2。
        // audit20 S7-04：无参数 HELLO 默认 proto 2；成功按 RESP2 回服务信息数组。
        const authIdx = args.indexOf('AUTH');
        if (authIdx >= 0) this._checkAuthArgs(args.slice(authIdx + 1));
        let proto = 2;
        if (args[0] != null && String(args[0]).toUpperCase() !== 'AUTH') {
          // audit21 S7-09：协议号必须是 2/3；非法值（如 "two"）不能经 Number() 变 NaN 进回复
          const rawProto = String(args[0]);
          if (!/^[23]$/.test(rawProto)) {
            throw new Error('NOPROTO sorry, this protocol version is not supported');
          }
          proto = Number(rawProto);
          if (proto === 3) {
            throw new Error('NOPROTO sorry, this protocol version is not supported');
          }
        }
        const id = socket ? this._clientIdFor(socket) : 1;
        return [
          'server', 'jsql-neo',
          'version', require('../package.json').version,
          'proto', proto,
          'id', id,
          'mode', 'standalone',
          'role', 'master',
          'tcp-port', this.port,
          'name', 'jsql-neo',
        ];
      }
      case 'CLIENT': {
        // audit20 S7-03：连接名/ID 状态由 `_handleClient` 按 socket 维护；
        // 无 socket 的直接 execute() 路径保持兼容占位。
        if (!socket) return 'OK';
        return this._handleClient(socket, args);
      }
      case 'SELECT': {
        // audit23 S7-05：SELECT 仅接受 1 个参数；非法/越界库号统一回 out of range
        if (args.length !== 1) throw new Error(`ERR wrong number of arguments for 'select' command`);
        if (!/^\d+$/.test(args[0])) throw new Error('ERR DB index is out of range');
        const idx = parseInt(args[0], 10);
        if (idx >= this.databaseCount) throw new Error('ERR DB index is out of range');
        this.selected = idx;
        this.db = this._versionedDb(idx);
        return 'OK';
      }
      case 'SET': {
        const key = args[0];
        const val = args[1];
        // Parse optional arguments: EX seconds | PX milliseconds | EXAT epoch-sec | PXAT epoch-ms
        // | NX | XX | KEEPTTL | GET
        let ttl = null;
        let nx = false, xx = false, keepTtl = false, get = false;
        let hasTtlOpt = false;
        const seen = new Set();
        const ttlOpts = ['EX', 'PX', 'EXAT', 'PXAT', 'KEEPTTL'];
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if ((ttlOpts.includes(opt) || opt === 'NX' || opt === 'XX' || opt === 'GET') && seen.has(opt)) {
            throw new Error('ERR syntax error');
          }
          // #286：EX 与 PX 互斥；#494：KEEPTTL 与 EX/PX 互斥；audit20 S7-14：EXAT/PXAT 同属过期选项互斥组
          if (ttlOpts.includes(opt) && ttlOpts.some(o => seen.has(o))) {
            throw new Error('ERR syntax error');
          }
          seen.add(opt);
          if (opt === 'EX') {
            // audit20 S7-05：与 EXPIRE 同口径，严格十进制非负整数，拒绝前导 '+'
            const secs = parseRedisInt(args[++i]);
            if (secs <= 0) throw new Error("ERR invalid expire time in 'set' command");
            ttl = Date.now() + secs * 1000; hasTtlOpt = true;
          } else if (opt === 'PX') {
            const ms = parseRedisInt(args[++i]);
            if (ms <= 0) throw new Error("ERR invalid expire time in 'set' command");
            ttl = Date.now() + ms; hasTtlOpt = true;
          } else if (opt === 'EXAT') {
            const secs = parseRedisInt(args[++i]);
            ttl = secs * 1000; hasTtlOpt = true;
          } else if (opt === 'PXAT') {
            const ms = parseRedisInt(args[++i]);
            ttl = ms; hasTtlOpt = true;
          } else if (opt === 'NX') {
            nx = true;
          } else if (opt === 'XX') {
            xx = true;
          } else if (opt === 'KEEPTTL') {
            keepTtl = true;
          } else if (opt === 'GET') {
            get = true;
          } else {
            throw new Error('ERR syntax error');
          }
        }
        if (nx && xx) throw new Error('ERR syntax error');
        // A22-S7-04：GET 与 NX/XX/KEEPTTL/EX/PX/EXAT/PXAT 互斥，共存必须报语法错误
        if (get && (nx || xx || keepTtl || hasTtlOpt)) throw new Error('ERR syntax error');
        const prev = this._get(key);
        if (nx && prev) return null;
        if (xx && !prev) return null;
        // 对既有 hash/list/set/zset 键写标量必须直接报 WRONGTYPE，
        // 不得静默把集合结构原地覆盖成 string（与 GET/APPEND/STRLEN/INCR 守卫口径一致）。
        if (prev && prev.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        this.db.set(key, { type: 'string', val, ttl: keepTtl ? (prev ? prev.ttl : null) : ttl });
        this._scheduleSnapshot();
        // audit20 S7-14：SET ... GET 返回写入前的旧值（缺失键回 nil）
        if (get) return prev ? prev.val : null;
        return 'OK';
      }
      case 'SETNX': {
        const prev = this._get(args[0]);
        if (prev) return 0;
        this.db.set(args[0], { type: 'string', val: args[1], ttl: null });
        this._scheduleSnapshot();
        return 1;
      }
      case 'GET': {
        const v = this._get(args[0]);
        if (!v) return null;
        if (v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v.val;
      }
      case 'GETSET': {
        const v = this._get(args[0]);
        if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const old = v ? v.val : null;
        this.db.set(args[0], { type: 'string', val: args[1], ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return old;
      }
      case 'GETDEL': {
        const v = this._get(args[0]);
        if (!v) return null;
        if (v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        this.db.delete(args[0]);
        this._scheduleSnapshot();
        return v.val;
      }
      case 'APPEND': {
        const argCount = args.length;
        if (argCount > 2) throw new Error(`ERR wrong number of arguments for 'append' command`);
        const v = this._get(args[0]);
        // N2-fix: 对非 string 类型的 key（list/hash/set/zset）必须报 WRONGTYPE，
        // 此前静默把整值覆盖成 string，丢数据且与真 Redis 行为不符。
        if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const prev = v ? v.val : '';
        this.db.set(args[0], { type: 'string', val: prev + args[1], ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        // 二进制安全：剥离 BIN_PREFIX 并按 latin1 还原原始字节后计长，不能按 UTF-8 重编码
        return bulkToBuffer(this.db.get(args[0]).val).length;
      }
      case 'STRLEN': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return bulkToBuffer(v.val).length;
      }
      case 'GETRANGE': {
        const v = this._get(args[0]);
        if (!v) return '';
        if (v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let start = parseRedisInt(args[1]), end = parseRedisInt(args[2]);
        const buf = bulkToBuffer(v.val);
        const len = buf.length;
        if (start < 0) start = Math.max(0, len + start);
        if (end < 0) end = len + end;
        if (start > end) return '';
        return buf.slice(start, Math.min(end + 1, len)).toString('utf8');
      }
      case 'SETRANGE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const offset = parseRedisInt(args[1]);
        if (offset < 0) throw new Error('ERR offset is out of range');
        const payload = bulkToBuffer(args[2]);
        const prev = v ? bulkToBuffer(v.val) : Buffer.alloc(0);
        const out = Buffer.alloc(Math.max(prev.length, offset + payload.length));
        prev.copy(out);
        payload.copy(out, offset);
        // audit21 S7-14：按 Buffer 保真编码，非法 UTF-8 字节不再被替换成 U+FFFD。
        this.db.set(args[0], { type: 'string', val: encodeBuffer(out), ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return out.length;
      }
      case 'INCR': case 'DECR': case 'INCRBY': case 'DECRBY': {
        // #420：全程 BigInt，避免 2^53 以上精度丢失；越界按 Redis 报 overflow
        const by = cmd === 'INCRBY' || cmd === 'DECRBY' ? parseRedisBigInt(args[1]) : 1n;
        const dir = cmd === 'DECR' || cmd === 'DECRBY' ? -1n : 1n;
        const v = this._get(args[0]);
        let n;
        // #458：非字符串键（hash/list/set/zset）必须回 WRONGTYPE；
        // `ERR value is not an integer` 仅用于键存在但值不是整数字符串。
        if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) { n = 0n; }
        else if (/^-?\d+$/.test(v.val)) { n = BigInt(v.val); }
        else throw new Error('ERR value is not an integer or out of range');
        n += dir * by;
        if (n > INT64_MAX || n < INT64_MIN) throw new Error('ERR increment or decrement would overflow');
        this.db.set(args[0], { type: 'string', val: String(n), ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        // 安全整数内保持既有 number 回复；更大的 INT64 值交给 _send 按 BigInt 原样输出
        return n >= SAFE_INT_MIN && n <= SAFE_INT_MAX ? Number(n) : n;
      }
      case 'INCRBYFLOAT': {
        const inc = parseRedisFloat(args[1]);
        const v = this._get(args[0]);
        if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let n = 0;
        if (v) {
          // audit21 S7-11：空串不是合法浮点（Number('')=0），必须报错。
          if (String(v.val) === '') throw new Error('ERR value is not a valid float');
          n = Number(v.val);
          if (!Number.isFinite(n)) throw new Error('ERR value is not a valid float');
        }
        n += inc;
        this.db.set(args[0], { type: 'string', val: formatScore(n), ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return formatScore(n);
      }
      case 'DEL': {
        // #176：过期但尚未清理的键不应计入删除数
        let n = 0;
        for (const k of args) {
          if (!this._get(k)) continue;
          this.db.delete(k);
          n++;
        }
        this._scheduleSnapshot();
        return n;
      }
      case 'EXISTS': {
        // Redis：重复 key 只计一次
        let n = 0;
        for (const k of new Set(args)) if (this._get(k)) n++;
        return n;
      }
      case 'KEYS': {
        const pat = args[0];
        // #228：完整 glob（含 [abc]/[!abc]/[a-c]），与 Cache.keys 语义一致
        const re = globToRegex(pat);
        const keys = [];
        for (const k of this.db.keys()) {
          if (re.test(k) && this._get(k)) keys.push(k);
        }
        return keys;
      }
      case 'SCAN': {
        // 回复形状恒为 [nextCursor, [keys...]]；COUNT 是每批数量提示，按游标偏移分批，
        // 未遍历完返回非 0 游标，遍历完回到 0（对齐 Redis 7 SCAN 语义）。
        let match = '*';
        let count = 10;
        let typeFilter = null;
        for (let i = 1; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'MATCH') { match = String(args[++i]); }
          else if (opt === 'COUNT') { count = Math.max(1, parseRedisInt(args[++i])); }
          // Redis 6+ 的 SCAN ... TYPE <type>：只返回该类型的键。
          // 此前直接把类型参数吞掉，调用方以为过滤生效、实际拿到全部类型。
          else if (opt === 'TYPE') { typeFilter = String(args[++i]).toLowerCase(); }
          else throw new Error('ERR syntax error');
        }
        const re = globToRegex(match);
        const matched = [];
        for (const k of this.db.keys()) {
          const v = this._get(k);
          if (!v || !re.test(k)) continue;
          if (typeFilter && String(v.type).toLowerCase() !== typeFilter) continue;
          matched.push(k);
        }
        let start = 0;
        if (args[0] !== undefined) {
          start = parseRedisInt(args[0]);
          if (start < 0) start = 0;
        }
        const batch = matched.slice(start, start + count);
        const next = start + count < matched.length ? start + count : 0;
        return [String(next), batch];
      }
      case 'TYPE': {
        const v = this._get(args[0]);
        return this._exposedType(v);
      }
      case 'EXPIRE': {
        // audit17 U6-03：先解析/校验秒数再看键是否存在 —— 缺失键与存在键口径一致，
        // 非法秒数即使键不存在也回 ERR value is not an integer or out of range。
        const secs = parseRedisInt(args[1]);
        // #495：与 SET EX 对称，过期时间必须为正整数秒
        if (!(secs > 0)) throw new Error("ERR invalid expire time in 'expire' command");
        const v = this._get(args[0]);
        if (!v) return 0;
        // #313：Redis 7 的 EXPIRE key seconds [NX|XX|GT|LT] 条件选项。
        // 此前 args[2] 起的条件完全不解析：无条件覆盖已有 TTL 并恒返回 1，
        // 拿 XX 做「只刷新已有临时键」的守卫时会给永久键静默加上过期时间。
        //   NX：仅当键当前**没有**过期时间时设置
        //   XX：仅当键当前**已有**过期时间时设置
        //   GT：仅当新 TTL 大于现有 TTL 时设置
        //   LT：仅当新 TTL 小于现有 TTL 时设置
        // 条件不满足 → 返回 0 且不改动 TTL。
        let cond = null;
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'NX' || opt === 'XX' || opt === 'GT' || opt === 'LT') {
            if (cond) throw new Error('ERR syntax error');
            cond = opt;
          } else {
            // 未识别的选项必须报错，不能静默跳过
            throw new Error('ERR syntax error');
          }
        }
        const now = Date.now();
        const currentTtl = v.ttl ? v.ttl - now : null;   // null = 无过期时间
        const newTtl = secs * 1000;
        if (cond === 'NX' && currentTtl !== null) return 0;
        if (cond === 'XX' && currentTtl === null) return 0;
        if (cond === 'GT' && currentTtl !== null && newTtl <= currentTtl) return 0;
        if (cond === 'LT' && currentTtl !== null && newTtl >= currentTtl) return 0;
        v.ttl = now + newTtl;
        this._scheduleSnapshot();
        return 1;
      }
      case 'TTL': {
        const v = this._get(args[0]);
        if (!v) return -2;
        if (!v.ttl) return -1;
        return Math.max(0, Math.round((v.ttl - Date.now()) / 1000));
      }
      case 'PERSIST': {
        const v = this._get(args[0]);
        if (!v || !v.ttl) return 0;
        v.ttl = null;
        this._scheduleSnapshot();
        return 1;
      }
      case 'HSET': {
        if (args.length % 2 !== 1) throw new Error(`ERR wrong number of arguments for 'hset' command`);
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const h = this._hashClone(v ? v.val : null);
        let n = 0;
        for (let i = 1; i < args.length; i += 2) {
          // #226：in 会遍历原型链，必须只判断自有字段
          if (!Object.prototype.hasOwnProperty.call(h, args[i])) n++;
          h[args[i]] = args[i + 1];
        }
        this.db.set(args[0], { type: 'hash', val: h, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return n;
      }
      case 'HGET': {
        const v = this._get(args[0]);
        if (!v) return null;
        if (v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        // A22-S7-13：仅自有属性算字段，避免沿原型链取到 toString/constructor 等继承名
        return Object.prototype.hasOwnProperty.call(v.val, args[1]) ? v.val[args[1]] : null;
      }
      case 'HGETALL': {
        const v = this._get(args[0]);
        if (!v) return [];
        if (v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return Object.entries(v.val).flat();
      }
      case 'HDEL': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let n = 0;
        for (const f of args.slice(1)) if (v.val[f] !== undefined) { delete v.val[f]; n++; }
        // #173：最后一个 field 删除后整个键也要删除
        // audit20 S7-01：非空变更必须回写版本代理，WATCH 版本号才会递增（原地 delete 不 bump）
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        else if (n > 0) this.db.set(args[0], v);
        this._scheduleSnapshot();
        return n;
      }
      case 'HEXISTS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        // A22-S7-13：自有属性判定，原型链上的继承名必须回 0
        return (v && Object.prototype.hasOwnProperty.call(v.val, args[1])) ? 1 : 0;
      }
      case 'HLEN': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v ? Object.keys(v.val).length : 0;
      }
      case 'HKEYS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v ? Object.keys(v.val) : [];
      }
      case 'HVALS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v ? Object.values(v.val) : [];
      }
      case 'HINCRBY': {
        const key = args[0], field = args[1];
        const by = parseRedisBigInt(args[2]);
        const v = this._get(key);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const h = this._hashClone(v ? v.val : null);
        const prev = Object.prototype.hasOwnProperty.call(h, field) ? h[field] : null;
        let n;
        if (prev === null || prev === undefined) n = 0n;
        else if (/^-?\d+$/.test(String(prev))) n = BigInt(prev);
        else throw new Error('ERR hash value is not an integer');
        n += by;
        if (n > INT64_MAX || n < INT64_MIN) throw new Error('ERR increment or decrement would overflow');
        h[field] = String(n);
        this.db.set(key, { type: 'hash', val: h, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return n >= SAFE_INT_MIN && n <= SAFE_INT_MAX ? Number(n) : n;
      }
      case 'LPUSH': case 'RPUSH': {
        const v = this._get(args[0]);
        if (v && v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const list = v ? [...v.val] : [];
        if (cmd === 'LPUSH') {
          for (const val of args.slice(1)) list.unshift(val);
        } else {
          for (const __e of args.slice(1)) list.push(__e);
        }
        this.db.set(args[0], { type: 'list', val: list, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        this._wakePendingWaits();
        return list.length;
      }
      case 'LPOP': case 'RPOP': {
        // N3-fix: 支持可选 count 参数（Redis 6.2+）。旧实现忽略 count，LPOP key 2 只弹 1 个。
        // 无 count：弹 1 个，key 不存在时返回 nil（bulk null）。
        // 有 count：返回数组（最多 count 个元素），key 不存在时返回空数组；count<0 报错。
        const hasCount = args.length >= 2;
        let count = 1;
        if (hasCount) {
          // #314：count 必须是严格十进制非负整数。此前用裸 parseInt，
          // '1.5' 被截成 1、'2abc' 被截成 2，尾随垃圾静默接受。
          // 复用库内已有的 parseRedisInt（与 #175/#227 同口径）。
          count = parseRedisInt(args[1]);
          if (count < 0) throw new Error('ERR value is out of range, must be positive');
        }
        const v = this._get(args[0]);
        if (!v) return hasCount ? [] : null;
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const popped = [];
        for (let i = 0; i < count && v.val.length > 0; i++) {
          popped.push(cmd === 'LPOP' ? v.val.shift() : v.val.pop());
        }
        // audit20 S7-01：非空弹出后回写版本代理，WATCH 版本号递增
        if (v.val.length === 0) this.db.delete(args[0]);
        else if (popped.length > 0) this.db.set(args[0], v);
        this._scheduleSnapshot();
        if (hasCount) return popped;
        return popped.length ? popped[0] : null;
      }
      case 'LLEN': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v.val.length;
      }
      case 'LRANGE': {
        const v = this._get(args[0]);
        if (!v) return [];
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let start = parseRedisInt(args[1]), stop = parseRedisInt(args[2]);
        const len = v.val.length;
        if (start < 0) start = Math.max(0, len + start);
        if (stop < 0) stop = len + stop;
        if (start > stop || start >= len) return [];
        return v.val.slice(start, Math.min(stop + 1, len));
      }
      case 'LINDEX': {
        const v = this._get(args[0]);
        if (!v) return null;
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let i = parseRedisInt(args[1]);
        if (i < 0) i = v.val.length + i;
        return v.val[i] === undefined ? null : v.val[i];
      }
      case 'LREM': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const count = parseRedisInt(args[1]);
        const target = args[2];
        const out = [];
        let removed = 0;
        if (count > 0) {
          // 从头删除
          const maxRemove = count;
          for (const el of v.val) {
            if (el === target && removed < maxRemove) { removed++; continue; }
            out.push(el);
          }
        } else if (count < 0) {
          // 从尾删除
          const maxRemove = Math.abs(count);
          for (let i = v.val.length - 1; i >= 0; i--) {
            if (v.val[i] === target && removed < maxRemove) { removed++; continue; }
            out.unshift(v.val[i]);
          }
        } else {
          // count === 0: 删除所有
          for (const el of v.val) {
            if (el === target) { removed++; continue; }
            out.push(el);
          }
        }
        v.val = out;
        // #173：列表删空后键也要删除
        // audit20 S7-01：非空删除回写版本代理，WATCH 版本号递增
        if (out.length === 0) this.db.delete(args[0]);
        else if (removed > 0) this.db.set(args[0], v);
        this._scheduleSnapshot();
        return removed;
      }
      case 'LINSERT': {
        const key = args[0];
        const where = String(args[1]).toUpperCase();
        if (where !== 'BEFORE' && where !== 'AFTER') throw new Error('ERR syntax error');
        const pivot = args[2], element = args[3];
        const v = this._get(key);
        if (!v) return 0;
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const idx = v.val.indexOf(pivot);
        if (idx === -1) return 0;
        const at = where === 'BEFORE' ? idx : idx + 1;
        v.val.splice(at, 0, element);
        this.db.set(key, { type: 'list', val: v.val, ttl: v.ttl });
        this._scheduleSnapshot();
        return v.val.length;
      }
      case 'RPOPLPUSH': {
        const src = args[0], dst = args[1];
        const sv = this._get(src);
        if (!sv) return null;
        if (sv.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const elem = sv.val.pop();
        if (elem === undefined) {
          this.db.delete(src);
          return null;
        }
        if (sv.val.length === 0) this.db.delete(src);
        else this.db.set(src, { type: 'list', val: sv.val, ttl: sv.ttl });
        const dv = this._get(dst);
        if (dv && dv.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const dest = dv ? [...dv.val] : [];
        dest.unshift(elem);
        this.db.set(dst, { type: 'list', val: dest, ttl: dv ? dv.ttl : null });
        this._scheduleSnapshot();
        return elem;
      }
      case 'SADD': case 'SREM': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const set = v ? new Set(v.val) : new Set();
        let n = 0;
        for (const m of args.slice(1)) {
          if (cmd === 'SADD') { if (!set.has(m)) { set.add(m); n++; } }
          else { if (set.delete(m)) n++; }
        }
        if (set.size === 0) this.db.delete(args[0]);
        else this.db.set(args[0], { type: 'set', val: [...set], ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return n;
      }
      case 'SMEMBERS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v ? [...v.val] : [];
      }
      case 'SISMEMBER': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return (v && v.val.includes(args[1])) ? 1 : 0;
      }
      case 'SCARD': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v ? v.val.length : 0;
      }
      case 'SUNION': {
        const members = new Set();
        for (const k of args) {
          const v = this._get(k);
          if (!v) continue;
          if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          for (const m of v.val) members.add(m);
        }
        return [...members];
      }
      case 'SINTER': {
        let acc = null;
        for (const k of args) {
          const v = this._get(k);
          if (!v) return [];
          if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          const cur = new Set(v.val);
          acc = acc === null ? cur : new Set([...acc].filter(x => cur.has(x)));
        }
        return acc ? [...acc] : [];
      }
      case 'SDIFF': {
        const first = this._get(args[0]);
        if (!first) return [];
        if (first.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const acc = new Set(first.val);
        for (const k of args.slice(1)) {
          const v = this._get(k);
          if (!v) continue;
          if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          for (const m of v.val) acc.delete(m);
        }
        return [...acc];
      }
      case 'SMOVE': {
        const src = args[0], dst = args[1], member = args[2];
        const sv = this._get(src);
        if (!sv) return 0;
        if (sv.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!sv.val.includes(member)) return 0;
        const dv = this._get(dst);
        if (dv && dv.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const dest = dv ? new Set(dv.val) : new Set();
        dest.add(member);
        sv.val = sv.val.filter(m => m !== member);
        if (sv.val.length === 0) this.db.delete(src);
        else this.db.set(src, { type: 'set', val: sv.val, ttl: sv.ttl });
        this.db.set(dst, { type: 'set', val: [...dest], ttl: dv ? dv.ttl : null });
        this._scheduleSnapshot();
        return 1;
      }
      case 'ZADD': {
        const key = args[0];
        const v = this._get(key);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let rest = args.slice(1);
        // #496：选项位于 key 之后、score member 对之前，与 SET 的选项解析对称
        let nx = false, xx = false, ch = false, incr = false;
        const seen = new Set();
        while (rest.length) {
          const opt = String(rest[0]).toUpperCase();
          if (opt !== 'NX' && opt !== 'XX' && opt !== 'CH' && opt !== 'INCR') break;
          if (seen.has(opt)) throw new Error('ERR syntax error');
          seen.add(opt);
          if (opt === 'NX') nx = true;
          else if (opt === 'XX') xx = true;
          else if (opt === 'CH') ch = true;
          else incr = true;
          rest = rest.slice(1);
        }
        if (nx && xx) throw new Error('ERR syntax error');
        if (incr && rest.length !== 2) throw new Error('ERR syntax error');  // INCR 只接受一个 score member
        if (rest.length === 0 || rest.length % 2 !== 0) throw new Error('ERR syntax error');
        // #174：先完整校验所有 (score, member)，任一非法则整条命令不产生变更
        const pending = [];
        for (let i = 0; i < rest.length; i += 2) pending.push([parseRedisFloat(rest[i]), rest[i + 1]]);
        if (xx && !v) return 0;   // XX 仅更新已存在的 zset，不新建键
        const zset = v ? Object.assign(Object.create(null), v.val) : Object.create(null);
        let added = 0, changed = 0, newScore = null;
        for (const [score, member] of pending) {
          const exists = Object.prototype.hasOwnProperty.call(zset, member);
          if (!exists) {
            if (xx) continue;
            zset[member] = score;
            added++; changed++; newScore = score;
          } else {
            if (nx) continue;
            const updated = incr ? zset[member] + score : score;
            if (updated !== zset[member]) changed++;
            zset[member] = updated; newScore = updated;
          }
        }
        if (v || added > 0 || changed > 0) {
          this.db.set(key, { type: 'zset', val: zset, ttl: v ? v.ttl : null });
          this._scheduleSnapshot();
        }
        if (incr) return newScore === null ? null : formatScore(newScore);
        return ch ? changed : added;   // CH：新增或分数被改动的成员数；默认只计新增
      }
      case 'ZRANGE': {
        const v = this._get(args[0]);
        if (!v) return [];
        if (v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const start = parseRedisInt(args[1]);
        const stop = parseRedisInt(args[2]);
        const withScores = args[3] && args[3].toUpperCase() === 'WITHSCORES';
        const entries = Object.entries(v.val).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
        const from = start < 0 ? Math.max(0, entries.length + start) : start;
        const to = stop < 0 ? entries.length + stop : stop;
        const out = [];
        for (let i = from; i <= to && i < entries.length; i++) {
          out.push(entries[i][0]);
          if (withScores) out.push(formatScore(entries[i][1]));
        }
        return out;
      }
      case 'ZREVRANGE': {
        const v = this._get(args[0]);
        if (!v) return [];
        if (v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const start = parseRedisInt(args[1]);
        const stop = parseRedisInt(args[2]);
        const withScores = args[3] && args[3].toUpperCase() === 'WITHSCORES';
        const entries = Object.entries(v.val).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
        const from = start < 0 ? Math.max(0, entries.length + start) : start;
        const to = stop < 0 ? entries.length + stop : stop;
        const out = [];
        for (let i = from; i <= to && i < entries.length; i++) {
          out.push(entries[i][0]);
          if (withScores) out.push(formatScore(entries[i][1]));
        }
        return out;
      }
      case 'ZSCORE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v || !Object.prototype.hasOwnProperty.call(v.val, args[1])) return null;
        // ZSCORE 的分数恒为 bulk string（含整数分数），不能落进 integer reply（#67）
        return formatScore(v.val[args[1]]);
      }
      case 'ZCARD': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return Object.keys(v.val).length;
      }
      case 'ZREM': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let n = 0;
        for (const m of args.slice(1)) {
          if (Object.prototype.hasOwnProperty.call(v.val, m)) { delete v.val[m]; n++; }
        }
        // #173：最后一个成员删除后键也要删除
        // audit20 S7-01：非空删除回写版本代理，WATCH 版本号递增
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        else if (n > 0) this.db.set(args[0], v);
        this._scheduleSnapshot();
        return n;
      }
      case 'ZINCRBY': {
        const key = args[0];
        const inc = parseRedisFloat(args[1]);
        const v = this._get(key);
        let zset;
        if (v && v.type === 'zset') zset = Object.assign(Object.create(null), v.val);
        else if (v) throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        else zset = Object.create(null);
        const member = args[2];
        const prev = Object.prototype.hasOwnProperty.call(zset, member) ? zset[member] : 0;
        zset[member] = prev + inc;
        this.db.set(key, { type: 'zset', val: zset, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        // 同 ZSCORE：分数用 bulk string 回复（#67）
        return formatScore(zset[member]);
      }
      case 'ZRANK': case 'ZREVRANK': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v || !Object.prototype.hasOwnProperty.call(v.val, args[1])) return null;
        const rev = cmd === 'ZREVRANK';
        const entries = Object.entries(v.val).sort((a, b) =>
          rev ? (b[1] - a[1] || (a[0] < b[0] ? 1 : -1)) : (a[1] - b[1] || (a[0] < b[0] ? -1 : 1)));
        const rank = entries.findIndex(e => e[0] === args[1]);
        const withScore = args[2] && String(args[2]).toUpperCase() === 'WITHSCORE';
        if (args[2] && !withScore) throw new Error('ERR syntax error');
        return withScore ? [rank, formatScore(v.val[args[1]])] : rank;
      }
      case 'ZRANGEBYSCORE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const min = parseRedisScoreBound(args[1]);
        const max = parseRedisScoreBound(args[2]);
        let withScores = false;
        let offset = 0;
        let count = -1;
        for (let i = 3; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'WITHSCORES') withScores = true;
          else if (opt === 'LIMIT') {
            if (i + 2 >= args.length) throw new Error('ERR syntax error');
            offset = parseRedisInt(args[++i]);
            count = parseRedisInt(args[++i]);
            if (offset < 0) throw new Error('ERR offset is out of range');
          } else throw new Error('ERR syntax error');
        }
        if (!v) return [];
        const entries = Object.entries(v.val)
          .filter(([, sc]) => (min.exclusive ? sc > min.value : sc >= min.value)
            && (max.exclusive ? sc < max.value : sc <= max.value))
          .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
        const picked = count < 0 ? entries.slice(offset) : entries.slice(offset, offset + count);
        const out = [];
        for (const [member, sc] of picked) {
          out.push(member);
          if (withScores) out.push(formatScore(sc));
        }
        return out;
      }
      case 'ZCOUNT': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const min = parseRedisScoreBound(args[1]);
        const max = parseRedisScoreBound(args[2]);
        if (!v) return 0;
        let n = 0;
        for (const sc of Object.values(v.val)) {
          if ((min.exclusive ? sc > min.value : sc >= min.value)
            && (max.exclusive ? sc < max.value : sc <= max.value)) n++;
        }
        return n;
      }
      case 'RENAME': case 'RENAMENX': {
        const src = args[0], dst = args[1];
        const v = this._get(src);
        if (!v) throw new Error('ERR no such key');
        if (cmd === 'RENAMENX' && this._get(dst)) return 0;
        if (src !== dst) {
          const copy = { type: v.type, val: v.val, ttl: v.ttl };
          this.db.delete(src);
          this.db.set(dst, copy);
        }
        this._scheduleSnapshot();
        return cmd === 'RENAMENX' ? 1 : 'OK';
      }
      case 'UNLINK': {
        let n = 0;
        for (const k of args) {
          if (!this._get(k)) continue;
          this.db.delete(k);
          n++;
        }
        this._scheduleSnapshot();
        return n;
      }
      case 'TOUCH': {
        // audit23 S7-16：返回被访问（命中）的键数量，不删除键
        let n = 0;
        for (const k of args) { if (this._get(k)) n++; }
        return n;
      }
      case 'OBJECT': {
        const sub = String(args[0]).toUpperCase();
        if (sub === 'HELP') return ['OBJECT <subcommand> [<arg> [value] [opt] ...]. Subcommands are:', 'REFCOUNT <key>', 'ENCODING <key>', 'IDLETIME <key>', 'FREQ <key>', 'HELP'];
        if (args.length !== 2) throw new Error(`ERR Unknown subcommand or wrong number of arguments for '${args[0]}'. Try OBJECT HELP.`);
        const v = this._get(args[1]);
        if (sub === 'REFCOUNT') {
          if (!v) throw new Error('ERR no such key');
          return 1;
        }
        if (sub === 'ENCODING') {
          if (!v) throw new Error('ERR no such key');
          const enc = { string: 'embstr', hash: 'hashtable', list: 'listpack', set: 'listpack', zset: 'skiplist' };
          return enc[v.type] || 'raw';
        }
        if (sub === 'IDLETIME') {
          if (!v) throw new Error('ERR no such key');
          return 0;
        }
        if (sub === 'FREQ') {
          if (!v) throw new Error('ERR no such key');
          return 0;
        }
        throw new Error(`ERR Unknown subcommand or wrong number of arguments for '${args[0]}'. Try OBJECT HELP.`);
      }
      case 'LPUSHX': case 'RPUSHX': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const list = [...v.val];
        if (cmd === 'LPUSHX') { for (const val of args.slice(1)) list.unshift(val); }
        else { for (const val of args.slice(1)) list.push(val); }
        this.db.set(args[0], { type: 'list', val: list, ttl: v.ttl });
        this._scheduleSnapshot();
        this._wakePendingWaits();
        return list.length;
      }
      case 'HSETNX': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (v && Object.prototype.hasOwnProperty.call(v.val, args[1])) return 0;
        const h = this._hashClone(v ? v.val : null);
        h[args[1]] = args[2];
        this.db.set(args[0], { type: 'hash', val: h, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return 1;
      }
      case 'HSTRLEN': {
        const v = this._get(args[0]);
        if (!v) return 0;
        if (v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!Object.prototype.hasOwnProperty.call(v.val, args[1])) return 0;
        return bulkToBuffer(v.val[args[1]]).length;
      }
      case 'MSET': {
        const rest = args;
        // #574：与通用 arity 口径一致，必须带规范命令名
        if (rest.length % 2 !== 0) throw new Error("ERR wrong number of arguments for 'mset' command");
        // audit21 S7-04：两段式——先全量校验既有键类型，通过后再统一落库，
        // 避免 WRONGTYPE 抛错时前序键已被部分写入（Redis MSET 整体原子）。
        for (let i = 0; i < rest.length; i += 2) {
          const existing = this._get(rest[i]);
          if (existing && existing.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        }
        for (let i = 0; i < rest.length; i += 2) {
          this.db.set(rest[i], { type: 'string', val: rest[i + 1], ttl: null });
        }
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'MSETNX': {
        if (args.length % 2 !== 0) throw new Error("ERR wrong number of arguments for 'msetnx' command");
        // audit23 S7-06：MSETNX 只判断存在性，不区分现存键类型；任一存在即整条返回 0、不写入
        for (let i = 0; i < args.length; i += 2) {
          if (this._get(args[i])) return 0;
        }
        for (let i = 0; i < args.length; i += 2) {
          this.db.set(args[i], { type: 'string', val: args[i + 1], ttl: null });
        }
        this._scheduleSnapshot();
        return 1;
      }
      case 'MGET': {
        // #395：与 Redis 7 一致 —— 任一现存键不是 string 类型，整条命令回
        // WRONGTYPE（而不是把该槽位静默填 nil 与缺失键混淆）。
        const out = [];
        for (const k of args) {
          const v = this._get(k);
          if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          out.push(v ? v.val : null);
        }
        return out;
      }
      case 'DBSIZE': {
        let count = 0;
        const now = Date.now();
        for (const [k, v] of this.db) {
          if (v.ttl && v.ttl <= now) { this.db.delete(k); continue; }
          count++;
        }
        return count;
      }
      case 'FLUSHALL':
      case 'FLUSHDB': {
        // audit23 S7-12：仅接受 ASYNC/SYNC 标志；非法标志回 syntax error
        for (const a of args) {
          const flag = String(a).toUpperCase();
          if (flag !== 'ASYNC' && flag !== 'SYNC') throw new Error('ERR syntax error');
        }
        if (cmd === 'FLUSHALL') for (const map of this._dbs.values()) map.clear();
        else this.db.clear();
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'INFO': {
        // #400：按 section 过滤，used_memory 用字节数，connected_clients 用真实连接数
        // audit17 U6-05：未知 section 回空 bulk；keyspace expires 统计当前库带 TTL 的键数（不再硬编码 0）
        const now = Date.now();
        let liveKeys = 0, expiringKeys = 0;
        for (const [, v] of this.db) {
          if (v && v.ttl && v.ttl <= now) continue;
          liveKeys++;
          if (v && v.ttl) expiringKeys++;
        }
        const sections = {
          server: ['# Server', 'redis_version:7.0.0', 'jsql_neo_version:' + require('../package.json').version],
          memory: ['# Memory', 'used_memory:' + Buffer.byteLength(JSON.stringify([...this.db.entries()]), 'utf8')],
          stats: ['# Stats', 'db_size:' + liveKeys, 'connected_clients:' + (this._clients ? this._clients.size : 0)],
          keyspace: ['# Keyspace', `db${this.selected || 0}:keys=${liveKeys},expires=${expiringKeys}`],
          // audit23 S7-08：replication / clients 标准段（standalone 主节点，无副本）
          replication: ['# Replication', 'role:master', 'connected_slaves:0', 'master_repl_offset:0', 'slave0:id=,ip=,port=,state=online,offset=0,lag=0'],
          clients: ['# Clients', 'connected_clients:' + (this._clients ? this._clients.size : 0), 'blocked_clients:0'],
        };
        const wanted = args[0] ? String(args[0]).toLowerCase() : null;
        if (wanted && wanted !== 'all' && wanted !== 'default' && !sections[wanted]) return '';
        const keys = wanted && sections[wanted] ? [wanted] : Object.keys(sections);
        const lines = [];
        for (const k of keys) lines.push(...sections[k]);
        return lines.join('\r\n') + '\r\n';
      }
      case 'CONFIG': {
        // audit17 U6-06：GUI/客户端会读 CONFIG GET；给出一组稳定的兼容配置
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'GET') {
          const cfg = Object.assign({
            maxmemory: '0',
            'maxmemory-policy': 'noeviction',
            'maxmemory-samples': '5',
            timeout: '0',
            databases: String(this.databaseCount),
            save: '',
            appendonly: 'no',
            hz: '10',
            'tcp-keepalive': '300',
          }, this._configOverrides || {});
          const patterns = args.slice(1);
          if (patterns.length === 0) throw new Error("ERR wrong number of arguments for 'config|get' command");
          const out = [];
          const emitted = new Set();
          for (const pat of patterns) {
            const re = globToRegex(pat);
            for (const [k, v] of Object.entries(cfg)) {
              // A22-S7-12：多个通配模式重叠时按配置名去重，每个配置只回一次
              if (emitted.has(k)) continue;
              if (re.test(k)) { emitted.add(k); out.push(k, v); }
            }
          }
          return out;
        }
        if (sub === 'SET') {
          if (args.length < 3 || args.length % 2 !== 1) throw new Error("ERR wrong number of arguments for 'config|set' command");
          if (!this._configOverrides) this._configOverrides = {};
          for (let i = 1; i + 1 < args.length; i += 2) {
            const key = String(args[i]).toLowerCase();
            const value = String(args[i + 1]);
            this._validateConfigParam(key, value);
            this._configOverrides[key] = value;
          }
          return 'OK';
        }
        if (sub === 'RESETSTAT' || sub === 'REWRITE') return 'OK';
        throw new Error(`ERR unknown subcommand '${args[0] || ''}'`);
      }
      case 'COMMAND': {
        // audit17 U6-06：COMMAND / COMMAND COUNT / COMMAND DOCS 等管理查询占位回复
        // audit23 S7-01：裸 COMMAND（无子命令）返回全量命令说明数组，不在 arity 阶段拒绝
        // audit23 S7-02：COMMAND GETKEYS 按被查询命令的键位提取键名
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'COUNT') return Object.keys(TYPE_SIGNATURES).length;
        if (sub === 'DOCS') return [];
        if (sub === 'INFO') return args.slice(1).map(() => null);
        if (sub === 'GETKEYS') {
          if (args.length < 2) throw new Error("ERR wrong number of arguments for 'command|getkeys' command");
          return this._commandGetKeys(args[1], args.slice(2));
        }
        return Object.keys(TYPE_SIGNATURES).map(n => [n.toLowerCase(), TYPE_SIGNATURES[n]]);
      }
      /* ================= audit20 S7：新增命令簇 ================= */
      case 'SETEX': case 'PSETEX': {
        const key = args[0];
        const isP = cmd === 'PSETEX';
        const amount = parseRedisInt(args[1]);
        if (amount <= 0) throw new Error("ERR invalid expire time in 'setex' command");
        const v = this._get(key);
        if (v && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const ttl = Date.now() + (isP ? amount : amount * 1000);
        this.db.set(key, { type: 'string', val: args[2], ttl });
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'GETEX': {
        const key = args[0];
        const v = this._get(key);
        if (!v) return null;
        if (v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let ttl = v.ttl;
        let expiry = false, persist = false;
        for (let i = 1; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'EX') { ttl = Date.now() + parseRedisInt(args[++i]) * 1000; expiry = true; }
          else if (opt === 'PX') { ttl = Date.now() + parseRedisInt(args[++i]); expiry = true; }
          else if (opt === 'EXAT') { ttl = parseRedisInt(args[++i]) * 1000; expiry = true; }
          else if (opt === 'PXAT') { ttl = parseRedisInt(args[++i]); expiry = true; }
          else if (opt === 'PERSIST') { ttl = null; persist = true; }
          else throw new Error('ERR syntax error');
        }
        // A22-S7-10：过期选项（EX/PX/EXAT/PXAT）与 PERSIST 互斥，共存必须报错
        if (expiry && persist) throw new Error('ERR syntax error');
        v.ttl = ttl;
        this.db.set(key, v);
        this._scheduleSnapshot();
        return v.val;
      }
      case 'SUBSTR': {
        const v = this._get(args[0]);
        if (!v) return '';
        if (v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let start = parseRedisInt(args[1]), end = parseRedisInt(args[2]);
        const buf = bulkToBuffer(v.val);
        const len = buf.length;
        if (start < 0) start = Math.max(0, len + start);
        if (end < 0) end = len + end;
        if (start > end) return '';
        return buf.slice(start, Math.min(end + 1, len)).toString('utf8');
      }
      case 'LCS': {
        const a = this._get(args[0]), b = this._get(args[1]);
        if (a && a.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (b && b.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const sa = a ? String(a.val) : '', sb = b ? String(b.val) : '';
        const withLen = args.slice(2).some(x => String(x).toUpperCase() === 'LEN');
        // audit21 S7-17：LCS 是最长公共子序列（不要求连续），二维 DP + 回溯重建串。
        const n = sa.length, m = sb.length;
        const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
        for (let i = 1; i <= n; i++) {
          for (let j = 1; j <= m; j++) {
            if (sa[i - 1] === sb[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
            else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
          }
        }
        if (withLen) return dp[n][m];
        let i = n, j = m, lcs = '';
        while (i > 0 && j > 0) {
          if (sa[i - 1] === sb[j - 1]) { lcs = sa[i - 1] + lcs; i--; j--; }
          else if (dp[i - 1][j] > dp[i][j - 1]) i--;
          else j--;
        }
        return lcs;
      }
      case 'STRALGO': {
        // audit23 S7-17：Redis 7 标准 STRALGO LCS 入口（legacy LCS 为旧别名）
        const algo = String(args[0] || '').toUpperCase();
        if (algo !== 'LCS') throw new Error('ERR unsupported algorithm');
        let i = 1;
        if (String(args[i] || '').toUpperCase() === 'KEYS') i++;
        const keys = [];
        while (i < args.length && !['LEN', 'IDX', 'WITHMATCHLEN'].includes(String(args[i]).toUpperCase())) keys.push(args[i++]);
        if (keys.length < 2) throw new Error("ERR wrong number of arguments for 'stralgo' command");
        const a = this._get(keys[0]), b = this._get(keys[1]);
        if (a && a.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (b && b.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const withLen = args.some(x => String(x).toUpperCase() === 'LEN');
        return this._lcsCompute(a ? String(a.val) : '', b ? String(b.val) : '', withLen);
      }
      case 'HMGET': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const out = [];
        for (const f of args.slice(1)) out.push(v && Object.prototype.hasOwnProperty.call(v.val, f) ? v.val[f] : null);
        return out;
      }
      case 'HINCRBYFLOAT': {
        const key = args[0], field = args[1];
        const inc = parseRedisFloat(args[2]);
        const v = this._get(key);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const h = this._hashClone(v ? v.val : null);
        const prev = Object.prototype.hasOwnProperty.call(h, field) ? h[field] : null;
        let n;
        if (prev === null || prev === undefined) n = 0;
        else {
          n = Number(prev);
          if (!Number.isFinite(n)) throw new Error('ERR hash value is not a valid float');
        }
        n += inc;
        h[field] = formatScore(n);
        this.db.set(key, { type: 'hash', val: h, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return formatScore(n);
      }
      case 'HSCAN': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let match = '*', count = 10;
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'MATCH') match = String(args[++i]);
          else if (opt === 'COUNT') count = Math.max(1, parseRedisInt(args[++i]));
          else throw new Error('ERR syntax error');
        }
        const re = globToRegex(match);
        const entries = v ? Object.entries(v.val).filter(([f]) => re.test(f)) : [];
        const start = parseRedisInt(args[1] || '0');
        const batch = entries.slice(start, start + count).flat();
        const next = start + count < entries.length ? String(start + count) : '0';
        return [next, batch];
      }
      case 'HRANDFIELD': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return args.length >= 2 ? [] : null;
        let count = args.length >= 2 ? parseRedisInt(args[1]) : 0;
        const withValues = args.slice(2).some(x => String(x).toUpperCase() === 'WITHVALUES');
        const fields = Object.keys(v.val);
        if (count === 0) return fields.length ? fields[Math.floor(Math.random() * fields.length)] : null;
        if (!fields.length) return [];
        const picked = [];
        if (count < 0) {
          // audit21 S7-15：负 count 有放回抽样，允许重复，不取唯一。
          for (let i = 0; i < Math.abs(count); i++) picked.push(fields[Math.floor(Math.random() * fields.length)]);
        } else {
          const n = Math.min(count, fields.length);
          const pool = [...fields];
          for (let i = 0; i < n; i++) picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
        }
        if (withValues) return picked.flatMap(f => [f, v.val[f]]);
        return picked;
      }
      case 'LSET': {
        const key = args[0];
        const v = this._get(key);
        if (!v) throw new Error('ERR no such key');
        if (v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let idx = parseRedisInt(args[1]);
        if (idx < 0) idx = v.val.length + idx;
        if (idx < 0 || idx >= v.val.length) throw new Error('ERR index out of range');
        v.val[idx] = args[2];
        this.db.set(key, v);
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'LPOS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return args.some(x => String(x).toUpperCase() === 'COUNT') ? [] : null;
        const target = args[1];
        let rank = 1, count = 0;
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'RANK') {
            rank = parseRedisInt(args[++i]);
            // audit23 S7-07：RANK 必须非零，0 视为参数错误
            if (rank === 0) throw new Error('ERR rank option is invalid');
          }
          else if (opt === 'COUNT') count = parseRedisInt(args[++i]);
          else throw new Error('ERR syntax error');
        }
        const hits = [];
        const dir = rank >= 0 ? 1 : -1;
        const idxs = v.val.map((_, i) => i);
        if (dir < 0) idxs.reverse();
        let seen = 0;
        for (const i of idxs) {
          if (v.val[i] === target) {
            seen++;
            if (dir < 0 ? seen >= Math.abs(rank) : seen === rank) hits.push(dir < 0 ? v.val.length - 1 - i : i);
            if (count && hits.length >= count) break;
          }
        }
        if (count) return hits;
        return hits.length ? hits[0] : null;
      }
      case 'LTRIM': {
        const key = args[0];
        const v = this._get(key);
        if (v && v.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return 'OK';
        let start = parseRedisInt(args[1]), stop = parseRedisInt(args[2]);
        const len = v.val.length;
        if (start < 0) start = Math.max(0, len + start);
        if (stop < 0) stop = len + stop;
        const out = v.val.slice(start, stop + 1);
        if (out.length === 0) this.db.delete(key);
        else this.db.set(key, { type: 'list', val: out, ttl: v.ttl });
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'LMOVE': {
        const src = args[0], dst = args[1];
        const srcSide = String(args[2]).toUpperCase(), dstSide = String(args[3]).toUpperCase();
        if (srcSide !== 'LEFT' && srcSide !== 'RIGHT') throw new Error('ERR syntax error');
        if (dstSide !== 'LEFT' && dstSide !== 'RIGHT') throw new Error('ERR syntax error');
        const sv = this._get(src);
        if (!sv) return null;
        if (sv.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const elem = srcSide === 'LEFT' ? sv.val.shift() : sv.val.pop();
        if (elem === undefined) return null;
        if (sv.val.length === 0) this.db.delete(src);
        else this.db.set(src, sv);
        const dv = this._get(dst);
        if (dv && dv.type !== 'list') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const dest = dv ? [...dv.val] : [];
        if (dstSide === 'LEFT') dest.unshift(elem); else dest.push(elem);
        this.db.set(dst, { type: 'list', val: dest, ttl: dv ? dv.ttl : null });
        this._scheduleSnapshot();
        return elem;
      }
      case 'SINTERSTORE': case 'SUNIONSTORE': case 'SDIFFSTORE': {
        const dst = args[0];
        const keys = args.slice(1);
        let members;
        if (cmd === 'SINTERSTORE') {
          members = null;
          for (const k of keys) {
            const v = this._get(k);
            if (!v) { members = new Set(); break; }
            if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
            const cur = new Set(v.val);
            members = members === null ? cur : new Set([...members].filter(x => cur.has(x)));
          }
          members = members || new Set();
        } else if (cmd === 'SUNIONSTORE') {
          members = new Set();
          for (const k of keys) {
            const v = this._get(k);
            if (!v) continue;
            if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
            for (const m of v.val) members.add(m);
          }
        } else {
          const first = this._get(keys[0]);
          members = new Set(first ? first.val : []);
          if (first && first.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          for (const k of keys.slice(1)) {
            const v = this._get(k);
            if (!v) continue;
            if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
            for (const m of v.val) members.delete(m);
          }
        }
        const arr = [...members];
        if (arr.length === 0) this.db.delete(dst);
        else this.db.set(dst, { type: 'set', val: arr, ttl: null });
        this._scheduleSnapshot();
        return arr.length;
      }
      case 'SINTERCARD': {
        let limit = Infinity;
        const keys = [];
        for (let i = 0; i < args.length; i++) {
          if (String(args[i]).toUpperCase() === 'LIMIT') {
            limit = parseRedisInt(args[++i]);
            // audit23 S7-11：LIMIT 必须 >= 0
            if (limit < 0) throw new Error('ERR LIMIT must be >= 0');
            continue;
          }
          keys.push(args[i]);
        }
        let acc = null;
        for (const k of keys) {
          const v = this._get(k);
          if (!v) return 0;
          if (v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          const cur = new Set(v.val);
          acc = acc === null ? cur : new Set([...acc].filter(x => cur.has(x)));
        }
        const n = acc ? acc.size : 0;
        return Math.min(n, limit);
      }
      case 'SPOP': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return args.length >= 2 ? [] : null;
        const count = args.length >= 2 ? parseRedisInt(args[1]) : 1;
        // audit21 S7-08：负 count 必须报错（对齐 RPOP 口径），不能按绝对值去重抽样。
        if (count < 0) throw new Error('ERR value is out of range, must be positive');
        const pool = [...v.val];
        const out = [];
        const n = Math.min(Math.abs(count), pool.length);
        for (let i = 0; i < n; i++) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
        if (pool.length === 0) this.db.delete(args[0]);
        else this.db.set(args[0], { type: 'set', val: pool, ttl: v.ttl });
        this._scheduleSnapshot();
        return args.length >= 2 ? out : (out[0] === undefined ? null : out[0]);
      }
      case 'SRANDMEMBER': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return args.length >= 2 ? [] : null;
        if (args.length < 2) return v.val[Math.floor(Math.random() * v.val.length)];
        const count = parseRedisInt(args[1]);
        const pool = [...v.val];
        const out = [];
        if (count >= 0) {
          const n = Math.min(count, pool.length);
          for (let i = 0; i < n; i++) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
        } else {
          const n = Math.min(Math.abs(count), pool.length);
          for (let i = 0; i < n; i++) out.push(pool[Math.floor(Math.random() * pool.length)]);
        }
        return out;
      }
      case 'SMISMEMBER': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return args.slice(1).map(m => (v && v.val.includes(m)) ? 1 : 0);
      }
      case 'SSCAN': {
        const v = this._get(args[0]);
        if (v && v.type !== 'set') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let match = '*', count = 10;
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'MATCH') match = String(args[++i]);
          else if (opt === 'COUNT') count = Math.max(1, parseRedisInt(args[++i]));
          else throw new Error('ERR syntax error');
        }
        const re = globToRegex(match);
        const members = v ? v.val.filter(m => re.test(m)) : [];
        const start = parseRedisInt(args[1] || '0');
        const batch = members.slice(start, start + count);
        const next = start + count < members.length ? String(start + count) : '0';
        return [next, batch];
      }
      case 'ZSCAN': {
        // audit21 S7-07：ZSCAN 此前未注册，落到 unknown command。
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let match = '*', count = 10;
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'MATCH') match = String(args[++i]);
          else if (opt === 'COUNT') count = Math.max(1, parseRedisInt(args[++i]));
          else throw new Error('ERR syntax error');
        }
        const re = globToRegex(match);
        const entries = v ? Object.entries(v.val).filter(([m]) => re.test(m)) : [];
        const start = parseRedisInt(args[1] || '0');
        const batch = [];
        for (const [m, s] of entries.slice(start, start + count)) {
          batch.push(m, formatScore(s));
        }
        const next = start + count < entries.length ? String(start + count) : '0';
        return [next, batch];
      }
      case 'ZUNIONSTORE': case 'ZINTERSTORE': case 'ZDIFFSTORE': {
        const dst = args[0];
        const numkeys = parseRedisInt(args[1]);
        const keys = args.slice(2, 2 + numkeys);
        let weights = [];
        let aggregate = 'SUM';
        let i = 2 + numkeys;
        while (i < args.length) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'WEIGHTS') {
            weights = args.slice(i + 1, i + 1 + numkeys).map(parseRedisFloat);
            i += 1 + numkeys;
          } else if (opt === 'AGGREGATE') {
            aggregate = String(args[++i]).toUpperCase();
            i++;
          } else throw new Error('ERR syntax error');
        }
        const agg = (a, b) => aggregate === 'MIN' ? Math.min(a, b) : aggregate === 'MAX' ? Math.max(a, b) : a + b;
        const out = Object.create(null);
        const sources = keys.map((k, idx) => {
          const v = this._get(k);
          if (!v) return null;
          if (v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          return { val: v.val, w: weights[idx] || 1 };
        });
        if (cmd === 'ZDIFFSTORE') {
          const first = sources[0];
          if (first) for (const [m, sc] of Object.entries(first.val)) out[m] = sc * first.w;
          for (const src of sources.slice(1)) {
            if (!src) continue;
            for (const m of Object.keys(src.val)) delete out[m];
          }
        } else {
          sources.forEach((src, idx) => {
            if (!src) return;
            for (const [m, sc] of Object.entries(src.val)) {
              const weighted = sc * src.w;
              if (out[m] === undefined) out[m] = weighted;
              else out[m] = agg(out[m], weighted);
            }
          });
          if (cmd === 'ZINTERSTORE') {
            for (const m of Object.keys(out)) {
              const missing = sources.some(s => s && !Object.prototype.hasOwnProperty.call(s.val, m));
              if (missing) delete out[m];
            }
          }
        }
        const entries = Object.entries(out);
        if (entries.length === 0) this.db.delete(dst);
        else this.db.set(dst, { type: 'zset', val: out, ttl: null });
        this._scheduleSnapshot();
        return entries.length;
      }
      case 'ZPOPMIN': case 'ZPOPMAX': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return args.length >= 2 ? [] : null;
        let count = args.length >= 2 ? parseRedisInt(args[1]) : 1;
        // A22-S7-11：count 必须为非负整数，负值报 out of range（与 LPOP/RPOP 同口径）
        if (count < 0) throw new Error('ERR value is out of range, must be positive');
        const entries = Object.entries(v.val).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
        const picked = cmd === 'ZPOPMIN' ? entries.slice(0, count) : entries.slice(-count).reverse();
        for (const [m] of picked) delete v.val[m];
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        else this.db.set(args[0], v);
        this._scheduleSnapshot();
        const flat = picked.flatMap(([m, sc]) => [m, formatScore(sc)]);
        return args.length >= 2 ? flat : (flat.length ? flat : null);
      }
      case 'ZMSCORE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return args.slice(1).map(m => (v && Object.prototype.hasOwnProperty.call(v.val, m)) ? formatScore(v.val[m]) : null);
      }
      case 'ZRANDMEMBER': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return args.length >= 2 ? [] : null;
        const members = Object.keys(v.val);
        if (args.length < 2) return members[Math.floor(Math.random() * members.length)];
        const count = parseRedisInt(args[1]);
        const withScores = args.slice(2).some(x => String(x).toUpperCase() === 'WITHSCORES');
        if (!members.length) return [];
        const picked = [];
        if (count < 0) {
          // audit21 S7-15：负 count 有放回抽样，允许重复，不取唯一。
          for (let i = 0; i < Math.abs(count); i++) picked.push(members[Math.floor(Math.random() * members.length)]);
        } else {
          const n = Math.min(count, members.length);
          const pool = [...members];
          for (let i = 0; i < n; i++) picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
        }
        if (withScores) return picked.flatMap(m => [m, formatScore(v.val[m])]);
        return picked;
      }
      case 'ZRANGEBYLEX': case 'ZREMRANGEBYLEX': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return cmd === 'ZRANGEBYLEX' ? [] : 0;
        const parseLex = (raw) => {
          const s = String(raw);
          if (s === '+') return { bound: null, exclusive: false, plus: true };
          if (s === '-') return { bound: null, exclusive: false, minus: true };
          // A22-S7-01：`(` 排他、`[` 闭区间前缀；无前缀的纯串按闭区间整串参与比较，
          // 不能再剥掉首字符（此前非排他分支也 slice(1)，纯串被剥成空串，区间恒空）。
          const excl = s.startsWith('(');
          const bound = (excl || s.startsWith('[')) ? s.slice(1) : s;
          return { bound, exclusive: excl };
        };
        const lo = parseLex(args[1]), hi = parseLex(args[2]);
        let entries = Object.entries(v.val).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
        const inRange = ([m]) => {
          if (!lo.minus) {
            const c = lo.exclusive ? m > lo.bound : m >= lo.bound;
            if (!c) return false;
          }
          if (!hi.plus) {
            const c = hi.exclusive ? m < hi.bound : m <= hi.bound;
            if (!c) return false;
          }
          return true;
        };
        const matched = entries.filter(([m]) => inRange([m]));
        if (cmd === 'ZRANGEBYLEX') {
          let offset = 0, limit = -1;
          for (let i = 3; i < args.length; i++) {
            if (String(args[i]).toUpperCase() === 'LIMIT') {
              offset = parseRedisInt(args[++i]); limit = parseRedisInt(args[++i]);
            } else throw new Error('ERR syntax error');
          }
          const picked = limit < 0 ? matched.slice(offset) : matched.slice(offset, offset + limit);
          return picked.map(([m]) => m);
        }
        for (const [m] of matched) delete v.val[m];
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        else this.db.set(args[0], v);
        this._scheduleSnapshot();
        return matched.length;
      }
      case 'ZREVRANGEBYSCORE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return [];
        const max = parseRedisScoreBound(args[1]), min = parseRedisScoreBound(args[2]);
        let withScores = false, offset = 0, count = -1;
        for (let i = 3; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'WITHSCORES') withScores = true;
          else if (opt === 'LIMIT') { offset = parseRedisInt(args[++i]); count = parseRedisInt(args[++i]); }
          else throw new Error('ERR syntax error');
        }
        const entries = Object.entries(v.val)
          .filter(([, sc]) => (min.exclusive ? sc > min.value : sc >= min.value)
            && (max.exclusive ? sc < max.value : sc <= max.value))
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
        const picked = count < 0 ? entries.slice(offset) : entries.slice(offset, offset + count);
        const out = [];
        for (const [m, sc] of picked) { out.push(m); if (withScores) out.push(formatScore(sc)); }
        return out;
      }
      case 'ZREMRANGEBYRANK': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return 0;
        const start = parseRedisInt(args[1]), stop = parseRedisInt(args[2]);
        const entries = Object.entries(v.val).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
        const len = entries.length;
        const from = start < 0 ? Math.max(0, len + start) : start;
        const to = stop < 0 ? len + stop : stop;
        let n = 0;
        for (let i = from; i <= to && i < len; i++) { delete v.val[entries[i][0]]; n++; }
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        else this.db.set(args[0], v);
        this._scheduleSnapshot();
        return n;
      }
      case 'ZREMRANGEBYSCORE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'zset') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return 0;
        const min = parseRedisScoreBound(args[1]), max = parseRedisScoreBound(args[2]);
        let n = 0;
        for (const m of Object.keys(v.val)) {
          const sc = v.val[m];
          const hit = (min.exclusive ? sc > min.value : sc >= min.value) && (max.exclusive ? sc < max.value : sc <= max.value);
          if (hit) { delete v.val[m]; n++; }
        }
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        else this.db.set(args[0], v);
        this._scheduleSnapshot();
        return n;
      }
      case 'SETBIT': case 'GETBIT': {
        const key = args[0];
        const offset = parseRedisInt(args[1]);
        if (offset < 0) throw new Error('ERR bit offset is negative');
        const v = this._get(key);
        if (v && v.type !== 'bitmap' && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const cur = v ? bulkToBuffer(v.val) : Buffer.alloc(0);
        const byteIdx = Math.floor(offset / 8);
        const bit = 7 - (offset % 8);
        if (cmd === 'GETBIT') {
          if (byteIdx >= cur.length) return 0;
          return (cur[byteIdx] >> bit) & 1;
        }
        const targetBit = Number(args[2]);
        if (targetBit !== 0 && targetBit !== 1) throw new Error('ERR bit is not an integer or out of range');
        const old = byteIdx < cur.length ? (cur[byteIdx] >> bit) & 1 : 0;
        const buf = Buffer.alloc(Math.max(cur.length, byteIdx + 1));
        cur.copy(buf);
        if (targetBit) buf[byteIdx] |= (1 << bit); else buf[byteIdx] &= ~(1 << bit);
        // audit21 S7-02：位图按 string 存储（二进制保真走 BIN_PREFIX+latin1），TYPE 对外为 string。
        this.db.set(key, { type: 'string', val: BIN_PREFIX + buf.toString('latin1'), ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return old;
      }
      case 'BITCOUNT': {
        const v = this._get(args[0]);
        if (v && v.type !== 'bitmap' && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const buf = v ? bulkToBuffer(v.val) : Buffer.alloc(0);
        let start = 0, end = buf.length - 1;
        let unit = 'BYTE';
        if (args.length >= 3) {
          start = parseRedisInt(args[1]); end = parseRedisInt(args[2]);
          if (args.length >= 4) unit = String(args[3]).toUpperCase();
        }
        if (unit === 'BIT') {
          // audit23 S7-03：BIT 口径下 start/end 是位偏移
          const total = buf.length * 8;
          if (start < 0) start = Math.max(0, total + start);
          if (end < 0) end = total + end;
          let n = 0;
          for (let i = Math.max(0, start); i <= Math.min(end, total - 1); i++) {
            const bi = Math.floor(i / 8), bp = 7 - (i % 8);
            if ((buf[bi] >> bp) & 1) n++;
          }
          return n;
        }
        if (start < 0) start = Math.max(0, buf.length + start);
        if (end < 0) end = buf.length + end;
        let n = 0;
        for (let i = start; i <= end && i < buf.length; i++) n += String(buf[i].toString(2)).replace(/0/g, '').length;
        return n;
      }
      case 'BITOP': {
        const op = String(args[0]).toUpperCase();
        const dst = args[1];
        const srcs = args.slice(2);
        const bufs = srcs.map(k => {
          const v = this._get(k);
          if (v && v.type !== 'bitmap' && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          return v ? bulkToBuffer(v.val) : Buffer.alloc(0);
        });
        if (op === 'NOT' && bufs.length !== 1) throw new Error('ERR BITOP NOT must be called with a single source key');
        const len = Math.max(...bufs.map(b => b.length), 0);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) {
          if (op === 'AND') out[i] = bufs.every(b => i < b.length) ? bufs.map(b => b[i]).reduce((a, c) => a & c) : 0;
          else if (op === 'OR') out[i] = bufs.map(b => i < b.length ? b[i] : 0).reduce((a, c) => a | c, 0);
          else if (op === 'XOR') out[i] = bufs.map(b => i < b.length ? b[i] : 0).reduce((a, c) => a ^ c, 0);
          else if (op === 'NOT') out[i] = (~(i < bufs[0].length ? bufs[0][i] : 0)) & 0xff;
          else throw new Error('ERR syntax error');
        }
        this.db.set(dst, { type: 'string', val: BIN_PREFIX + out.toString('latin1'), ttl: null });
        this._scheduleSnapshot();
        return out.length;
      }
      case 'BITPOS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'bitmap' && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const bit = Number(args[1]);
        if (bit !== 0 && bit !== 1) throw new Error('ERR bit is not an integer or out of range');
        const buf = v ? bulkToBuffer(v.val) : Buffer.alloc(0);
        let start = 0, end = buf.length - 1;
        let unit = 'BYTE';
        if (args.length >= 4) {
          start = parseRedisInt(args[2]); end = parseRedisInt(args[3]);
          if (args.length >= 5) unit = String(args[4]).toUpperCase();
        }
        if (unit === 'BIT') {
          // audit23 S7-04：BIT 口径下 start/end 是位偏移
          const total = buf.length * 8;
          if (start < 0) start = Math.max(0, total + start);
          if (end < 0) end = total + end;
          for (let i = Math.max(0, start); i <= Math.min(end, total - 1); i++) {
            const bi = Math.floor(i / 8), bp = 7 - (i % 8);
            if (((buf[bi] >> bp) & 1) === bit) return i;
          }
          return -1;
        }
        for (let i = start; i <= end && i < buf.length; i++) {
          for (let b = 7; b >= 0; b--) {
            if (((buf[i] >> b) & 1) === bit) return i * 8 + (7 - b);
          }
        }
        return -1;
      }
      case 'BITFIELD': {
        // audit23 S7-15：位域 GET/SET/INCRBY（WRAP/SAT/FAIL overflow 策略）
        const key = args[0];
        const v = this._get(key);
        if (v && v.type !== 'bitmap' && v.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        let buf = v ? bulkToBuffer(v.val) : Buffer.alloc(0);
        let overflow = 'WRAP';
        const replies = [];
        const decode = (u, t) => (t.signed && t.width < 64 && ((u >> (t.width - 1)) & 1)) ? u - (1 << t.width) : u;
        let i = 1;
        while (i < args.length) {
          const op = String(args[i]).toUpperCase();
          if (op === 'OVERFLOW') {
            overflow = String(args[++i]).toUpperCase();
            if (overflow !== 'WRAP' && overflow !== 'SAT' && overflow !== 'FAIL') throw new Error('ERR syntax error');
            i++; continue;
          }
          if (op !== 'GET' && op !== 'SET' && op !== 'INCRBY') throw new Error('ERR syntax error');
          const type = parseBitfieldType(args[++i]);
          const offArg = String(args[++i]);
          const offset = offArg.startsWith('#') ? parseRedisInt(offArg.slice(1)) * 8 : parseRedisInt(offArg);
          if (offset < 0) throw new Error('ERR bit offset is negative');
          const raw = readBits(buf, offset, type.width);
          if (op === 'GET') { replies.push(decode(raw, type)); i++; continue; }
          let value;
          if (op === 'SET') value = parseRedisInt(args[++i]);
          else value = decode(raw, type) + parseRedisInt(args[++i]);
          const mask = type.width < 64 ? (1 << type.width) : null;
          const min = type.signed ? -(1 << (type.width - 1)) : 0;
          const max = type.signed ? ((1 << (type.width - 1)) - 1) : (mask ? mask - 1 : Number.MAX_SAFE_INTEGER);
          if (overflow === 'FAIL' && (value < min || value > max)) { replies.push(null); i++; continue; }
          if (overflow === 'SAT') value = Math.max(min, Math.min(max, value));
          let enc = type.signed ? value : Math.max(0, value);
          if (mask) enc = ((enc % mask) + mask) % mask;
          buf = writeBitsInto(buf, offset, type.width, enc);
          replies.push(decode(raw, type));
          i++;
        }
        this.db.set(key, { type: 'bitmap', val: BIN_PREFIX + buf.toString('latin1'), ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return replies;
      }
      case 'PFADD': {
        const key = args[0];
        const v = this._get(key);
        if (v && v.type !== 'hll') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const set = v ? new Set(v.val) : new Set();
        let n = 0;
        for (const m of args.slice(1)) { if (!set.has(m)) { set.add(m); n++; } }
        this.db.set(key, { type: 'hll', val: [...set], ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        return n > 0 ? 1 : 0;
      }
      case 'PFCOUNT': {
        // A22-S7-03：多键时返回所有 HyperLogLog 并集的基数（本实现为精确集合，直接合并成员计数）
        const set = new Set();
        for (const k of args) {
          const v = this._get(k);
          if (!v) continue;
          if (v.type !== 'hll') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          for (const m of v.val) set.add(m);
        }
        return set.size;
      }
      case 'PFMERGE': {
        const dst = args[0];
        const set = new Set();
        for (const k of args.slice(1)) {
          const v = this._get(k);
          if (!v) continue;
          if (v.type !== 'hll') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          for (const m of v.val) set.add(m);
        }
        this.db.set(dst, { type: 'hll', val: [...set], ttl: null });
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'GEOADD': {
        const key = args[0];
        const v = this._get(key);
        if (v && v.type !== 'geo') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        // A22-S7-09：lon/lat/member 必须三三成对，尾部孤参报参数数量错误，不能静默丢弃
        if ((args.length - 1) % 3 !== 0) throw new Error(`ERR wrong number of arguments for 'geoadd' command`);
        const geo = v ? { ...v.val } : {};
        let added = 0;
        for (let i = 1; i + 2 < args.length; i += 3) {
          const lon = Number(args[i]), lat = Number(args[i + 1]), member = args[i + 2];
          // A22-S7-06：经度 ∈ [-180,180]、纬度 ∈ [-90,90]，越界拒绝落库
          if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
            throw new Error('ERR invalid longitude,latitude pair');
          }
          if (!Object.prototype.hasOwnProperty.call(geo, member)) added++;
          geo[member] = [lon, lat];
        }
        this.db.set(key, { type: 'geo', val: geo, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        // A22-S7-09：返回本次新加入成员数，已存在成员的坐标更新不计入
        return added;
      }
      case 'GEOPOS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'geo') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return args.slice(1).map(m => (v && v.val[m]) ? v.val[m].map(formatScore) : null);
      }
      case 'GEODIST': {
        const v = this._get(args[0]);
        if (v && v.type !== 'geo') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v || !v.val[args[1]] || !v.val[args[2]]) return null;
        const [lon1, lat1] = v.val[args[1]], [lon2, lat2] = v.val[args[2]];
        const R = this._geoRadius(args[3]);
        const rad = d => d * Math.PI / 180;
        const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
        return formatScore(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
      }
      case 'GEOSEARCH': {
        const v = this._get(args[0]);
        if (v && v.type !== 'geo') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return [];
        let lon = 0, lat = 0;
        let byRadius = false, byBox = false;
        let radius = 0, boxW = 0, boxH = 0, unit = 'km';
        let withDist = false, asc = true, count = -1;
        let i = 1;
        while (i < args.length) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'FROMMEMBER') { const m = args[++i]; if (!v.val[m]) return []; [lon, lat] = v.val[m]; }
          else if (opt === 'FROMLONLAT') { lon = Number(args[++i]); lat = Number(args[++i]); }
          else if (opt === 'BYRADIUS') { byRadius = true; radius = Number(args[++i]); unit = String(args[++i]).toLowerCase(); }
          else if (opt === 'BYBOX') { byBox = true; boxW = Number(args[++i]); boxH = Number(args[++i]); unit = String(args[++i]).toLowerCase(); }
          else if (opt === 'WITHDIST') withDist = true;
          else if (opt === 'ASC') asc = true;
          else if (opt === 'DESC') asc = false;
          else if (opt === 'COUNT') count = parseRedisInt(args[++i]);
          else if (opt === 'ANY') { /* 与 COUNT 配合早停，这里结果量小，不额外优化 */ }
          else throw new Error('ERR syntax error');
          i++;
        }
        // A22-S7-14：必须且只能指定 BYRADIUS 或 BYBOX；缺失/多个都报语法错误
        if ((!byRadius && !byBox) || (byRadius && byBox)) throw new Error('ERR syntax error');
        const R = this._geoRadius(unit);
        const rad = d => d * Math.PI / 180;
        // BYBOX 半宽/半高：按单位换算成经纬度（纬度 1°≈111.32km，经度随纬度收缩）
        const latDeg = boxH / 2 / (R * 1000 / 111320);
        const lonDeg = boxW / 2 / Math.max(1, R * 1000 / 111320 * Math.cos(rad(lat)));
        const scored = [];
        for (const [m, [mlon, mlat]] of Object.entries(v.val)) {
          const dLat = rad(mlat - lat), dLon = rad(mlon - lon);
          const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat)) * Math.cos(rad(mlat)) * Math.sin(dLon / 2) ** 2;
          const d = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          let inside = byRadius ? d <= radius : (Math.abs(mlat - lat) <= latDeg && Math.abs(mlon - lon) <= lonDeg);
          if (inside) scored.push({ m, d });
        }
        scored.sort((x, y) => asc ? x.d - y.d : y.d - x.d);
        if (count >= 0) scored.length = Math.min(scored.length, count);
        const out = [];
        for (const { m, d } of scored) {
          out.push(m);
          if (withDist) out.push(formatScore(d));
        }
        return out;
      }
      case 'GEOHASH': {
        // audit23 S7-13：返回各成员的 Geohash 字符串数组；缺失成员回 nil
        const v = this._get(args[0]);
        if (v && v.type !== 'geo') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return args.slice(1).map(m => {
          if (!v || !v.val[m]) return null;
          const [lon, lat] = v.val[m];
          return geohashEncode(lon, lat);
        });
      }
      case 'XADD': {
        const key = args[0];
        let idx = 1;
        let maxlen = null;
        if (String(args[idx]).toUpperCase() === 'MAXLEN') { maxlen = parseRedisInt(args[++idx]); idx++; }
        let idArg = String(args[idx++]);
        const fields = args.slice(idx);
        if (fields.length % 2 !== 0) throw new Error('ERR wrong number of arguments for ' + "'xadd' command");
        const v = this._get(key);
        if (v && v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        const st = v ? { ...v.val, entries: [...v.val.entries] } : { entries: [], lastMs: 0, lastSeq: 0 };
        let ms, seq;
        if (idArg === '*') {
          ms = Date.now(); seq = st.lastMs === ms ? st.lastSeq + 1 : 0;
        } else {
          const [m, s] = idArg.split('-');
          ms = parseRedisInt(m); seq = s === '*' ? st.lastSeq + 1 : parseRedisInt(s);
          if (ms < 0 || seq < 0) throw new Error('ERR Invalid stream ID specified as stream command argument');
          // A22-S7-02：新条目 ID 必须严格大于流内顶部条目；重复或更旧的 ID 必须拒绝落库。
          if (v && (ms < st.lastMs || (ms === st.lastMs && seq <= st.lastSeq))) {
            throw new Error('ERR The ID specified in XADD is equal or smaller than the target stream top item');
          }
        }
        st.lastMs = ms; st.lastSeq = seq;
        st.entries.push({ id: `${ms}-${seq}`, fields });
        if (maxlen != null && st.entries.length > maxlen) st.entries = st.entries.slice(st.entries.length - maxlen);
        this.db.set(key, { type: 'stream', val: st, ttl: v ? v.ttl : null });
        this._scheduleSnapshot();
        this._wakePendingWaits();
        return `${ms}-${seq}`;
      }
      case 'XRANGE': case 'XREVRANGE': {
        const v = this._get(args[0]);
        if (v && v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return [];
        const parseId = (s) => s === '-' ? [-Infinity, -Infinity] : s === '+' ? [Infinity, Infinity] : s.split('-').map(Number);
        // XREVRANGE 的参数顺序是 max min；XRANGE 是 min max
        let loRaw = args[1], hiRaw = args[2];
        if (cmd === 'XREVRANGE') [loRaw, hiRaw] = [hiRaw, loRaw];
        const lo = parseId(loRaw), hi = parseId(hiRaw);
        let count = -1;
        for (let i = 3; i < args.length; i++) {
          if (String(args[i]).toUpperCase() === 'COUNT') count = parseRedisInt(args[++i]);
          else throw new Error('ERR syntax error');
        }
        const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
        let entries = v.val.entries.filter(e => {
          const id = e.id.split('-').map(Number);
          return cmp(id, lo) >= 0 && cmp(id, hi) <= 0;
        });
        if (cmd === 'XREVRANGE') entries = [...entries].reverse();
        if (count >= 0) entries = entries.slice(0, count);
        return entries.map(e => [e.id, e.fields]);
      }
      case 'XLEN': {
        const v = this._get(args[0]);
        if (v && v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return v ? v.val.entries.length : 0;
      }
      case 'XREAD': {
        const plan = this._xreadPlan(args);
        const out = this._xreadScan(plan);
        return out.length ? out : null;
      }
      case 'XDEL': {
        const v = this._get(args[0]);
        if (v && v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return 0;
        const ids = new Set(args.slice(1));
        const before = v.val.entries.length;
        v.val.entries = v.val.entries.filter(e => !ids.has(e.id));
        const n = before - v.val.entries.length;
        if (v.val.entries.length === 0) this.db.delete(args[0]);
        else this.db.set(args[0], v);
        this._scheduleSnapshot();
        return n;
      }
      case 'XTRIM': {
        const v = this._get(args[0]);
        if (v && v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (!v) return 0;
        let i = 1, maxlen = null;
        while (i < args.length) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'MAXLEN') maxlen = parseRedisInt(args[++i]);
          else throw new Error('ERR syntax error');
          i++;
        }
        if (maxlen == null) throw new Error('ERR syntax error');
        const before = v.val.entries.length;
        if (v.val.entries.length > maxlen) v.val.entries = v.val.entries.slice(v.val.entries.length - maxlen);
        this.db.set(args[0], v);
        this._scheduleSnapshot();
        return before - v.val.entries.length;
      }
      /* ================= audit23 S7：Stream 消费者组命令族 ================= */
      case 'XGROUP': {
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'CREATE') {
          const key = args[1], gname = args[2], idArg = args[3];
          let v = this._get(key);
          if (!v) {
            const mkStream = args.some(a => String(a).toUpperCase() === 'MKSTREAM');
            if (!mkStream) throw new Error('ERR The XGROUP subcommand requires the key to exist.');
            v = { type: 'stream', val: { entries: [], lastMs: 0, lastSeq: 0, groups: {} }, ttl: null };
            this.db.set(key, v);
          }
          if (v.type !== 'stream') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          const groups = this._streamGroups(v);
          if (groups[gname]) throw new Error('ERR Consumer group name already exists');
          const lastId = idArg === '$'
            ? (v.val.entries.length ? v.val.entries[v.val.entries.length - 1].id : '0-0')
            : idArg;
          groups[gname] = { lastId, consumers: {}, pending: {} };
          this.db.set(key, v);
          this._scheduleSnapshot();
          return 'OK';
        }
        if (sub === 'DESTROY') {
          const v = this._streamValue(args[1]);
          if (!v) return 0;
          const groups = this._streamGroups(v);
          const had = !!groups[args[2]];
          delete groups[args[2]];
          this.db.set(args[1], v);
          this._scheduleSnapshot();
          return had ? 1 : 0;
        }
        if (sub === 'CREATECONSUMER') {
          const v = this._streamValue(args[1]);
          const g = v && this._streamGroups(v)[args[2]];
          if (!g) throw new Error('ERR Consumer group not exists');
          if (!g.consumers[args[3]]) g.consumers[args[3]] = { pending: {} };
          this.db.set(args[1], v);
          this._scheduleSnapshot();
          return 1;
        }
        if (sub === 'DELCONSUMER') {
          const v = this._streamValue(args[1]);
          const g = v && this._streamGroups(v)[args[2]];
          if (!g) return 0;
          const c = g.consumers[args[3]];
          let removed = 0;
          if (c) {
            removed = Object.keys(c.pending).length;
            for (const id of Object.keys(c.pending)) delete g.pending[id];
            delete g.consumers[args[3]];
          }
          this.db.set(args[1], v);
          this._scheduleSnapshot();
          return removed;
        }
        throw new Error('ERR Unknown XGROUP subcommand');
      }
      case 'XREADGROUP': {
        // XREADGROUP GROUP <group> <consumer> [COUNT n] [BLOCK ms] STREAMS <key> <id> [...]
        if (String(args[0]).toUpperCase() !== 'GROUP') throw new Error('ERR syntax error');
        let i = 1;
        const group = args[i++], consumer = args[i++];
        let count = 1, streamsIdx = -1;
        for (; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'COUNT') count = parseRedisInt(args[++i]);
          else if (opt === 'BLOCK') parseRedisInt(args[++i]);
          else if (opt === 'STREAMS') { streamsIdx = i + 1; break; }
          else throw new Error('ERR syntax error');
        }
        if (streamsIdx < 0) throw new Error('ERR syntax error');
        const rest = args.slice(streamsIdx);
        const keys = rest.slice(0, rest.length / 2);
        const ids = rest.slice(rest.length / 2);
        const out = [];
        for (let k = 0; k < keys.length; k++) {
          const v = this._get(keys[k]);
          if (!v || v.type !== 'stream') continue;
          const g = this._streamGroups(v)[group];
          if (!g) throw new Error(`NOGROUP No such consumer group '${group}' for key '${keys[k]}'`);
          const idArg = ids[k];
          let fresh;
          if (idArg === '>') {
            const since = parseStreamId(g.lastId);
            fresh = v.val.entries.filter(e => cmpStreamId(parseStreamId(e.id), since) > 0).slice(0, count);
            for (const e of fresh) {
              if (!g.consumers[consumer]) g.consumers[consumer] = { pending: {} };
              g.consumers[consumer].pending[e.id] = { id: e.id, fields: e.fields };
              g.pending[e.id] = { consumer, fields: e.fields };
            }
            if (fresh.length) g.lastId = fresh[fresh.length - 1].id;
          } else {
            const since = parseStreamId(idArg);
            fresh = v.val.entries.filter(e => cmpStreamId(parseStreamId(e.id), since) > 0 && g.pending[e.id]).slice(0, count);
          }
          if (fresh.length) out.push([keys[k], fresh.map(e => [e.id, e.fields])]);
        }
        this._scheduleSnapshot();
        return out.length ? out : null;
      }
      case 'XACK': {
        const key = args[0], gname = args[1];
        const v = this._streamValue(key);
        if (!v) return 0;
        const g = this._streamGroups(v)[gname];
        if (!g) return 0;
        let n = 0;
        for (const id of args.slice(2)) {
          if (g.pending[id]) {
            delete g.pending[id];
            for (const c of Object.values(g.consumers)) delete c.pending[id];
            n++;
          }
        }
        this.db.set(key, v);
        this._scheduleSnapshot();
        return n;
      }
      case 'XPENDING': {
        const v = this._streamValue(args[0]);
        const g = v ? this._streamGroups(v)[args[1]] : null;
        if (!g) return [0, null, null, []];
        const pendIds = Object.keys(g.pending);
        if (args.length === 2) {
          let min = null, max = null;
          for (const id of pendIds) {
            if (!min || cmpStreamId(parseStreamId(id), parseStreamId(min)) < 0) min = id;
            if (!max || cmpStreamId(parseStreamId(id), parseStreamId(max)) > 0) max = id;
          }
          const consumers = [...new Set(Object.values(g.pending).map(p => p.consumer))];
          return [pendIds.length, min, max, consumers.map(c => [c, String(g.consumers[c] ? Object.keys(g.consumers[c].pending).length : 0)])];
        }
        const start = parseStreamId(args[2]), end = parseStreamId(args[3]);
        const count = parseRedisInt(args[4]);
        const consumer = args[5];
        let rows = pendIds.filter(id => {
          const t = parseStreamId(id);
          return cmpStreamId(t, start) >= 0 && cmpStreamId(t, end) <= 0;
        });
        if (consumer) rows = rows.filter(id => g.pending[id].consumer === consumer);
        rows = rows.slice(0, count);
        return rows.map(id => [id, g.pending[id].consumer, '0', '0']);
      }
      case 'XCLAIM': {
        const key = args[0], gname = args[1], consumer = args[2];
        const v = this._streamValue(key);
        if (!v) return [];
        const g = this._streamGroups(v)[gname];
        if (!g) return [];
        parseRedisInt(args[3]); // min-idle-time（空闲计时未持久化，最小实现按 0 认领）
        let justId = false;
        const ids = [];
        for (let i = 4; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'JUSTID') justId = true;
          else if (opt === 'TIME' || opt === 'RETRYCOUNT' || opt === 'FORCE') continue;
          else ids.push(args[i]);
        }
        if (!g.consumers[consumer]) g.consumers[consumer] = { pending: {} };
        const claimed = [];
        for (const id of ids) {
          const p = g.pending[id];
          if (!p) continue;
          const old = g.consumers[p.consumer];
          if (old) delete old.pending[id];
          p.consumer = consumer;
          g.consumers[consumer].pending[id] = p;
          claimed.push(justId ? id : [id, p.fields]);
        }
        this.db.set(key, v);
        this._scheduleSnapshot();
        return claimed;
      }
      case 'XAUTOCLAIM': {
        const key = args[0], gname = args[1], consumer = args[2], startId = args[4];
        const v = this._streamValue(key);
        if (!v) return ['0', [], []];
        const g = this._streamGroups(v)[gname];
        if (!g) return ['0', [], []];
        let count = 100;
        for (let i = 5; i < args.length; i++) {
          if (String(args[i]).toUpperCase() === 'COUNT') count = parseRedisInt(args[++i]);
        }
        if (!g.consumers[consumer]) g.consumers[consumer] = { pending: {} };
        const since = parseStreamId(startId);
        const ids = Object.keys(g.pending).filter(id => cmpStreamId(parseStreamId(id), since) > 0);
        const claimed = [];
        for (const id of ids.slice(0, count)) {
          const p = g.pending[id];
          const old = g.consumers[p.consumer];
          if (old) delete old.pending[id];
          p.consumer = consumer;
          g.consumers[consumer].pending[id] = p;
          claimed.push([id, p.fields]);
        }
        this.db.set(key, v);
        this._scheduleSnapshot();
        return ['0', claimed, []];
      }
      case 'XINFO': {
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'STREAMS') {
          const out = [];
          for (const key of args.slice(1)) {
            const v = this._get(key);
            if (!v || v.type !== 'stream') { out.push(null); continue; }
            const groups = this._streamGroups(v);
            const last = v.val.entries.length ? v.val.entries[v.val.entries.length - 1].id : '0-0';
            out.push([key, 'length', v.val.entries.length, 'last-entry', last, 'groups', Object.keys(groups).length]);
          }
          return out;
        }
        if (sub === 'STREAM') {
          const v = this._streamValue(args[1]);
          if (!v) throw new Error('ERR The stream does not exist');
          const groups = this._streamGroups(v);
          const last = v.val.entries.length ? v.val.entries[v.val.entries.length - 1].id : '0-0';
          return ['length', v.val.entries.length, 'last-entry', last, 'groups', Object.keys(groups).length];
        }
        if (sub === 'GROUPS') {
          const v = this._streamValue(args[1]);
          if (!v) return [];
          const groups = this._streamGroups(v);
          return Object.entries(groups).map(([name, g]) =>
            ['name', name, 'last-delivered-id', g.lastId, 'consumers', Object.keys(g.consumers).length, 'pending', Object.keys(g.pending).length]);
        }
        if (sub === 'CONSUMERS') {
          const v = this._streamValue(args[1]);
          const g = v ? this._streamGroups(v)[args[2]] : null;
          if (!g) return [];
          return Object.entries(g.consumers).map(([name, c]) => ['name', name, 'pending', Object.keys(c.pending).length]);
        }
        throw new Error('ERR Unknown XINFO subcommand');
      }
      case 'XSETID': {
        const v = this._streamValue(args[0]);
        if (!v) throw new Error('ERR The stream does not exist');
        const [ms, seq] = parseStreamId(args[1]);
        v.val.lastMs = ms;
        v.val.lastSeq = seq;
        this.db.set(args[0], v);
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'DUMP': {
        const v = this._get(args[0]);
        if (!v) return null;
        return JSON.stringify({ t: v.type, v: v.val, ttl: v.ttl });
      }
      case 'RESTORE': {
        const key = args[0];
        const ttlMs = parseRedisInt(args[1]);
        let payload;
        try { payload = JSON.parse(args[2]); } catch { throw new Error('ERR DUMP payload version or checksum do not match'); }
        const existing = this._get(key);
        const replace = args.slice(3).some(x => String(x).toUpperCase() === 'REPLACE');
        if (existing && !replace) throw new Error('ERR BUSYKEY Target key name already exists.');
        if (!payload || !payload.t) throw new Error('ERR DUMP payload version or checksum do not match');
        // audit21 S7-12：类型标签必须在白名单内，拒绝任意类型注入（与 DUMP 往返一致）。
        const ALLOWED_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'bitmap', 'hll', 'geo'];
        if (!ALLOWED_TYPES.includes(payload.t)) throw new Error('ERR DUMP payload version or checksum do not match');
        this.db.set(key, { type: payload.t, val: payload.v, ttl: ttlMs > 0 ? Date.now() + ttlMs : (payload.ttl || null) });
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'COPY': {
        const src = args[0], dst = args[1];
        let targetDb = this.selected, replace = false;
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'DB') targetDb = parseRedisInt(args[++i]);
          else if (opt === 'REPLACE') replace = true;
          else throw new Error('ERR syntax error');
        }
        // audit21 S7-05：目标库索引必须在范围内（对齐 MOVE 口径）。
        if (targetDb < 0 || targetDb >= this.databaseCount) throw new Error('ERR DB index is out of range');
        const v = this._dbGet(this.selected, src);
        if (!v) return 0;
        const existing = this._dbGet(targetDb, dst);
        if (existing && !replace) return 0;
        this._dbSet(targetDb, dst, { type: v.type, val: v.val, ttl: v.ttl });
        this._scheduleSnapshot();
        return 1;
      }
      case 'MOVE': {
        const targetDb = parseRedisInt(args[1]);
        if (targetDb < 0 || targetDb >= this.databaseCount) throw new Error('ERR DB index is out of range');
        const v = this._dbGet(this.selected, args[0]);
        if (!v) return 0;
        if (this._dbGet(targetDb, args[0])) return 0;
        this._dbSet(targetDb, args[0], { type: v.type, val: v.val, ttl: v.ttl });
        this._dbDelete(this.selected, args[0]);
        this._scheduleSnapshot();
        return 1;
      }
      case 'SORT': {
        const v = this._get(args[0]);
        if (!v) return [];
        let alpha = false, desc = false, offset = 0, count = Infinity;
        let byPattern = null;
        const getPatterns = [];
        for (let i = 1; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if (opt === 'ALPHA') alpha = true;
          else if (opt === 'DESC') desc = true;
          else if (opt === 'ASC') desc = false;
          else if (opt === 'LIMIT') { offset = parseRedisInt(args[++i]); count = parseRedisInt(args[++i]); }
          else if (opt === 'BY') byPattern = String(args[++i]);
          else if (opt === 'GET') getPatterns.push(String(args[++i]));
          else throw new Error('ERR syntax error');
        }
        let base = [];
        if (v.type === 'list') base = [...v.val];
        else if (v.type === 'set') base = [...v.val];
        else if (v.type === 'zset') base = Object.keys(v.val);
        else throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        // A22-S7-07：BY 按外部键 weight_<member> 取值作为排序权重；GET 回外部键值而非元素本身
        const extKey = (pattern, member) => pattern.includes('*') ? pattern.replace('*', member) : pattern;
        const extVal = (pattern, member) => {
          const ev = this._get(extKey(pattern, member));
          return ev ? ev.val : null;
        };
        if (byPattern) {
          base.sort((a, b) => {
            const wa = extVal(byPattern, a), wb = extVal(byPattern, b);
            if (alpha) {
              const sa = wa == null ? a : String(wa), sb = wb == null ? b : String(wb);
              return sa < sb ? -1 : sa > sb ? 1 : (a < b ? -1 : a > b ? 1 : 0);
            }
            const na = wa == null ? Number(a) : Number(wa);
            const nb = wb == null ? Number(b) : Number(wb);
            return (na - nb) || (a < b ? -1 : a > b ? 1 : 0);
          });
        } else if (alpha) {
          base.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        } else {
          base.sort((a, b) => Number(a) - Number(b));
        }
        if (desc) base.reverse();
        base = base.slice(offset, offset + count);
        if (getPatterns.length) {
          const out = [];
          for (const m of base) {
            for (const p of getPatterns) {
              out.push(p === '#' ? m : extVal(p, m));
            }
          }
          return out;
        }
        return base;
      }
      case 'RANDOMKEY': {
        const keys = [...this.db.keys()].filter(k => this._get(k));
        return keys.length ? keys[Math.floor(Math.random() * keys.length)] : null;
      }
      case 'TIME': {
        const now = Date.now();
        return [String(Math.floor(now / 1000)), String((now % 1000) * 1000)];
      }
      case 'LASTSAVE': return this._lastSave;
      case 'PUBSUB': {
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'CHANNELS') {
          let match = '*';
          if (args[1] != null) match = String(args[1]);
          const re = globToRegex(match);
          return [...this._subs.keys()].filter(ch => re.test(ch));
        }
        if (sub === 'NUMSUB') {
          const out = [];
          for (const ch of args.slice(1)) out.push(ch, this._subs.get(ch) ? this._subs.get(ch).size : 0);
          return out;
        }
        if (sub === 'NUMPAT') return this._psubs.size;
        throw new Error('ERR Unknown PUBSUB subcommand');
      }
      case 'PUBLISH': {
        const channel = args[0], message = args[1];
        let receivers = 0;
        for (const [ch, set] of this._subs) {
          if (ch !== channel) continue;
          for (const s of set) {
            try { this._send(s, ['message', ch, message]); receivers++; }
            catch { set.delete(s); }
          }
        }
        for (const [pat, set] of this._psubs) {
          if (!globToRegex(pat).test(channel)) continue;
          for (const s of set) {
            try { this._send(s, ['pmessage', pat, channel, message]); receivers++; }
            catch { set.delete(s); }
          }
        }
        return receivers;
      }
      case 'SCRIPT': {
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'LOAD') {
          const sha = crypto.createHash('sha1').update(String(args[1])).digest('hex');
          this._scripts.set(sha, String(args[1]));
          return sha;
        }
        if (sub === 'EXISTS') return args.slice(1).map(sha => this._scripts.has(String(sha)) ? 1 : 0);
        if (sub === 'FLUSH') { this._scripts.clear(); return 'OK'; }
        throw new Error('ERR Unknown SCRIPT subcommand or wrong number of arguments');
      }
      case 'EVAL': {
        // 本构建未内置 Lua 引擎：仍按标准口径登记脚本 SHA 缓存，再返回明确错误
        const sha = crypto.createHash('sha1').update(String(args[0])).digest('hex');
        this._scripts.set(sha, String(args[0]));
        throw new Error('ERR Lua scripting is not supported in this build');
      }
      case 'EVALSHA': {
        const sha = String(args[0]);
        if (!this._scripts.has(sha)) throw new Error('NOSCRIPT No matching script. Please use EVAL.');
        throw new Error('ERR Lua scripting is not supported in this build');
      }
      case 'ROLE': return ['master', 0, []];
      case 'ACL': {
        // A22-S7-16：ACL 命令族兼容回复。WHOAMI 回当前用户名；LIST/GETUSER 回规则描述；
        // SETUSER/DELUSER/CAT 为占位兼容实现（单用户内存态）。
        const sub = String(args[0] || '').toUpperCase();
        const user = args[1] || 'default';
        if (sub === 'WHOAMI') return this._authUsers.get(socket) || 'default';
        if (sub === 'LIST') return ['user default on nopass ~* &* +@all'];
        if (sub === 'GETUSER') {
          return ['user', user, 'flags', ['on', 'nopass'], 'passwords', [], 'commands', '+@all', 'keys', ['~*'], 'channels', ['&*']];
        }
        if (sub === 'SETUSER') return 'OK';
        if (sub === 'DELUSER') return 0;
        if (sub === 'CAT') return [];
        throw new Error('ERR Unknown subcommand or wrong number of arguments for ACL');
      }
      case 'QUIT': return 'OK';
      default: throw new Error(`ERR unknown command '${rawCmd || cmd}'`);
    }
  }

  /* ---------- RESP protocol ---------- */
  listen(cb) {
    this.server = net.createServer((socket) => this._handleSocket(socket));
    this.server.on('error', (err) => {
      if (this.onError) this.onError(err);
      else if (cb) cb(err);
    });
    this.server.listen(this.port, this.host, cb ? () => cb() : undefined);
    return this;
  }

  get address() {
    return this.server ? this.server.address() : null;
  }

  /** 供多协议嗅探复用：把 socket 交给 Redis 处理，可携带已缓冲的首包 */
  _handleSocket(socket, existing = '') {
    // 刻意不 setEncoding('utf8')：RESP 的 $N 是**字节**长度，
    // 转成字符串再按字符切片会把多字节 UTF-8（中文等）截断。
    let buf = Buffer.isBuffer(existing) ? existing : Buffer.from(String(existing || ''), 'utf8');
    this._authedSockets.set(socket, false);
    this._clients.add(socket);
      socket.on('close', () => { this._unsubscribeSocket(socket); this._dropPendingWaits(socket); this._clients.delete(socket); });

    const drain = () => {
      for (;;) {
        let msg;
        try {
          msg = this._parse(buf);
        } catch (e) {
          // 协议错误：帧边界已失步。标准 Redis 行为是回复错误后断开连接；
          // 此前清空缓冲却保持连接存活，同一 TCP 段内后续已排队的合法命令被静默丢弃。
          this._send(socket, (e instanceof Error) ? e : new Error('ERR Protocol error'));
          socket.destroy();
          return;
        }
        if (!msg) break;
        buf = buf.slice(msg.consumed);
        if (msg.ignore) continue;
        this._handle(socket, msg.cmd, msg.args, msg.rawCmd);
      }
    };

    socket.on('data', (chunk) => {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length + next.length > this.maxBufferSize) {
        try { this._send(socket, new Error('ERR Protocol error: request buffer limit exceeded')); } catch (_) {}
        socket.destroy();
        return;
      }
      buf = Buffer.concat([buf, next]);
      drain();
    });
    socket.on('error', () => {});
    drain();
  }

  /**
   * 解析一条 RESP2 请求，返回 { consumed, cmd, args } 或 null（数据不完整）。
   * buf 是 Buffer —— 所有长度计算都按**字节**进行。
   */
  _parse(buf) {
    if (!buf || buf.length === 0) return null;
    const crlf = (from) => buf.indexOf('\r\n', from, 'utf8');

    // 非 '*' 开头：inline 命令（telnet / nc 手工输入）
    if (buf[0] !== 0x2a) {
      const i = crlf(0);
      if (i < 0) {
        if (buf.length > this.maxInlineLength) throw new Error('ERR Protocol error: too big inline request');
        return null;
      }
      if (i > this.maxInlineLength) throw new Error('ERR Protocol error: too big inline request');
      const line = buf.slice(0, i).toString('utf8').trim();
      if (!line) return { consumed: i + 2, ignore: true };
      const parts = parseInlineLine(line);
      // 之前这里返回的是数组（cmd.map(...)），导致 switch(cmd) 永远匹配不上，
      // inline 输入一律被当成 unknown command。必须是字符串。
      const rawCmd = parts[0];   // #573：保留原始令牌大小写供 unknown command 回显
      const cmd = rawCmd.toUpperCase();
      return { consumed: i + 2, cmd, rawCmd, args: parts.slice(1) };
    }

    const i = crlf(0);
    if (i < 0) return null;
    const n = parseInt(buf.slice(1, i).toString('utf8'), 10);
    if (isNaN(n)) throw new Error('ERR Protocol error: invalid multibulk length');
    if (n > this.maxMultiBulkLength) throw new Error('ERR Protocol error: invalid multibulk length');
    // *0（空命令）与 *-1（null 数组）此前会走到 parts[0].toUpperCase() 崩溃
    if (n <= 0) return { consumed: i + 2, ignore: true };

    let off = i + 2;
    const parts = [];
    for (let k = 0; k < n; k++) {
      if (buf.length <= off) return null;
      if (buf[off] !== 0x24) throw new Error('ERR Protocol error: expected bulk string');   // '$'
      const j = crlf(off);
      if (j < 0) return null;
      const len = parseInt(buf.slice(off + 1, j).toString('utf8'), 10);
      if (isNaN(len)) throw new Error('ERR Protocol error: invalid bulk length');
      if (len > this.maxBulkLength) throw new Error('ERR Protocol error: invalid bulk length');
      const start = j + 2;
      if (len === -1) { parts.push(null); off = start; continue; }   // $-1 null bulk
      if (len < -1) throw new Error('ERR Protocol error: invalid bulk length');
      if (buf.length < start + len + 2) return null;                 // 按字节判断
      // #225：非法 UTF-8 字节用 latin1 保真，合法文本仍保持字符串
      parts.push(decodeBulk(buf.slice(start, start + len)));
      off = start + len + 2;
    }
    const rawCmd = String(parts[0] || '');   // #573：保留原始令牌大小写
    const cmd = rawCmd.toUpperCase();
    return { consumed: off, cmd, rawCmd, args: parts.slice(1) };
  }

  _handle(socket, cmd, args, rawCmd) {
    const idx = this._selected.get(socket) === undefined ? 0 : this._selected.get(socket);
    const prevDb = this.db;
    const prevSelected = this.selected;
    // execute() 是同步的，这里按连接私有库号临时切换 this.db / this.selected，
    // 避免跨连接 SELECT 互相污染全局当前库号（INFO keyspace 据此报库号）。
    this.db = this._versionedDb(idx) || this._versionedDb(0);
    this.selected = idx;
    try {
      try { if (this.onQuery) this.onQuery(cmd, args); } catch (_) { /* 日志回调异常不得回包给客户端 */ }
      const authRequired = this.password || this.auth || (this.gateDefaultAuth && !this.noAuth);
      if (authRequired) {
        if (cmd === 'AUTH') {
          try {
            this.execute('AUTH', args, rawCmd);
            this._authedSockets.set(socket, true);
            socket.write('+OK\r\n');
          } catch (e) {
            this._send(socket, e);
          }
          return;
        }
        if (cmd === 'HELLO') {
          // audit21 S7-01：HELLO 是握手命令，未认证也可执行（NOPROTO/RESP2 协商）；
          // 但只有已认证或载荷携带有效 AUTH 时才置位已认证，不得仅凭握手绕过闸门。
          const already = this._authedSockets.get(socket);
          const hasAuth = args.indexOf('AUTH') >= 0;
          try {
            const r = this.execute('HELLO', args, rawCmd, socket);
            if (already || hasAuth) this._authedSockets.set(socket, true);
            this._send(socket, r);
          } catch (e) {
            this._send(socket, e);
          }
          return;
        }
        // QUIT / CLIENT 在认证前放行：QUIT 按文档 FAQ 豁免；CLIENT 是客户端握手命令。
        if (cmd !== 'QUIT' && cmd !== 'CLIENT' && !this._authedSockets.get(socket)) {
          return this._send(socket, new Error('NOAUTH Authentication required.'));
        }
      }
      // A22-S7-17：订阅模式连接状态锁：模式内只允许 (P)SUBSCRIBE/(P)UNSUBSCRIBE/PING/QUIT
      if (this._pubSubMode.has(socket) && !['SUBSCRIBE', 'PSUBSCRIBE', 'UNSUBSCRIBE', 'PUNSUBSCRIBE', 'PING', 'QUIT'].includes(cmd)) {
        this._send(socket, new Error('ERR Only (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING / QUIT allowed in this context'));
        return;
      }
      // audit20 S7-06：PubSub 订阅命令（逐频道回订阅确认帧）
      if (cmd === 'SUBSCRIBE' || cmd === 'PSUBSCRIBE' || cmd === 'UNSUBSCRIBE' || cmd === 'PUNSUBSCRIBE') {
        this._handleSubscription(socket, cmd, args);
        return;
      }
      // audit20 S7-15：阻塞弹出（BLPOP/BRPOP），异步回包
      if (cmd === 'BLPOP' || cmd === 'BRPOP') {
        try { this._blockingPop(socket, cmd, args); }
        catch (e) { this._send(socket, e); }
        return;
      }
      // A22-S7-08：XREAD BLOCK 阻塞读，超时/新条目后异步回包
      if (cmd === 'XREAD') {
        try {
          const plan = this._xreadPlan(args);
          const out = this._xreadScan(plan);
          if (out.length || plan.blockMs == null) { this._send(socket, out.length ? out : null); return; }
          this._xreadBlocking(socket, plan);
        } catch (e) { this._send(socket, e); }
        return;
      }
      // ── 事务：MULTI 开启队列；后续命令入队回 +QUEUED；EXEC 一次性执行整批 ──
      if (cmd === 'MULTI') {
        if (this._txHas(socket)) {
          this._send(socket, new Error('ERR MULTI calls can not be nested'));
        } else {
          this._txQueue(socket);
          socket.write('+OK\r\n');
        }
        return;
      }
      if (cmd === 'EXEC') {
        if (!this._txHas(socket)) {
          this._send(socket, new Error('ERR EXEC without MULTI'));
          return;
        }
        const queue = this._txQueue(socket);
        // audit15 D-04：WATCH 乐观锁 —— 监视键在事务期间被改写则 EXEC 回 Null Array 放弃事务
        const watch = this._watchSnapshot(socket);
        let aborted = false;
        if (watch) {
          for (const [k, snap] of watch) {
            if (this._keyVersion(snap.db, k) !== snap.version) { aborted = true; break; }
          }
        }
        this._txClear(socket);
        this._watchClear(socket);
        if (aborted) {
          socket.write('*-1\r\n');
          return;
        }
        const replies = [];
        for (const q of queue) {
          let reply;
          try {
            reply = this.execute(q.cmd, q.args, q.rawCmd, socket);
            // audit20 S7-02：事务内 SELECT 成功后持久化连接私有库号，EXEC 后仍留在切换后的库
            if (socket && q.cmd === 'SELECT' && reply === 'OK') this._selected.set(socket, this.selected);
          }
          catch (e) { replies.push(e instanceof Error ? e : new Error('ERR ' + String(e))); continue; }
          replies.push(reply);
        }
        this._send(socket, replies);
        return;
      }
      if (cmd === 'DISCARD') {
        if (!this._txHas(socket)) {
          this._send(socket, new Error('ERR DISCARD without MULTI'));
        } else {
          this._txClear(socket);
          this._watchClear(socket);
          socket.write('+OK\r\n');
        }
        return;
      }
      if (cmd === 'WATCH') {
        // audit21 S7-10：事务块内禁止 WATCH/UNWATCH，与 Redis 口径一致。
        if (this._txHas(socket)) { this._send(socket, new Error('ERR WATCH inside MULTI is not allowed')); return; }
        const watch = this._watchMap(socket);
        for (const k of args) watch.set(k, { db: this.selected, version: this._keyVersion(this.selected, k) });
        socket.write('+OK\r\n');
        return;
      }
      if (cmd === 'UNWATCH') {
        if (this._txHas(socket)) { this._send(socket, new Error('ERR UNWATCH inside MULTI is not allowed')); return; }
        this._watchClear(socket);
        socket.write('+OK\r\n');
        return;
      }
      if (this._txHas(socket)) {
        // 入队期 arity 校验（官方口径：arity/格式错误入队期即拒，命令不入队、
        // 不进 EXEC 回复数组；unknown command 与运行期错误仍留到 EXEC）。
        const sig = TYPE_SIGNATURES[cmd];
        if (sig !== undefined) {
          const name = String(cmd).toLowerCase();
          const arityErr = () => new Error(`ERR wrong number of arguments for '${name}' command`);
          if (sig >= 0 && args.length < sig) { this._send(socket, arityErr()); return; }
          if (sig < 0 && args.length < -sig) { this._send(socket, arityErr()); return; }
        }
        this._txQueue(socket).push({ cmd, args, rawCmd });
        socket.write('+QUEUED\r\n');
        return;
      }
      if (cmd === 'QUIT') { socket.write('+OK\r\n'); socket.end(); return; }
      if (cmd === 'GET') {
        const r = this.execute(cmd, args, rawCmd, socket);
        if (r === null) {
          this._send(socket, null);
        } else {
          // GET 返回值必须是 bulk string，即使内容是 "OK" 或 "PONG"
          const buf = bulkToBuffer(r);
          socket.write(Buffer.concat([Buffer.from('$' + buf.length + '\r\n'), buf, Buffer.from('\r\n')]));
        }
        return;
      }
      const r = this.execute(cmd, args, rawCmd, socket);
      if (cmd === 'SELECT' && r === 'OK') this._selected.set(socket, this.selected);
      // #177：只有命令级状态回复用 simple string；数据内容（ECHO/HGET/...）一律 bulk
      // audit23 S7-09：CLIENT LIST/INFO 是多行 bulk 字符串，不能走 simple string 帧
      const clientSub = String(args[0] || '').toUpperCase();
      const simpleOk = typeof r === 'string' && SIMPLE_STRING_CMDS.has(cmd)
        && !(cmd === 'CLIENT' && (clientSub === 'LIST' || clientSub === 'INFO'));
      if (cmd === 'PING' && args.length === 0) {
        socket.write('+PONG\r\n');
      } else if (simpleOk) {
        socket.write('+' + r + '\r\n');
      } else {
        this._send(socket, r);
      }
    } catch (e) {
      this._send(socket, e);
    } finally {
      // 命令结束后恢复全局指针；SELECT 的新库号已记入连接私有 _selected，不再长期改全局。
      this.db = prevDb;
      this.selected = prevSelected;
    }
  }

  _send(socket, val) {
    const CRLF = Buffer.from('\r\n');
    const bulk = (v) => {
      const b = bulkToBuffer(v);
      return Buffer.concat([Buffer.from('$' + b.length + '\r\n', 'latin1'), b, CRLF]);
    };
    // 递归编码：EXEC 结果数组里某条命令出错时，该元素是 error 回复，
    // 整体仍是 RESP 数组；SCAN 回复是 [cursor, [keys]] 的嵌套数组。
    const encode = (v) => {
      if (v === null || v === undefined) return Buffer.from('$-1\r\n');
      if (v instanceof Error) return Buffer.from('-' + v.message + '\r\n', 'utf8');
      if (typeof v === 'bigint') {
        // #420：INT64 内但超出 JS 安全整数范围，仍按完整十进制整数回复
        return Buffer.from(':' + v + '\r\n');
      }
      if (typeof v === 'number') {
        // RESP integer reply 只能是十进制整数；小数必须走 bulk string（#67）。
        return Number.isInteger(v) ? Buffer.from(':' + v + '\r\n') : bulk(v);
      }
      if (Array.isArray(v)) {
        const parts = [Buffer.from('*' + v.length + '\r\n')];
        for (const el of v) parts.push(encode(el));
        return Buffer.concat(parts);
      }
      if (typeof v === 'string') return bulk(v);
      return Buffer.from('$-1\r\n');
    };
    socket.write(encode(val));
  }
}

function createRedisServer(opts = {}) {
  return new RedisServer(opts);
}

module.exports = { RedisServer, createRedisServer };
