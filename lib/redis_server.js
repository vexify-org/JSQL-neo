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
  SCAN: 1, HELLO: -1, CLIENT: -1,
  // audit17 U6-06：客户端/GUI 握手与管理命令兼容（HELLO/CLIENT 由 #804 覆盖）
  CONFIG: -2, COMMAND: -1, ROLE: 0,
};

// #177：这些命令的成功回复是 RESP simple string；其余字符串结果一律走 bulk。
const SIMPLE_STRING_CMDS = new Set(['SET', 'MSET', 'SELECT', 'AUTH', 'FLUSHALL', 'FLUSHDB', 'TYPE', 'HELLO', 'CLIENT', 'RENAME', 'RENAMENX']);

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
  execute(cmd, args, rawCmd) {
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
        return 'OK';
      }
      case 'HELLO': {
        // RESP3 握手：`HELLO <proto> [AUTH <user> <pw> | AUTH <pw>]`。
        // 本服务只讲 RESP2；请求 RESP3 时回 NOPROTO，客户端据此降级回 RESP2。
        const authIdx = args.indexOf('AUTH');
        if (authIdx >= 0) this._checkAuthArgs(args.slice(authIdx + 1));
        if (args[0] && String(args[0]) === '3') {
          throw new Error('NOPROTO sorry, this protocol version is not supported');
        }
        return 'OK';
      }
      case 'CLIENT': {
        // 握手/管理类子命令（SETINFO/SETNAME/GETNAME/...）先回兼容占位，避免客户端握手报错。
        return 'OK';
      }
      case 'SELECT': {
        if (!/^\d+$/.test(args[0])) throw new Error(`ERR invalid DB index`);
        const idx = parseInt(args[0], 10);
        if (idx >= this.databaseCount) throw new Error('ERR DB index is out of range');
        this.selected = idx;
        this.db = this._versionedDb(idx);
        return 'OK';
      }
      case 'SET': {
        const key = args[0];
        const val = args[1];
        // Parse optional arguments: EX seconds | PX milliseconds | NX | XX | KEEPTTL
        let ttl = null;
        let nx = false, xx = false, keepTtl = false;
        const seen = new Set();
        for (let i = 2; i < args.length; i++) {
          const opt = String(args[i]).toUpperCase();
          if ((opt === 'EX' || opt === 'PX' || opt === 'NX' || opt === 'XX' || opt === 'KEEPTTL') && seen.has(opt)) {
            throw new Error('ERR syntax error');
          }
          // #286：EX 与 PX 互斥；#494：KEEPTTL 与 EX/PX 互斥
          if ((opt === 'EX' && (seen.has('PX') || seen.has('KEEPTTL'))) ||
              (opt === 'PX' && (seen.has('EX') || seen.has('KEEPTTL'))) ||
              (opt === 'KEEPTTL' && (seen.has('EX') || seen.has('PX')))) {
            throw new Error('ERR syntax error');
          }
          seen.add(opt);
          if (opt === 'EX') {
            const raw = String(args[++i]).trim();
            if (!/^[+-]?\d+$/.test(raw)) throw new Error("ERR invalid expire time in 'set' command");
            const secs = Number(raw);
            if (secs <= 0) throw new Error("ERR invalid expire time in 'set' command");
            ttl = Date.now() + secs * 1000;
          } else if (opt === 'PX') {
            const raw = String(args[++i]).trim();
            if (!/^[+-]?\d+$/.test(raw)) throw new Error("ERR invalid expire time in 'set' command");
            const ms = Number(raw);
            if (ms <= 0) throw new Error("ERR invalid expire time in 'set' command");
            ttl = Date.now() + ms;
          } else if (opt === 'NX') {
            nx = true;
          } else if (opt === 'XX') {
            xx = true;
          } else if (opt === 'KEEPTTL') {
            keepTtl = true;
          } else {
            throw new Error('ERR syntax error');
          }
        }
        if (nx && xx) throw new Error('ERR syntax error');
        const prev = this._get(key);
        if (nx && prev) return null;
        if (xx && !prev) return null;
        // 对既有 hash/list/set/zset 键写标量必须直接报 WRONGTYPE，
        // 不得静默把集合结构原地覆盖成 string（与 GET/APPEND/STRLEN/INCR 守卫口径一致）。
        if (prev && prev.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        this.db.set(key, { type: 'string', val, ttl: keepTtl ? (prev ? prev.ttl : null) : ttl });
        this._scheduleSnapshot();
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
        this.db.set(args[0], { type: 'string', val: out.toString('utf8'), ttl: v ? v.ttl : null });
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
        return v ? v.type : 'none';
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
        const h = v ? { ...v.val } : {};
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
        return v.val[args[1]] === undefined ? null : v.val[args[1]];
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
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
        this._scheduleSnapshot();
        return n;
      }
      case 'HEXISTS': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        return (v && v.val[args[1]] !== undefined) ? 1 : 0;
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
        const h = v ? { ...v.val } : {};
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
        if (v.val.length === 0) this.db.delete(args[0]);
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
        if (out.length === 0) this.db.delete(args[0]);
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
        if (Object.keys(v.val).length === 0) this.db.delete(args[0]);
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
        return list.length;
      }
      case 'HSETNX': {
        const v = this._get(args[0]);
        if (v && v.type !== 'hash') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        if (v && Object.prototype.hasOwnProperty.call(v.val, args[1])) return 0;
        const h = v ? { ...v.val } : {};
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
        for (let i = 0; i < rest.length; i += 2) {
          const existing = this._get(rest[i]);
          if (existing && existing.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          this.db.set(rest[i], { type: 'string', val: rest[i + 1], ttl: null });
        }
        this._scheduleSnapshot();
        return 'OK';
      }
      case 'MSETNX': {
        if (args.length % 2 !== 0) throw new Error("ERR wrong number of arguments for 'msetnx' command");
        for (let i = 0; i < args.length; i += 2) {
          const existing = this._get(args[i]);
          if (existing) {
            if (existing.type !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
            return 0;
          }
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
        for (const map of this._dbs.values()) map.clear();
        this._scheduleSnapshot();
        return 'OK';
      case 'FLUSHDB':
        this.db.clear();
        this._scheduleSnapshot();
        return 'OK';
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
          for (const pat of patterns) {
            const re = globToRegex(pat);
            for (const [k, v] of Object.entries(cfg)) {
              if (re.test(k)) out.push(k, v);
            }
          }
          return out;
        }
        if (sub === 'SET') {
          if (args.length < 3) throw new Error("ERR wrong number of arguments for 'config|set' command");
          if (!this._configOverrides) this._configOverrides = {};
          for (let i = 1; i + 1 < args.length; i += 2) this._configOverrides[String(args[i]).toLowerCase()] = String(args[i + 1]);
          return 'OK';
        }
        if (sub === 'RESETSTAT' || sub === 'REWRITE') return 'OK';
        throw new Error(`ERR unknown subcommand '${args[0] || ''}'`);
      }
      case 'COMMAND': {
        // audit17 U6-06：COMMAND / COMMAND COUNT / COMMAND DOCS 等管理查询占位回复
        const sub = String(args[0] || '').toUpperCase();
        if (sub === 'COUNT') return Object.keys(TYPE_SIGNATURES).length;
        if (sub === 'DOCS') return [];
        if (sub === 'INFO') return args.slice(1).map(() => null);
        return Object.keys(TYPE_SIGNATURES).map(n => [n.toLowerCase(), TYPE_SIGNATURES[n]]);
      }
      case 'ROLE': return ['master', 0, []];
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
    socket.on('close', () => this._clients.delete(socket));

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
          try {
            this.execute('HELLO', args, rawCmd);
            this._authedSockets.set(socket, true);
            this._send(socket, 'OK');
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
          try { replies.push(this.execute(q.cmd, q.args, q.rawCmd)); }
          catch (e) { replies.push(e instanceof Error ? e : new Error('ERR ' + String(e))); }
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
        const watch = this._watchMap(socket);
        for (const k of args) watch.set(k, { db: this.selected, version: this._keyVersion(this.selected, k) });
        socket.write('+OK\r\n');
        return;
      }
      if (cmd === 'UNWATCH') {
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
        const r = this.execute(cmd, args);
        if (r === null) {
          this._send(socket, null);
        } else {
          // GET 返回值必须是 bulk string，即使内容是 "OK" 或 "PONG"
          const buf = bulkToBuffer(r);
          socket.write(Buffer.concat([Buffer.from('$' + buf.length + '\r\n'), buf, Buffer.from('\r\n')]));
        }
        return;
      }
      const r = this.execute(cmd, args, rawCmd);
      if (cmd === 'SELECT' && r === 'OK') this._selected.set(socket, this.selected);
      // #177：只有命令级状态回复用 simple string；数据内容（ECHO/HGET/...）一律 bulk
      if (cmd === 'PING' && args.length === 0) {
        socket.write('+PONG\r\n');
      } else if (typeof r === 'string' && SIMPLE_STRING_CMDS.has(cmd)) {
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
