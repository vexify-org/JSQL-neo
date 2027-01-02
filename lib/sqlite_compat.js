// © Vexify 2026 All Rights Reserved.
/**
 * better-sqlite3 兼容层 — 主线程
 *
 * 提供与 better-sqlite3 完全一致的同步 API：
 *   const Database = require('jsql-neo/sqlite');
 *   const db = new Database('file.db');
 *   const row = db.prepare('SELECT * FROM users WHERE id = ?').get(1);
 *
 * 底层通过 worker_threads + SharedArrayBuffer(Atomics) 同步桥调用 JSQL 引擎。
 * 每个操作：主线程 postMessage 请求 → Atomics.wait 阻塞 → worker 完成后
 * postMessage 结果 + Atomics.notify → 主线程 receiveMessageOnPort 同步取回。
 */

const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const path = require('path');

const WORKER_PATH = path.join(__dirname, 'sqlite_worker.js');

class SqliteError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SqliteError';
    this.code = code || 'SQLITE_ERROR';
  }
}

// #196：readonly 连接必须拒绝写语句
// 剥离行注释与块注释，再按分号逐条判定；只看整串首词会让前导读语句之后的
// CREATE/INSERT 写语句绕过守卫（S11-03）。
function stripSqlComments(sql) {
  return String(sql || '')
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

// PRAGMA 赋值形态（PRAGMA name = value）属于写操作；读取（PRAGMA name / PRAGMA name(arg)）不是。
function isWritePragma(sql) {
  const s = stripSqlComments(sql);
  if (!/^pragma\b/i.test(s)) return false;
  return /=/.test(s) && !/==|<=|>=|<>/.test(s);
}

function isWriteSql(sql) {
  return stripSqlComments(sql)
    .split(';')
    .map(st => st.trim())
    .filter(Boolean)
    .some(st => /^(CREATE|DROP|ALTER|INSERT|UPDATE|DELETE|REPLACE|TRUNCATE|VACUUM|REINDEX|ATTACH|DETACH)\b/i.test(st)
      || isWritePragma(st));
}

// 本兼容层可识别的 PRAGMA 名（与核心 _runPragma 分支对齐）；未知 pragma 不再静默回退 0。
const KNOWN_PRAGMAS = new Set([
  'table_info', 'table_list', 'index_list', 'index_info', 'database_list', 'user_version',
  'journal_mode', 'foreign_keys', 'synchronous', 'cache_size', 'page_size', 'encoding',
  'auto_vacuum', 'temp_store', 'locking_mode', 'application_id', 'integrity_check',
  'quick_check', 'collation_list', 'module_list', 'function_list', 'pragma_list',
  'schema_version', 'data_version', 'freelist_count', 'compile_options', 'busy_timeout',
  'threads', 'secure_delete', 'reverse_unordered_selects', 'count_changes', 'sql_trace',
  'short_column_names', 'legacy_file_format', 'analysis_limit', 'writable_schema',
]);

class Database {
  constructor(filename = ':memory:', options = {}) {
    if (filename !== null && filename !== undefined && typeof filename !== 'string') {
      throw new TypeError('The first argument must be a string or undefined');
    }
    this.name = filename || ':memory:';
    this.memory = this.name === ':memory:';
    this.readonly = !!options.readonly;
    this.open = true;
    this._options = options;
    this._unsafeMode = false;
    this._safeIntegers = !!options.safeIntegers;
    this._sab = new SharedArrayBuffer(4);
    this._ctrl = new Int32Array(this._sab);
    this._seq = 0;
    const channel = new MessageChannel();
    this._port = channel.port2;
    this._worker = new Worker(WORKER_PATH, {
      workerData: { filename: this.name, options, port: channel.port1 },
      transferList: [channel.port1],
    });
    this._sync('start', [this.name, this._options]);
  }

  _sync(op, args) {
    if (!this.open && op !== 'close') throw new SqliteError('The database connection is not open', 'SQLITE_MISUSE');
    const id = ++this._seq;
    // 预先清空控制槽，避免读到旧值
    Atomics.store(this._ctrl, 0, 0);
    this._worker.postMessage({ id, op, args, sab: this._sab });
    // 阻塞直到 worker 完成（ctrl[0] === id）
    const wait = Atomics.wait(this._ctrl, 0, 0);
    if (wait === 'not-equal') {
      // 已经完成，直接取
    } else if (wait === 'timed-out' || wait === 'not-equal') {
      // 重新等待
    }
    // 取结果（同步从端口队列读取）
    let result;
    let guard = 0;
    while (true) {
      const msg = receiveMessageOnPort(this._port);
      if (msg && msg.message && msg.message.id === id) {
        result = msg.message;
        break;
      }
      // 消息可能尚未到达（竞态），再等一次
      const w2 = Atomics.wait(this._ctrl, 0, id - 1);
      if (w2 !== 'ok' && ++guard > 1000) break;
    }
    if (!result) throw new SqliteError('Worker did not respond', 'SQLITE_INTERNAL');
    if (!result.ok) throw new SqliteError(result.error.message, result.error.code);
    return result.result;
  }

  close() {
    if (!this.open) return;
    try {
      // P3-12: close() 不等 worker 保存完——显式等待保存完成
      this._sync('close', []);
    } finally {
      this.open = false;
      this._worker.terminate();
    }
  }

  prepare(sql) {
    if (typeof sql !== 'string') throw new TypeError('The "sql" argument must be a string');
    // #329：与 exec() 对齐 —— 空串/纯空白统一视为「无语句」，不再走到 executeSQL 的参数守卫抛错。
    // 用一条恒空结果集占位，保证 all()/get() 返回 []/(undefined)、run() 报 0 变更。
    if (sql.trim() === '') sql = 'SELECT 1 WHERE 0';
    return new Statement(this, sql);
  }

  exec(sql) {
    if (typeof sql !== 'string') throw new TypeError('The "sql" argument must be a string');
    // #297：空串与纯空白统一为 no-op（better-sqlite3 语义），不再一个抛错一个返回 []
    if (sql.trim() === '') return this;
    if (this.readonly && isWriteSql(sql)) {
      throw new SqliteError('attempt to write a readonly database', 'SQLITE_READONLY');
    }
    this._sync('exec', [sql, null]);
    return this;
  }

  pragma(pragma, options = {}) {
    if (typeof pragma !== 'string') throw new TypeError('The "pragma" argument must be a string');
    const { simple } = options;
    const sql = /^\s*pragma\b/i.test(pragma) ? pragma : 'PRAGMA ' + pragma;
    const name = (pragma.replace(/^\s*pragma\b\s*/i, '').split(/[=(]/)[0] || '').trim();
    // readonly 连接上 PRAGMA 赋值属于写操作，必须拒绝
    if (this.readonly && isWritePragma(sql)) {
      throw new SqliteError('attempt to write a readonly database', 'SQLITE_READONLY');
    }
    // 未知 pragma 不应静默回退为 0，与「存在且值为 0」区分开
    // 允许 main. / schema. 前缀，比对时取最后一段
    const bareName = name.replace(/^.*\./, '').toLowerCase();
    if (bareName && !KNOWN_PRAGMAS.has(bareName)) {
      throw new SqliteError(`unknown pragma: ${name}`, 'SQLITE_ERROR');
    }
    const r = this._sync('all', [sql, null]);
    if (simple) {
      if (Array.isArray(r)) {
        const first = r.length > 0 ? r[0] : null;
        if (first && typeof first === 'object') {
          const keys = Object.keys(first);
          return keys.length === 1 ? first[keys[0]] : first;
        }
        return first;
      }
      return r;
    }
    if (!Array.isArray(r)) return [{ [name || 'value']: r }];
    if (r.length > 0 && (typeof r[0] !== 'object' || r[0] === null)) {
      return r.map(v => ({ [name || 'value']: v }));
    }
    return r;
  }

  transaction(fn) {
    if (typeof fn !== 'function') throw new TypeError('Expected a function');
    if (this._txDepth === undefined) this._txDepth = 0;
    // mode 对应 BEGIN 的锁模式修饰：DEFERRED / IMMEDIATE / EXCLUSIVE；空串为普通 BEGIN。
    const makeWrapper = (mode) => {
      const wrapped = (...params) => {
        if (!this.open) throw new SqliteError('The database connection is not open', 'SQLITE_MISUSE');
        // #265：嵌套事务用 SAVEPOINT，内层提交不能提前提交外层
        const depth = this._txDepth;
        const sp = 'sqlite_tx_' + depth;
        if (depth === 0) this.exec(mode ? 'BEGIN ' + mode : 'BEGIN');
        else this.exec('SAVEPOINT ' + sp);
        this._txDepth = depth + 1;
        try {
          const result = fn.apply(this, params);
          if (result && typeof result.then === 'function') {
            if (depth === 0) this.exec('ROLLBACK');
            else { this.exec('ROLLBACK TO ' + sp); this.exec('RELEASE ' + sp); }
            this._txDepth = depth;
            throw new SqliteError('Transaction functions cannot be asynchronous', 'SQLITE_MISUSE');
          }
          if (depth === 0) this.exec('COMMIT');
          else this.exec('RELEASE ' + sp);
          this._txDepth = depth;
          return result;
        } catch (err) {
          try {
            if (depth === 0) this.exec('ROLLBACK');
            else { this.exec('ROLLBACK TO ' + sp); this.exec('RELEASE ' + sp); }
          } catch (e) {}
          this._txDepth = depth;
          throw err;
        }
      };
      wrapped.deferred = () => makeWrapper('DEFERRED');
      wrapped.immediate = () => makeWrapper('IMMEDIATE');
      wrapped.exclusive = () => makeWrapper('EXCLUSIVE');
      wrapped.default = () => makeWrapper('');
      wrapped._beginMode = mode;
      return wrapped;
    };
    return makeWrapper('');
  }

  function(name, options, fn) {
    if (typeof options === 'function') { fn = options; options = {}; }
    if (typeof fn !== 'function') throw new TypeError('Expected a function');
    const fnStr = fn.toString();
    if (/\[native code\]/.test(fnStr)) {
      throw new SqliteError(`Cannot register native function '${name}'. Only source-available functions work over the worker bridge.`, 'SQLITE_FEATURE_NOT_SUPPORTED');
    }
    this._sync('registerFunction', [name, fnStr, !!(options && options.deterministic)]);
    return this;
  }

  aggregate(name, options, factory) {
    if (typeof options === 'function') { factory = options; options = {}; }
    if (typeof options === 'object' && options !== null && factory === undefined) { factory = options; options = {}; }
    if (typeof factory !== 'function' && (typeof factory !== 'object' || factory === null)) {
      throw new TypeError('Expected a function or aggregate object');
    }
    // 单函数形式: (values) => result；对象形式: { start, step, result }
    let specStr;
    if (typeof factory === 'function') {
      specStr = factory.toString();
      if (/\[native code\]/.test(specStr)) {
        throw new SqliteError(`Cannot register native aggregate '${name}'`, 'SQLITE_FEATURE_NOT_SUPPORTED');
      }
    } else {
      // 对象形式聚合契约：step / result 必须是可调用函数；缺失或非函数时注册期即报错，
      // 不得编成空规格下发给 worker 静默回退。
      if (typeof factory.step !== 'function' || typeof factory.result !== 'function') {
        throw new TypeError("Invalid aggregate spec: 'step' and 'result' must be functions");
      }
      const parts = [];
      for (const key of ['start', 'step', 'result']) {
        const f = factory[key];
        if (typeof f === 'function') parts.push(`${key}: ${f.toString()}`);
      }
      specStr = '{ ' + parts.join(', ') + ' }';
    }
    this._sync('registerAggregate', [name, specStr, !!(options && options.deterministic)]);
    return this;
  }

  clearFunctions() {
    this._sync('clearFunctions', []);
    return this;
  }

  clearAggregates() {
    this._sync('clearAggregates', []);
    return this;
  }

  table(name, options, fn) {
    throw new SqliteError('db.table() is not supported by the worker bridge', 'SQLITE_FEATURE_NOT_SUPPORTED');
  }
  serialize() {
    return Buffer.from(this._sync('serialize', []));
  }

  deserialize(buffer) {
    const buf = Buffer.from(buffer);
    this._sync('deserialize', [buf]);
    return this;
  }

  loadExtension() {
    throw new SqliteError('db.loadExtension() is not supported: JSQL-NEO does not support loading native SQLite extensions', 'SQLITE_FEATURE_NOT_SUPPORTED');
  }

  backup(destination, options) {
    const dump = this._sync('backup', []);
    // 目标可以是文件名，也可以是另一个已打开的 Database 实例（S11-10）。
    const ownsTarget = !(destination instanceof Database);
    const target = ownsTarget ? new Database(destination, {}) : destination;
    try {
      target.deserialize(dump);
      // better-sqlite3 Backup 句柄形状：step(n)/finish() + remainingPages/totalPages/idle。
      // 本兼容层一次性整库拷贝，没有分页增量，step/finish 为幂等收口操作。
      const handle = {
        totalPages: 1,
        remainingPages: 0,
        idle: true,
        _finished: false,
        step() {
          if (!this._finished) { this._finished = true; this.idle = true; }
          return this.idle;
        },
        finish() {
          this._finished = true;
          this.idle = true;
        },
      };
      return Promise.resolve(handle);
    } catch (e) {
      if (ownsTarget) target.close();
      throw e;
    }
  }

  unsafeMode() {
    this._unsafeMode = true;
    return this;
  }

  get defaultSafeIntegers() { return this._safeIntegers; }
  set defaultSafeIntegers(v) { this._safeIntegers = !!v; }

  get db() { return this; }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Database { name: '${this.name}', open: ${this.open} }`;
  }
}

class Statement {
  constructor(database, sql) {
    this.database = database;
    this._src = sql;
    this._params = [];
    this._rawMode = false;
    this._pluck = false;
    this._safeIntegers = false;
    const trimmed = sql.trim().toLowerCase();
    this._type = trimmed.startsWith('select') || trimmed.startsWith('pragma') || trimmed.startsWith('with') ? 'select'
      : trimmed.startsWith('insert') ? 'insert'
      : trimmed.startsWith('update') ? 'update'
      : trimmed.startsWith('delete') ? 'delete'
      : trimmed.startsWith('create') || trimmed.startsWith('drop') || trimmed.startsWith('alter') ? 'ddl'
      : 'other';
    this._reader = this._type === 'select' || /^\s*(select|pragma|with)\b/i.test(sql);
    this._tableName = null;
  }

  get reader() { return this._reader; }
  get safeIntegers() { return this._safeIntegers; }
  set safeIntegers(v) { this._safeIntegers = !!v; }
  get source() { return this._src; }

  bind(...params) {
    if (params.length === 1 && Array.isArray(params[0])) params = params[0];
    this._params = params;
    return this;
  }

  raw(enabled = true) {
    this._rawMode = !!enabled;
    return this;
  }

  pluck(enabled = true) {
    this._pluck = !!enabled;
    return this;
  }

  expand() { return this; }
  returning() { return this; }

  _call(mode, params) {
    let p = params;
    if (p === undefined || p === null) p = this._params;
    if (Array.isArray(p) && p.length === 1 && typeof p[0] === 'object' && p[0] !== null && !Array.isArray(p[0]) && !(p[0] instanceof Date) && !Buffer.isBuffer(p[0])) {
      const hasNamed = /[@:$][A-Za-z_][A-Za-z0-9_]*/.test(this.source);
      // #195：匿名 ? 不接受对象实参（对象只用于命名占位符），否则会静默绑 NULL
      if (!hasNamed && /\?/.test(this.source)) {
        throw new SqliteError('Too many parameter values were provided', 'SQLITE_RANGE');
      }
      p = hasNamed ? p[0] : p;
    } else if (!Array.isArray(p) && (typeof p !== 'object' || p === null)) {
      p = [p];
    }
    // #196 / A22-S11-02：readonly 连接上的写语句在绑定阶段直接拒绝。
    // 此前只在 run() 模式检查，get()/all()/iterate()/columns() 绕过守卫落库。
    if (this.database.readonly && isWriteSql(this.source)) {
      throw new SqliteError('attempt to write a readonly database', 'SQLITE_READONLY');
    }
    return this.database._sync(mode, [this.source, p]);
  }

  run(...params) {
    const r = this._call('run', params.length > 0 ? params : undefined);
    // worker 层返回的是 better-sqlite3 风格的 {changes, lastInsertRowid}
    // better-sqlite3 的 run() 仅返回 { changes, lastInsertRowid }；
    // 不把内部 Statement 实例挂到结果对象上，避免经 _stmt.database 反拿引擎句柄。
    return { changes: r && typeof r.changes === 'number' ? parseInt(r.changes, 10) : 0, lastInsertRowid: r && (r.lastInsertRowid !== undefined && r.lastInsertRowid !== null) ? r.lastInsertRowid : 0 };
  }

  // better-sqlite3 的 raw()/pluck() 对 get/all/iterate 一致生效
  _shapeOne(row) {
    if (row == null) return row;
    if (this._rawMode && typeof row === 'object' && !Array.isArray(row)) row = Object.values(row);
    if (this._pluck) {
      if (Array.isArray(row)) return row[0];
      if (typeof row === 'object') { const k = Object.keys(row)[0]; return k === undefined ? undefined : row[k]; }
    }
    return row;
  }

  get(...params) {
    return this._shapeOne(this._call('get', params.length > 0 ? params : undefined));
  }

  all(...params) {
    const r = this._call('all', params.length > 0 ? params : undefined);
    // #87：raw() 只是输出格式开关（对象行 → 值数组），不能重新执行 SQL。
    // 此前 .raw(true).all() 再调 _call('raw') 导致 INSERT/DELETE 重复执行（数据损坏）。
    if (this._rawMode) {
      return Array.isArray(r)
        ? r.map(row => (row && typeof row === 'object' && !Array.isArray(row)) ? Object.values(row) : row)
        : r;
    }
    if (this._pluck) {
      const cols = r && r.length > 0 ? Object.keys(r[0]) : [];
      return cols.length > 0 ? r.map(row => row[cols[0]]) : [];
    }
    return r;
  }

  iterate(...params) {
    // A22-S11-02：readonly 连接上的写语句在构造迭代器时即拒绝（与 run/get/all/columns 同口径）；
    // 迭代器本身保持懒加载，仅在首次 next() 时拉取结果集。
    if (this.database.readonly && isWriteSql(this.source)) {
      throw new SqliteError('attempt to write a readonly database', 'SQLITE_READONLY');
    }
    // 懒加载：迭代器首次 next() 才拉取结果集，构造期不物化全量；worker 桥为批量协议，
    // 拿到的一批行仍在内存中缓冲（逐行流式拉取需底层游标支持，当前桥不提供）。
    const stmt = this;
    const args = params.length > 0 ? params : undefined;
    let rows = null;
    let i = 0;
    const ensure = () => {
      if (rows !== null) return;
      const r = stmt._call('all', args);
      let shaped = Array.isArray(r) ? r : (r == null ? [] : [r]);
      if (stmt._rawMode) {
        shaped = shaped.map(row => (row && typeof row === 'object' && !Array.isArray(row)) ? Object.values(row) : row);
      }
      if (stmt._pluck) {
        const cols = shaped.length > 0 && shaped[0] && typeof shaped[0] === 'object' && !Array.isArray(shaped[0])
          ? Object.keys(shaped[0]) : [];
        shaped = cols.length > 0 ? shaped.map(row => row[cols[0]]) : [];
      }
      rows = shaped;
    };
    const it = {
      next: () => {
        ensure();
        return i < rows.length ? { value: rows[i++], done: false } : { value: undefined, done: true };
      },
      [Symbol.iterator]: () => it,
    };
    return it;
  }

  columns() {
    return this._call('columns', []);
  }
}

module.exports = Database;
module.exports.default = Database;
module.exports.Database = Database;
module.exports.SqliteError = SqliteError;
