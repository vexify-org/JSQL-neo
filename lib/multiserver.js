/*
 * Multi-protocol multiplexing server for JSQL-NEO.
 *
 * Listens on ONE port and sniffs the first bytes of each connection to route
 * to the correct wire-protocol handler:
 *
 *   - MongoDB    : OP_MSG / OP_QUERY opcode at offset 12 (checked first — its
 *                  little-endian length can start with 0x00 and look like PG)
 *   - PostgreSQL : first byte 0x00 (big-endian Int32 length, length < 2^24)
 *   - MySQL      : first byte 0x0a/0x0d (protocol handshake version / cap flag)
 *   - Redis      : anything else (ASCII command or RESP prefix)
 *
 * This lets every npm database client (mysql2, pg, ioredis, sequelize, knex,
 * typeorm, redis-cli, psql, phpMyAdmin ...) connect to the same endpoint.
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const Database = require('./database');
const { MysqlServer, MysqlConnection, rejectConnectionPacket } = require('./mysql_server');
const { PgServer, PgConnection } = require('./pg_server');
const { RedisServer } = require('./redis_server');
const { MongoServer } = require('./mongo_server');

function sniffProtocol(buf) {
  if (buf.length < 1) return null;
  // MongoDB 先检查：opCode 校验更具体，避免消息长度为 256 倍数时
  // 首字节 0x00 被误判为 PG（PG 也用 0x00 开头）
  if (buf.length >= 16) {
    const opc = buf.readInt32LE(12);
    if (opc === 2012 || opc === 2013 || opc === 2004) {
      const len = buf.readInt32LE(0);
      if (len >= 16 && len <= 48 * 1024 * 1024) return 'mongo';
    }
  }
  // H7-56：PG SSLRequest（80877103）/ CancelRequest（80877102）是 8 字节大端
  // 长度前缀的控制消息，首字节为 0x04，既不命中 PG 的 0x00 也不命中 MySQL 的
  // 0x0a/0x0d，兜底会被误判为 Redis。先按保留长度识别，交给 PG 处理器。
  if (buf.length >= 4) {
    const pgControlLen = buf.readInt32BE(0);
    if (pgControlLen === 80877103 || pgControlLen === 80877102) return 'pg';
  }
  const b = buf[0];
  if (b === 0x00) return 'pg';
  if (b === 0x0a || b === 0x0d) return 'mysql';
  return 'redis';
}

const IDLE_PROTOCOLS = ['mysql', 'pg', 'mongo', 'redis'];

class MultiServer {
  constructor(options = {}) {
    this.options = options;
    const port = options.port ?? 5432;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid port '${port}': must be an integer between 0 and 65535`);
    }
    this.port = port;
    this.host = options.host || '127.0.0.1';
    this.dataDir = options.dataDir || null;
    // 静默连接的兜底协议：MySQL 客户端等待服务器先发握手包，
    // 而空闲的 Redis 连接也不主动发包，只能按配置的二选一处理。
    const idleProtocol = options.idleProtocol || 'mysql';
    if (!IDLE_PROTOCOLS.includes(idleProtocol)) {
      throw new Error(`Invalid idleProtocol '${idleProtocol}': must be one of ${IDLE_PROTOCOLS.join(', ')}`);
    }
    this.idleProtocol = idleProtocol;
    const sniffTimeout = options.sniffTimeout != null ? options.sniffTimeout : 200;
    if (!Number.isInteger(sniffTimeout) || sniffTimeout < 0) {
      throw new Error(`Invalid sniffTimeout '${sniffTimeout}': must be a non-negative integer`);
    }
    this.sniffTimeout = sniffTimeout;
    // #484：复用路径的连接配额——与 MySQL 服务端 maxConnections 口径对齐，
    // 默认 256，超限的新连接立即销毁并上报安全事件，避免 _sockets 无界累积。
    const maxConnections = options.maxConnections != null ? options.maxConnections : 256;
    if (!Number.isInteger(maxConnections) || maxConnections < 0) {
      console.warn(`[jsql-neo] Invalid maxConnections '${options.maxConnections}', falling back to 256`);
      this.maxConnections = 256;
    } else {
      this.maxConnections = maxConnections;
    }
    // 共享 SQL 引擎：三种 SQL 协议读写同一份数据
    this._engines = new Map();
    // audit13 F/01：经 DROP DATABASE 删除的库记为「已删除」，陈旧连接再次路由到
    // 这些库时必须回 1049，不得在已删目录/引擎上惰性重建（否则库被写复活）。
    this._dropped = new Set();
    const getEngine = async (dbName) => {
      // audit7 H7-57：两种模式共用同一套库名校验（与 mysql._safeDbName 一致）：
      // 先 trim 归一，再做字符集白名单 / 长度 / 分隔符 / `..` 拒绝；此前
      // :memory: 分支直接以原始名称作为注册表 key，空格、`/`、`..` 等
      // 非法名称直接进入引擎注册表。
      const raw = typeof dbName === 'string' ? dbName.trim() : '';
      const key = raw || 'default';
      if (!this.mysql._safeDbName(key)) {
        const err = new Error(`Invalid database name '${dbName}'`);
        err.code = 1049;
        throw err;
      }
      // audit13 F/01：已删除库不得被陈旧连接惰性重建引擎。
      if (this._dropped.has(key)) {
        const err = new Error(`Unknown database '${raw || key}'`);
        err.code = 1049;
        throw err;
      }
      if (this._engines.has(key)) return this._engines.get(key);
      let engine;
      if (this.dataDir && this.dataDir !== ':memory:') {
        const dbPath = path.join(this.dataDir, key);
        let stat = null;
        try { stat = fs.statSync(dbPath); } catch (e) { /* not created yet */ }
        // 兼容旧版单文件库：目录模式会 EISDIR，文件模式会覆盖目录
        engine = stat && stat.isFile()
          ? new Database(dbPath, { autoSave: true })
          : new Database(dbPath, { mode: 'hybrid' });
      } else {
        engine = new Database(':memory:', { autoSave: false });
      }
      this._engines.set(key, engine);
      return engine;
    };
    // 三个底层服务器共享同一个数据目录（不各自 listen）
    const baseOpts = { ...options, port: 0, host: this.host };
    this.mysql = new MysqlServer(baseOpts);
    this.mysql._getEngine = getEngine;
    this.pg = new PgServer(baseOpts);
    this.pg._getEngine = getEngine;
    // audit12 F/01/F/02：断线清理路径只查既有引擎，不惰性重建，否则逐出后又被回滚路径重新塞进注册表。
    const peekEngine = (dbName) => {
      const key = (typeof dbName === 'string' ? dbName.trim() : '') || 'default';
      return this._engines.has(key) ? this._engines.get(key) : null;
    };
    this.mysql._peekEngine = peekEngine;
    this.pg._peekEngine = peekEngine;
    this.pg._engines = this._engines;
    this.redis = new RedisServer({ ...baseOpts, gateDefaultAuth: true });
    this.mongo = new MongoServer({ ...baseOpts, gateDefaultAuth: true });
    this.mongo._getEngine = getEngine;
    // audit14 E-05：把共享引擎注册表暴露给 Mongo 协议，listDatabases 才能枚举全部库。
    this.mongo._engines = this._engines;

    // MySQL 的库级操作也必须走共享引擎，否则同一目录会被打开两次（split brain）
    const dbError = (message, code) => {
      const err = new Error(message);
      err.code = code;
      return err;
    };
    const dbDir = this.dataDir && this.dataDir !== ':memory:' ? path.resolve(this.dataDir) : null;
    const safeDbName = (name) => this.mysql._safeDbName(name);
    // S14-12：注册表 key 与 getEngine 口径一致——先 trim 归一，避免带空格名在
    // 连接路径（trim 后入库）与建库/删库路径（原始名查表/校验）之间被当成两个名字。
    const normName = (name) => (typeof name === 'string' ? name.trim() : '');
    const dbPath = (name) => (dbDir && safeDbName(name) ? path.join(dbDir, name) : null);

    const getDatabase = async (name, opts = {}) => {
      const key = normName(name);
      if (!safeDbName(key)) throw dbError(`Unknown database '${name}'`, 1049);
      if (this._engines.has(key)) return this._engines.get(key);
      const dir = dbPath(key);
      if (dir && !fs.existsSync(dir)) {
        if (opts.autoCreate) fs.mkdirSync(dir, { recursive: true });
        else throw dbError(`Unknown database '${name}'`, 1049);
      }
      if (opts.autoCreate) this._dropped.delete(key);
      return getEngine(key);
    };

    this.mysql._getDatabase = getDatabase;
    this.mysql._dbExists = (name) => {
      const key = normName(name);
      if (this._engines.has(key)) return true;
      const dir = dbPath(key);
      return !!(dir && fs.existsSync(dir));
    };
    this.mysql.createDatabase = async (name, opts = {}) => {
      const key = normName(name);
      if (!safeDbName(key)) throw dbError(`Invalid database name '${name}'`, 1105);
      if (this._engines.has(key) || (dbPath(key) && fs.existsSync(dbPath(key)))) {
        if (opts.ifNotExists) return getDatabase(key);
        throw dbError(`Can't create database '${name}'; database exists`, 1007);
      }
      const dir = dbPath(key);
      if (dir) fs.mkdirSync(dir, { recursive: true });
      this._dropped.delete(key);
      return getEngine(key);
    };
    // MySQL 与 Mongo 协议共用同一套删库守卫：停引擎、摘注册表、删目录、登记 _dropped。
    const dropSharedDatabase = async (name, opts = {}) => {
      const key = normName(name);
      if (!safeDbName(key)) throw dbError(`Unknown database '${name}'`, 1049);
      const engine = this._engines.get(key);
      const dir = dbPath(key);
      const hasDir = !!(dir && fs.existsSync(dir));
      if (!engine && !hasDir) {
        if (opts.ifExists) return;
        throw dbError(`Can't drop database '${name}'; database doesn't exist`, 1008);
      }
      if (engine && typeof engine.stop === 'function') {
        try { await engine.stop(); } catch (e) { /* ignore */ }
      }
      this._engines.delete(key);
      this.mysql._databases.delete(key);
      if (hasDir) fs.rmSync(dir, { recursive: true, force: true });
      // audit13 F/01：登记为已删除，阻止陈旧连接在已删目录上惰性重建引擎。
      this._dropped.add(key);
    };
    this.mysql.dropDatabase = dropSharedDatabase;
    // Mongo 协议的 dropDatabase 复用同一套删库守卫，避免只清表而引擎注册表与已删除标记残留。
    this.mongo._dropSharedDatabase = dropSharedDatabase;
    this.mysql.listDatabases = async () => {
      const names = new Set(this._engines.keys());
      if (dbDir && fs.existsSync(dbDir)) {
        for (const n of fs.readdirSync(dbDir)) {
          const p = path.join(dbDir, n);
          try {
            const st = fs.statSync(p);
            // 既有单文件库（stat.isFile()，getEngine 按文件模式打开）同样属于数据库，
            // 此前只列目录导致 listDatabases 漏掉可按名字打开的旧版单文件库。
            // `<db>.lock` 是内部并发锁文件（database.js _lockPath），不是数据库，
            // 必须排除，否则 SHOW DATABASES 会把锁文件枚举成幻影库。
            if ((st.isDirectory() || st.isFile()) && safeDbName(n) && !n.endsWith('.lock')) names.add(n);
          } catch (e) { /* ignore */ }
        }
      }
      if (names.size === 0) return ['jsql'];
      return Array.from(names).sort();
    };

    this._server = null;
    this._sockets = new Set();
    // audit12 F/01/F/02：活动连接登记，用于断线后判断引擎是否仍被其他连接引用
    this._conns = new Set();
  }

  _connKey(conn) {
    const name = conn.currentDb || (conn.session && conn.session.currentDb) || conn.database || 'default';
    return String(name || 'default').trim() || 'default';
  }

  _maybeEvictEngine(conn) {
    const key = this._connKey(conn);
    // 共享兜底库（未 USE 任何命名库）不逐出；只回收连接对应的命名临时库。
    if (key === 'default') return;
    // 仍有其他活动连接引用同一库时保留引擎
    for (const other of this._conns) {
      if (other !== conn && this._connKey(other) === key) return;
    }
    const engine = this._engines.get(key);
    if (!engine) return;
    if (typeof engine.stop === 'function') {
      try { Promise.resolve(engine.stop()).catch(() => { /* 收尾失败不影响断线流程 */ }); }
      catch (e) { /* ignore */ }
    }
    this._engines.delete(key);
  }

  listen(cb) {
    this._server = net.createServer((socket) => {
      // #484：达到连接上限时拒绝新连接并留痕。
      if (this._sockets.size >= this.maxConnections) {
        if (this.options.onError) this.options.onError({ type: 'max-connections', remote: socket.remoteAddress });
        // audit13 F/07：MySQL 兜底协议下握手前回 1040 ERR 包；其他协议仍直接关闭。
        if (this.idleProtocol === 'mysql') {
          socket.end(rejectConnectionPacket(1040, 'Too many connections'));
          socket.on('finish', () => socket.destroy());
        } else {
          socket.destroy();
        }
        return;
      }
      this._sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        this._sockets.delete(socket);
        const conn = socket._jsqlConn;
        if (conn) {
          this._conns.delete(conn);
          this._maybeEvictEngine(conn);
        }
      });
      let first = Buffer.alloc(0);
      let routed = false;
      // #456：Mongo 签名（opCode @ offset 12）需要前 16 字节才能校验；4–15 字节的
      // 分片/短首包必须继续等待剩余字节，不能提前落到 Redis/MySQL/PG 兜底分支。
      const MIN_SNIFF_BYTES = 16;
      // MySQL 客户端会先等服务器握手包，不主动发字节；超时后按 idleProtocol 处理
      const t = setTimeout(() => {
        if (routed) return;
        routed = true;
        socket.removeListener('data', sniff);
        try { this._route(socket, first); } catch (e) { socket.destroy(); }
      }, this.sniffTimeout);
      t.unref();
      const sniff = (chunk) => {
        first = Buffer.concat([first, chunk]);
        if (routed) return;
        if (first.length < MIN_SNIFF_BYTES) return;
        routed = true;
        clearTimeout(t);
        socket.removeListener('data', sniff);
        try {
          this._route(socket, first);
        } catch (e) {
          socket.destroy();
        }
      };
      socket.on('data', sniff);
    });
    const onListenError = (err) => {
      if (this.options.onError) this.options.onError(err);
      else if (cb) cb(err);
      else console.error('[jsql-neo] multi-protocol server error:', err.message);
    };
    this._server.on('error', onListenError);
    try {
      this._server.listen(this.port, this.host, cb || (() => {}));
    } catch (err) {
      // 越界端口等非法入参在 net 层同步抛 RangeError，必须走错误回调/onError，
      // 而不是绕过监听器直接炸出构造调用栈。
      onListenError(err);
    }
    return this;
  }

  _route(socket, first) {
    const proto = sniffProtocol(first) || this.idleProtocol;
    if (proto === 'mysql') {
      const conn = new MysqlConnection(socket, this.mysql);
      socket._jsqlConn = conn;
      this._conns.add(conn);
      conn._onData(first);
    } else if (proto === 'pg') {
      const conn = new PgConnection(socket, this.pg);
      socket._jsqlConn = conn;
      this._conns.add(conn);
      conn._onData(first);
    } else if (proto === 'mongo') {
      this.mongo._handleSocket(socket, first);
      } else if (proto === 'redis') {
        // S14-16：首包按字节原样透传（RESP $N 是字节长度），不得 toString('utf8')
        // 再还原，否则非 UTF-8 二进制 bulk 载荷会被替换成 U+FFFD 丢字节。
        this.redis._handleSocket(socket, first);
      } else {
        // 协议枚举已在构造期白名单校验；走到这里说明嗅探到未知协议，
        // 不得静默按 Redis 应答，直接销毁连接并留错。
        const err = new Error(`Unknown protocol '${proto}'`);
        if (this.options.onError) this.options.onError(err);
        socket.destroy();
    }
  }

  get address() {
    return this._server ? this._server.address() : null;
  }

  close(cb) {
    for (const s of this._sockets) s.destroy();
    const stops = [];
    for (const engine of this._engines.values()) {
      if (engine && typeof engine.stop === 'function') stops.push(engine.stop());
    }
    // audit12 B/04：Redis 命名空间随引擎一起落盘。此前只停 SQL 引擎，
    // 干净关闭时漏掉 redis.stop()，500ms 防抖快照未触发就关端口，
    // data.rdb.json 缺失，重启后 Redis 键全部丢失。
    if (this.redis && typeof this.redis.stop === 'function') stops.push(this.redis.stop());
    // 内置 MongoServer 的游标空闲清扫定时器 / 内部连接与游标集必须随主服务一起关闭，
    // 否则 close() 后 _cursorTimer 残留、_sockets/_cursors 不清理。
    if (this.mongo && typeof this.mongo.close === 'function') stops.push(this.mongo.close());
    const done = () => { if (this._server) { this._server.close(cb || (() => {})); this._server = null; } else if (cb) cb(); };
    if (stops.length > 0) Promise.allSettled(stops).then(done);
    else done();
    return this;
  }
}

function createMultiServer(options) {
  return new MultiServer(options || {});
}

module.exports = { MultiServer, createMultiServer, sniffProtocol };