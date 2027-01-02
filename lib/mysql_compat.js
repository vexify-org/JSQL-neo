// © Vexify 2026 All Rights Reserved.
/**
 * MySQL API 兼容层 — createConnection / createPool / query
 * 底层用 JSQL SQL 执行器，接口形状对齐 mysql / mysql2 包。
 */

const { executeSQL, applyParams, escapeValue, escapeId } = require('./sql');
const Database = require('./database');
const EventEmitter = require('events');
const { Readable } = require('stream');

function isQueryResult(r) {
  return !!r && typeof r === 'object' && Array.isArray(r.rows) && Array.isArray(r.columns);
}

// audit20 S4-14：未注入 engine / filename / database 时，按配置名复用同一内嵌内存库，
// 裸 Connection 与 Pool 之间共享同一数据集（此前每个连接各起独立 :memory: 库，互不可见）。
const _sharedEngines = new Map();
function _sharedDefaultEngine(key) {
  const k = key || 'default';
  let eng = _sharedEngines.get(k);
  if (!eng) {
    eng = new Database(':memory:');
    if (typeof eng.start === 'function') eng.start();
    _sharedEngines.set(k, eng);
  }
  return eng;
}

function _isParamObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) &&
    typeof v !== 'function' && !(typeof v === 'object' && v.sql !== undefined);
}

// #407：引擎 SQL 类型名 → MySQL 二进制协议类型码
function sqlTypeToMysqlType(t) {
  const s = String(t || '').toLowerCase();
  if (!s) return null;
  if (s.startsWith('tinyint(1)') || s === 'bool' || s === 'boolean') return 1;
  if (s === 'int' || s === 'integer' || s === 'bigint' || s === 'smallint' || s === 'mediumint') return 8;
  if (s === 'float' || s === 'double' || s === 'real' || s.startsWith('decimal')) return 5;
  if (s === 'datetime' || s === 'date' || s === 'timestamp' || s === 'time') return 12;
  if (s === 'json') return 245;
  if (s.startsWith('varchar') || s === 'text' || s === 'string') return 253;
  return null;
}

// #407：样本值兜底推断；识别 ISO 日期串与 0/1 字面量以外的真实类型
function valueToMysqlType(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return 1;
  if (typeof val === 'bigint' || (typeof val === 'number' && Number.isInteger(val))) return 8;
  if (typeof val === 'number') return 5;
  if (val instanceof Date) return 12;
  if (Buffer.isBuffer(val)) return 252;
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)?$/.test(val)) return 12;
  return 253;
}

// #407：SELECT TRUE/FALSE 被引擎归一成 1/0，只能从 SQL 文本识别布尔列
function booleanColumnsFromSql(sql) {
  const set = new Set();
  if (!sql) return set;
  const m = String(sql).match(/^\s*SELECT\s+([\s\S]*?)(?:\s+FROM\b|$)/i);
  if (!m) return set;
  for (const part of m[1].split(',')) {
    const bm = part.trim().match(/^(TRUE|FALSE)\b(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?$/i);
    if (bm) set.add((bm[2] || bm[1]).toLowerCase());
  }
  return set;
}

function toResultPacket(r, table, rowsAsArray, sql) {
  if (isQueryResult(r)) {
    const columns = r.columns || [];
    const rawRows = r.rows || [];
    // #407：优先用引擎 columnTypes / SQL 布尔字面量，再采样首个非空行
    const boolCols = booleanColumnsFromSql(sql);
    const fields = columns.map((name, ci) => {
      let type = null;
      if (boolCols.has(String(name).toLowerCase())) type = 1;
      if (type === null && Array.isArray(r.columnTypes)) type = sqlTypeToMysqlType(r.columnTypes[ci]);
      if (type === null) {
        for (let i = 0; i < rawRows.length; i++) {
          const sample = valueToMysqlType(rawRows[i] && rawRows[i][ci]);
          if (sample !== null) { type = sample; break; }
        }
      }
      if (type === null) type = 253; // VAR_STRING
      return {
        name,
        table: table || '',
        type,
        length: 1024,
        flags: 0,
        charsetNr: 45,
      };
    });
    const rows = rowsAsArray
      ? rawRows
      : rawRows.map(vals => {
          const obj = {};
          columns.forEach((c, j) => { obj[c] = vals[j]; });
          return obj;
        });
    return { rows, fields };
  }
  return {
    fieldCount: 0,
    affectedRows: r && r.affectedRows !== undefined ? r.affectedRows : 0,
    insertId: r && r.autoIncrementGenerated === false ? 0 : (r && r.insertId !== undefined ? r.insertId : 0),
    serverStatus: 2,
    warningCount: 0,
    message: r ? r.type + (r.table ? ' ' + r.table : '') : '',
    protocol41: true,
    changedRows: r && r.changed !== undefined ? r.changed
      : (r && r.duplicateChanged !== undefined ? r.duplicateChanged
        : (r && r.affectedRows !== undefined ? r.affectedRows : 0)),
  };
}

class Connection extends EventEmitter {
  constructor(options = {}) {
    super();
    this.config = {
      host: options.host || 'localhost',
      port: options.port || 3306,
      user: options.user || 'root',
      password: options.password || '',
      database: options.database || null,
      multipleStatements: options.multipleStatements === true,
      namedPlaceholders: options.namedPlaceholders === true,
    };
    this.safety = options.safety !== false;
    this.allowComments = options.allowComments === true;
    this.database = options.database && typeof options.database === 'object' && !options.filename && typeof options.database.start === 'function'
      ? options.database
      : (options.engine || null);
    this.filename = options.filename || null;
    this.engine = null;
    this._ownEngine = false;
    this._connectEmitted = false;
    this.state = 'disconnected';
    this.stream = {
      destroyed: false,
      writable: true,
      destroy: () => { this.stream.destroyed = true; },
    };
    if (options.host !== undefined || options.database || options.engine || options.filename) {
      queueMicrotask(() => {
        this._getEngine().then(() => {
          // P3-8: connect 事件双触发——只在第一次连接时触发
          if (!this._connectEmitted) {
            this._connectEmitted = true;
            this.emit('connect');
          }
        }, err => {
          if (this.listenerCount('error') > 0) this.emit('error', err);
        });
      });
    }
  }

  async _getEngine() {
    if (this.engine) return this.engine;
    if (this.database && typeof this.database.start === 'function') {
      this.engine = this.database;
      await this.engine.start();
    } else if (this._pool) {
      this.engine = await this._pool._sharedEngineFor(this.config.database || 'default');
    } else if (this.filename) {
      this.engine = new Database(this.filename);
      await this.engine.start();
      this._ownEngine = true;
    } else {
      // audit20 S4-14：复用进程级共享内存库，裸连接之间互可见。
      this.engine = _sharedDefaultEngine(this.config.database);
      this._ownEngine = false;
    }
    this.state = 'connected';
    return this.engine;
  }

  connect(cb) {
    const p = this._getEngine().then(c => {
      // P3-8: connect 事件双触发——只在第一次连接时触发
      if (!this._connectEmitted) {
        this._connectEmitted = true;
        this.emit('connect');
      }
      return c;
    });
    if (cb) p.then(c => cb(null, c), err => cb(err));
    return p;
  }

  query(...args) {
    let sql, values, cb, rowsAsArray;
    if (typeof args[0] === 'object' && args[0] !== null && typeof args[0].sql === 'string') {
      sql = args[0].sql;
      rowsAsArray = args[0].rowsAsArray === true;
      values = args[0].values !== undefined ? args[0].values
        : (_isParamObject(args[1]) || Array.isArray(args[1]) ? args[1] : null);
      cb = typeof args[1] === 'function' ? args[1] : (typeof args[2] === 'function' ? args[2] : null);
    } else {
      sql = args[0];
      values = _isParamObject(args[1]) || Array.isArray(args[1]) ? args[1] : null;
      cb = typeof args[1] === 'function' ? args[1] : (typeof args[2] === 'function' ? args[2] : null);
    }
    const p = (async () => {
      const engine = await this._getEngine();
      const finalSql = applyParams(sql, values);
      const r = await executeSQL(engine, finalSql, {
        safety: this.safety,
        allowComments: this.allowComments,
        maxStatements: this.config.multipleStatements ? null : 1,
        allowStacked: this.config.multipleStatements === true,
      });
      const results = Array.isArray(r) ? r : [r];
      // #253：多语句必须返回**全部**结果集（与 mysql2 一致）。
      // 此前循环里只保留最后一个，前面的结果集被静默丢弃，
      // 且返回值形状变成带 0/1/rows/fields 的混合对象 —— 既不是单结果也不是数组。
      if (results.length > 1) {
        // mysql2 多语句：返回结果数组，每项是 [rows, fields] 或结果包
        return results.map((res) => {
            const pk = toResultPacket(res, res ? res.table : null, rowsAsArray, finalSql);
            if (isQueryResult(res)) {
                const a = [pk.rows, pk.fields];
                a.rows = pk.rows;
                a.fields = pk.fields;
                return a;
            }
            const a = [pk];
            a.rows = null;
            a.fields = null;
            return a;
        });
      }
      const last = results[results.length - 1];
      const packet = toResultPacket(last, last ? last.table : null, rowsAsArray, finalSql);
      if (isQueryResult(last)) {
        const arr = [packet.rows, packet.fields];
        arr.rows = packet.rows;
        arr.fields = packet.fields;
        return arr;
      }
      const arr = [packet];
      arr.rows = null;
      arr.fields = null;
      return arr;
    })();
    const q = new EventEmitter();
    q.setMaxListeners = EventEmitter.prototype.setMaxListeners;
    p.then(res => {
      q.emit('result', res.rows || res[0]);
      q.emit('fields', res.fields || []);
    }, err => {
      if (q.listenerCount('error') > 0) q.emit('error', err);
    });
    if (cb) {
      p.then(res => {
        if (res && res.rows && res.fields) cb(null, res.rows, res.fields);
        else if (res && res[0] && res[0].insertId !== undefined) cb(null, res[0]);
        else cb(null, res[0]);
      }, err => cb(err));
      return q;
    }
    p.setMaxListeners = q.setMaxListeners;
    return p;
  }

  execute(sql, values, cb) {
    if (typeof values === 'function') {
      cb = values;
      values = undefined;
    }
    return this.query(sql, values, cb);
  }

  // mysql2 兼容：prepare(sql) 返回带 execute/close 的预处理句柄；unprepare(statement) 释放句柄。
  prepare(sql, cb) {
    const stmtSql = String(sql || '');
    const stmt = {
      sql: stmtSql,
      execute: (values, execCb) => this.execute(stmtSql, values, execCb),
      close: () => Promise.resolve(),
    };
    const p = Promise.resolve(stmt);
    if (cb) p.then(s => cb(null, s), err => cb(err));
    return p;
  }

  unprepare(statement) {
    if (statement && typeof statement.close === 'function') {
      try { statement.close(); } catch (_) {}
    }
    return Promise.resolve();
  }

  // mysql2 兼容：queryStream(sql, values) 返回 Readable，逐行推送结果集。
  queryStream(sql, values) {
    const stream = new Readable({ objectMode: true, read() {} });
    this.query(sql, values).then((res) => {
      const rows = res && res.rows ? res.rows : (Array.isArray(res) ? res[0] : []);
      const fields = res && res.fields ? res.fields : (Array.isArray(res) ? res[1] : undefined);
      if (fields !== undefined) stream.emit('fields', fields);
      for (const row of rows || []) stream.push(row);
      stream.push(null);
    }).catch(err => stream.destroy(err));
    return stream;
  }

  // mysql2 兼容：reset() 复位会话状态（对应 COM_RESET_CONNECTION）。
  reset(cb) {
    const p = this._getEngine().then(() => {
      this._inTransaction = false;
      if (this.session) {
        this.session.lastInsertId = 0;
        this.session.rowCount = 0;
        this.session.foundRows = 0;
      }
      return true;
    });
    if (cb) p.then(() => cb(null), err => cb(err));
    return p;
  }

  // mysql2 兼容：statistics() 对应 COM_STATISTICS，返回服务端统计串。
  statistics(cb) {
    const p = this._getEngine().then(() =>
      'Uptime: 0  Threads: 1  Questions: 0  Slow queries: 0  Opens: 0  Flush tables: 1  Open tables: 0  Queries per second avg: 0.000');
    if (cb) p.then(s => cb(null, s), err => cb(err));
    return p;
  }

  // mysql2 兼容：useDatabase(db) 对应 COM_INIT_DB，切换当前库。
  useDatabase(db, cb) {
    const p = (async () => {
      this.config.database = String(db || '');
      this.engine = null; // 下次查询按新库名解析共享引擎
      await this._getEngine();
      return this.config.database;
    })();
    if (cb) p.then(d => cb(null, d), err => cb(err));
    return p;
  }

  beginTransaction(cb) {
    const p = this.query('BEGIN');
    if (cb) p.then(() => cb(null), err => cb(err));
    return p;
  }

  commit(cb) {
    const p = this.query('COMMIT');
    if (cb) p.then(() => cb(null), err => cb(err));
    return p;
  }

  rollback(cb) {
    const p = this.query('ROLLBACK');
    if (cb) p.then(() => cb(null), err => cb(err));
    return p;
  }

  ping(cb) {
    const p = this._getEngine().then(() => true);
    if (cb) p.then(ok => cb(null, ok), err => cb(err));
    return p;
  }

  release() {
    this.state = 'released';
  }

  destroy() {
    this.state = 'destroyed';
    this.stream.destroy();
    this.emit('close');
  }

  end(cb) {
    const p = (async () => {
      if (this._ownEngine && this.engine && typeof this.engine.stop === 'function') {
        await this.engine.stop();
      }
      this.state = 'closed';
      this.stream.destroy();
      this.emit('close');
    })();
    if (cb) p.then(() => cb(null), err => cb(err));
    return p;
  }

  promise() {
    return this;
  }
}

class Pool {
  constructor(options = {}) {
    this.config = options;
    this.connectionLimit = options.connectionLimit || 10;
    this.queueLimit = options.queueLimit || 0;
    this.idleTimeout = options.idleTimeout != null ? options.idleTimeout : 300000;
    this._connections = [];
    this._waiters = [];
    this._closed = false;
    this._sharedEngines = new Map();
    this._reaper = setInterval(() => this._reapIdle(), Math.max(1000, Math.floor(this.idleTimeout / 10) || 10000));
    this._reaper.unref();
  }

  async _sharedEngineFor(database) {
    const key = database || 'default';
    let engine = this._sharedEngines.get(key);
    if (!engine) {
      const filename = (this.config && this.config.filename) || null;
      engine = filename ? new Database(filename) : _sharedDefaultEngine(this.config.database || key);
      if (typeof engine.start === 'function') await engine.start();
      this._sharedEngines.set(key, engine);
    }
    return engine;
  }

  _createConnection() {
    const conn = new Connection(this.config);
    conn._pool = this;
    const origDestroy = conn.destroy.bind(conn);
    conn.destroy = () => {
      this._remove(conn);
      origDestroy();
    };
    return conn;
  }

  _remove(conn) {
    const idx = this._connections.indexOf(conn);
    if (idx !== -1) this._connections.splice(idx, 1);
  }

  _reapIdle() {
    if (this.idleTimeout <= 0) return;
    const now = Date.now();
    for (const conn of this._connections.slice()) {
      if (conn.state === 'released' && !conn._inUse && now - (conn._releasedAt || 0) > this.idleTimeout) {
        this._remove(conn);
        if (conn._ownEngine && conn.engine && typeof conn.engine.stop === 'function') {
          conn.engine.stop().catch(() => {});
        }
        conn.state = 'destroyed';
        // P3-10: _reapIdle 不唤醒等待者——移除空闲连接后唤醒等待者
        this._wakeWaiter();
      }
    }
  }

  _acquire() {
    if (this._closed) return Promise.reject(new Error('Pool is closed'));
    const free = this._connections.find(c => c.state === 'released' && !c._inUse);
    if (free) {
      free._inUse = true;
      free.state = 'acquired';
      return Promise.resolve(free);
    }
    if (this._connections.length < this.connectionLimit) {
      return Promise.resolve().then(() => {
        if (this._connections.length >= this.connectionLimit) {
          return this._waitForConnection();
        }
        const conn = this._createConnection();
        this._connections.push(conn);
        conn._inUse = true;
        conn.state = 'acquired';
        return conn._getEngine().then(
          () => conn,
          err => {
            this._remove(conn);
            throw err;
          }
        );
      });
    }
    return this._waitForConnection();
  }

  _waitForConnection() {
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject });
      if (this.queueLimit > 0 && this._waiters.length > this.queueLimit) {
        // P3-11: queueLimit reject 最早等待者——改为 reject 最新等待者
        const w = this._waiters.pop();
        w.reject(new Error('Pool queue limit exceeded'));
      }
    });
  }

  _wakeWaiter() {
    if (this._waiters.length > 0) {
      const w = this._waiters.shift();
      const free = this._connections.find(c => c.state === 'released' && !c._inUse);
      if (free) {
        free._inUse = true;
        free.state = 'acquired';
        w.resolve(free);
      } else if (this._connections.length < this.connectionLimit) {
        const conn = this._createConnection();
        this._connections.push(conn);
        conn._inUse = true;
        conn.state = 'acquired';
        conn._getEngine().then(
          () => w.resolve(conn),
          err => {
            this._remove(conn);
            w.reject(err);
          }
        );
      }
    }
  }

  _release(conn) {
    conn._inUse = false;
    conn.state = 'released';
    conn._releasedAt = Date.now();
    const w = this._waiters.shift();
    if (w) {
      conn._inUse = true;
      conn.state = 'acquired';
      w.resolve(conn);
    }
  }

  async _getConnection() {
    return this._acquire();
  }

  async query(...args) {
    const conn = await this._acquire();
    try {
      return await conn.query(...args);
    } finally {
      this._release(conn);
    }
  }

  // mysql2 兼容：Pool 镜像 Connection.execute，可在池上直接执行预处理语句。
  async execute(...args) {
    const conn = await this._acquire();
    try {
      return await conn.execute(...args);
    } finally {
      this._release(conn);
    }
  }

  // mysql2 兼容：Pool 镜像 Connection.queryStream，返回逐行推送的 Readable。
  queryStream(...args) {
    let conn = null;
    const stream = new Readable({ objectMode: true, read() {} });
    let released = false;
    const release = () => {
      if (released || !conn) return;
      released = true;
      this._release(conn);
    };
    this._acquire().then((c) => {
      conn = c;
      const inner = conn.queryStream(...args);
      inner.on('fields', (f) => stream.emit('fields', f));
      inner.on('data', (row) => stream.push(row));
      inner.on('end', () => { release(); stream.push(null); });
      inner.on('close', () => { release(); stream.push(null); });
      inner.on('error', (err) => { release(); stream.destroy(err); });
    }).catch((err) => stream.destroy(err));
    return stream;
  }

  // mysql2 兼容：releaseConnection(conn) 把从池获取的连接归还池。
  releaseConnection(conn) {
    if (conn) this._release(conn);
  }

  async getConnection(cb) {
    const p = (async () => {
      const conn = await this._acquire();
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (conn.state === 'destroyed') {
          this._remove(conn);
          return;
        }
        this._release(conn);
      };
      return { connection: conn, release };
    })();
    if (cb) p.then(r => cb(null, r.connection, r.release), err => cb(err));
    return p;
  }

  async end(cb) {
    const p = (async () => {
      this._closed = true;
      if (this._reaper) { clearInterval(this._reaper); this._reaper = null; }
      const err = new Error('Pool is closed');
      for (const w of this._waiters.splice(0)) w.reject(err);
      const conns = this._connections.splice(0);
      await Promise.allSettled(conns.map(c => c.end()));
      const engines = Array.from(this._sharedEngines.values());
      this._sharedEngines.clear();
      await Promise.allSettled(engines.map(e => (typeof e.stop === 'function' ? e.stop() : null)));
    })();
    if (cb) p.then(() => cb(null), err => cb(err));
    return p;
  }

  promise() {
    return this;
  }
}

function createConnection(options) {
  return new Connection(options || {});
}

function createPool(options) {
  return new Pool(options || {});
}

class RowDataPacket {}
class OkPacket {}
class ResultSetHeader {}
class FieldPacket {}

module.exports = {
  createConnection,
  createPool,
  createConnectionPromise: () => Promise.resolve(createConnection()),
  Connection,
  Pool,
  RowDataPacket,
  OkPacket,
  ResultSetHeader,
  FieldPacket,
  escape: escapeValue,
  escapeId,
  format: applyParams,
};
