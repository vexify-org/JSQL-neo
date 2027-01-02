/**
 * JSQL-NEO v6.12.0 — Rust-Powered Embedded Database (WASM + HTTP)
 *
 * @example
 * const jsql = require('jsql-neo');
 * const db = new jsql.JSQL();  // WASM mode (no server needed)
 * await db.start();
 * await db.createTable('users', { name: { type: 'string' }, age: { type: 'integer' } });
 * const ids = await db.insert('users', { name: 'Alice', age: 30 });
 * const user = await db.findById('users', 1);
 * await db.stop();
 */

const path = require('path');
const WasmClient = require('./lib/wasm_client');
const NativeClient = require('./lib/native_client');
const { Plugin, definePlugin, HOOKS } = require('./lib/plugin');
const plugins = require('./lib/plugins');
const { ModuleManager } = require('./lib/mod');
const sql = require('./lib/sql');
const { Datastore } = require('./lib/nedb_compat');
const mysqlCompat = require('./lib/mysql_compat');
const { createMysqlServer, MysqlServer } = require('./lib/mysql_server');
const migrate = require('./lib/migrate');
const { WebUI } = require('./lib/web_ui');
const { RedisServer, createRedisServer } = require('./lib/redis_server');
const { PgServer, createPgServer } = require('./lib/pg_server');
const { MongoServer, createMongoServer } = require('./lib/mongo_server');
const { MultiServer, createMultiServer } = require('./lib/multiserver');
const { TUIShell, createTUI } = require('./lib/tui');

/**
 * 全局注入：把项目内 `require('mysql2')` 全部替换为 jsql-neo 内存引擎兼容层。
 * 该函数**不再**改写 `require.cache`。
 *
 * 背景：旧实现会遍历 node_modules，把 `mysql2/index.js` 与 `mysql2/promise.js`
 * 的 require.cache 条目替换为内存兼容层。由于它靠 `process.cwd()` 猜测路径，
 * 命中哪个 node_modules 完全取决于启动目录，且 mysql2 通常尚未加载，
 * 于是被静默替换 —— 真实 MySQL 连接悄无声息地改查内存库且不报错，
 * 表现为「本地跑通、上线全错」。这是不可接受的隐式副作用。
 *
 * 现在请显式选择注入方式：
 *
 *   1) 直接使用兼容层（推荐，零副作用）：
 *        const { mysql2 } = require('jsql-neo');
 *        const conn = await mysql2.createConnection(opts);
 *
 *   2) 让某个依赖改用兼容层（只对指定模块生效，不污染全局缓存）：
 *        const { injectMySQLCompat } = require('jsql-neo');
 *        injectMySQLCompat(require('typeorm'));   // 只改写 typeorm 自己的引用
 *
 *   3) 确实需要全局劫持（危险，仅限测试环境）：
 *        enableMySQLCompat({ global: true, force: true });
 *        需同时设置 JSQL_NEO_ALLOW_GLOBAL_HIJACK=1 作为显式确认。
 *
 * @param {object}  [opts]
 * @param {boolean} [opts.global=false] 是否允许改写 require.cache（需环境变量确认）
 * @param {boolean} [opts.force=false]   是否覆盖已加载的真实 mysql2
 * @returns {object} mysql2 兼容层
 */
function enableMySQLCompat(opts = {}) {
  if (!opts || opts.global !== true) {
    // 默认安全：什么都不做，仅返回兼容层供显式使用
    return mysqlCompat;
  }
  if (process.env.JSQL_NEO_ALLOW_GLOBAL_HIJACK !== '1') {
    throw new Error(
      '[jsql-neo] 已拒绝全局劫持 require.cache：这会静默替换真实 mysql2，' +
      '导致本地测试通过但生产连错库。\n' +
      '如确需启用，请显式设置环境变量 JSQL_NEO_ALLOW_GLOBAL_HIJACK=1 并传 { global: true }。\n' +
      '推荐改用显式注入：injectMySQLCompat(require(\'你的orm\'))，或直接使用导出的 mysql2/createConnection。'
    );
  }
  const fs = require('fs');
  const path = require('path');
  const seen = new Set();
  const bases = new Set();
  if (require.main && Array.isArray(require.main.paths)) {
    for (const p of require.main.paths) bases.add(p);
  }
  if (process.env.NODE_PATH) {
    for (const p of process.env.NODE_PATH.split(path.delimiter)) if (p) bases.add(p);
  }
  bases.add(path.join(process.cwd(), 'node_modules'));
  const inject = (p, mod) => {
    try {
      const resolved = p;
      if (seen.has(resolved)) return;
      if (!fs.existsSync(resolved)) return;
      seen.add(resolved);
      if (require.cache[resolved] && !opts.force) return;
      require.cache[resolved] = { exports: mod, id: resolved, filename: resolved, loaded: true, children: [] };
    } catch (e) { /* ignore */ }
  };
  for (const base of bases) {
    inject(path.join(base, 'mysql2', 'index.js'), mysqlCompat);
    inject(path.join(base, 'mysql2', 'promise.js'), mysqlCompat);
  }
  return mysqlCompat;
}

/**
 * 把已加载模块自身持有的 `mysql2` 引用定向到 jsql-neo 兼容层。
 *
 * 与全局劫持不同，本函数**只修改传入模块对象上的引用**，
 * 不触碰 require.cache，不影响进程内其他模块。
 *
 * @param {object} mod 目标模块的 exports（如 require('typeorm')）
 * @returns {boolean} 是否成功改写
 */
function injectMySQLCompat(mod) {
  if (!mod || typeof mod !== 'object') return false;
  let touched = false;
  // 常见形态：模块把 createConnection / createPool 挂在自身或嵌套对象上
  const patch = (target) => {
    if (!target || typeof target !== 'object') return;
    for (const key of ['createConnection', 'createPool']) {
      if (typeof target[key] === 'function' && target[key] !== mysqlCompat[key]) {
        target[key] = mysqlCompat[key];
        touched = true;
      }
    }
  };
  patch(mod);
  // 一层嵌套（drizzle / kysely 等常把驱动挂在子对象上）
  for (const key of Object.keys(mod)) {
    const v = mod[key];
    if (v && typeof v === 'object' && v !== mod && !Array.isArray(v)) patch(v);
  }
  return touched;
}

// #327：公共导出的 JSQL 此前直接挂纯内存的 WasmClient.JSQL，`path`/`mode`
// 被静默丢弃 —— README 主推的 `new JSQL({ path, mode: 'disk' })` 进程退出即全丢。
// 这里保持构造签名与 API 不变：disk/持久化模式且存在带落盘能力的回退实现时，
// 转交该实现；其余情况仍走原 WASM/JS 引擎，不统一两套引擎。
function JSQL(opts) {
    const o = (typeof opts === 'string') ? { path: opts } : (opts || {});
    // JSQLOptions 声明的 dataDir / persistence / dbName 此前被静默忽略：
    // 映射到既有磁盘回退引擎路径（dataDir/dbName → 落盘目录，persistence !== false 时生效）。
    let diskPath = o.path;
    if (!diskPath && o.dataDir && o.persistence !== false) {
        diskPath = path.join(o.dataDir, o.dbName || 'jsql');
    }
    const wantDisk = !!diskPath && diskPath !== ':memory:' && (o.mode || 'disk') !== 'memory';
    const normalized = wantDisk ? Object.assign({}, o, { path: diskPath }) : o;
    if (wantDisk && NativeClient._DiskFallbackJSQL) {
        return new NativeClient._DiskFallbackJSQL(normalized);
    }
    return new WasmClient.JSQL(normalized);
}
// 保留原型引用习惯（instanceof 链与原 WASM 实现一致）
JSQL.prototype = WasmClient.JSQL.prototype;

const _exports = {
    JSQL,
    // jsql 1.0.0 怀旧兼容层（同步 createTable/dropTable + db.<表名> 属性）
    // 用法：const { Database } = require('jsql-neo/compat/v1');
    compatV1: require('./lib/compat/v1'),
    NativeJSQL: NativeClient.JSQL,
    Database: require('./lib/database'),
    Table: require('./lib/table'),
    Query: require('./lib/query'),
    BTree: require('./lib/btree'),
    Cache: require('./lib/cache'),
    Plugin,
    definePlugin,
    HOOKS,
    plugins,
    ModuleManager,
    JSQL_Error: require('./lib/errors').JSQL_Error,
    ErrorCodes: require('./lib/errors').ErrorCodes,
    JSQLFormat: require('./lib/jsql_format'),
    HttpJSQL: require('./lib/client').JSQL,
    // 兼容层
    SQL: sql,
    executeSQL: sql.executeSQL,
    parseSQL: sql.parseSQL,
    // Issue #46：index.d.ts 早就声明了这三个顶层导出，index.js 却一直没给
    applyParams: sql.applyParams,
    escapeValue: sql.escapeValue,
    escapeId: sql.escapeId,
    // AST 访问与改写（5.5.0+）
    AST: sql.AST,
    walk: sql.walk,
    transform: sql.transform,
    tokenize: sql.tokenize,
    splitStatements: sql.splitStatements,
    Datastore,
    createConnection: mysqlCompat.createConnection,
    createPool: mysqlCompat.createPool,
    Connection: mysqlCompat.Connection,
    Pool: mysqlCompat.Pool,
    mysql: mysqlCompat,
    mysql2: mysqlCompat,
    enableMySQLCompat,
    injectMySQLCompat,
    createMysqlServer,
    MysqlServer,
    // 迁移工具: mysqldump 导入 / JSON / CSV
    migrate,
    exportTableToJSON: migrate.exportTableToJSON,
    exportAllToJSON: migrate.exportAllToJSON,
    importFromJSON: migrate.importFromJSON,
    exportTableToCSV: migrate.exportTableToCSV,
    importFromCSV: migrate.importFromCSV,
    importDump: migrate.importDump,
    importDumpFile: migrate.importDumpFile,
    exportToFile: migrate.exportToFile,
    // Web UI
    WebUI,
    // Redis 兼容服务器
    RedisServer,
    createRedisServer,
    // PostgreSQL wire protocol 服务器
    PgServer,
    createPgServer,
    // MongoDB wire protocol 服务器
    MongoServer,
    createMongoServer,
    // 多协议嗅探服务器（MySQL + PG + Redis + Mongo 同端口）
    MultiServer,
    createMultiServer,
    // 交互式 TUI
    TUIShell,
    createTUI,
    // ELF 字节码引擎（Cranelift JIT）
    elfvm: require('./lib/elfvm'),
};

// 显式挂到 module.exports 上：Node 的 cjs-module-lexer 只从 `module.exports.X = ...`
// 这类静态赋值里提取具名导出，这样 ESM 侧 `import { Database, executeSQL } from 'jsql-neo'`
// 才能拿到非 undefined 的绑定（对象字面量里带值的属性不会被识别）。
module.exports = _exports;
module.exports.JSQL = _exports.JSQL;
module.exports.compatV1 = _exports.compatV1;
module.exports.NativeJSQL = _exports.NativeJSQL;
module.exports.Database = _exports.Database;
module.exports.Table = _exports.Table;
module.exports.Query = _exports.Query;
module.exports.BTree = _exports.BTree;
module.exports.Cache = _exports.Cache;
module.exports.Plugin = _exports.Plugin;
module.exports.definePlugin = _exports.definePlugin;
module.exports.HOOKS = _exports.HOOKS;
module.exports.plugins = _exports.plugins;
module.exports.ModuleManager = _exports.ModuleManager;
module.exports.JSQL_Error = _exports.JSQL_Error;
module.exports.ErrorCodes = _exports.ErrorCodes;
module.exports.JSQLFormat = _exports.JSQLFormat;
module.exports.HttpJSQL = _exports.HttpJSQL;
module.exports.SQL = _exports.SQL;
module.exports.executeSQL = _exports.executeSQL;
module.exports.parseSQL = _exports.parseSQL;
module.exports.applyParams = _exports.applyParams;
module.exports.escapeValue = _exports.escapeValue;
module.exports.escapeId = _exports.escapeId;
module.exports.AST = _exports.AST;
module.exports.walk = _exports.walk;
module.exports.transform = _exports.transform;
module.exports.tokenize = _exports.tokenize;
module.exports.splitStatements = _exports.splitStatements;
module.exports.Datastore = _exports.Datastore;
module.exports.createConnection = _exports.createConnection;
module.exports.createPool = _exports.createPool;
module.exports.Connection = _exports.Connection;
module.exports.Pool = _exports.Pool;
module.exports.mysql = _exports.mysql;
module.exports.mysql2 = _exports.mysql2;
module.exports.enableMySQLCompat = _exports.enableMySQLCompat;
module.exports.injectMySQLCompat = _exports.injectMySQLCompat;
module.exports.createMysqlServer = _exports.createMysqlServer;
module.exports.MysqlServer = _exports.MysqlServer;
module.exports.migrate = _exports.migrate;
module.exports.exportTableToJSON = _exports.exportTableToJSON;
module.exports.exportAllToJSON = _exports.exportAllToJSON;
module.exports.importFromJSON = _exports.importFromJSON;
module.exports.exportTableToCSV = _exports.exportTableToCSV;
module.exports.importFromCSV = _exports.importFromCSV;
module.exports.importDump = _exports.importDump;
module.exports.importDumpFile = _exports.importDumpFile;
module.exports.exportToFile = _exports.exportToFile;
module.exports.WebUI = _exports.WebUI;
module.exports.RedisServer = _exports.RedisServer;
module.exports.createRedisServer = _exports.createRedisServer;
module.exports.PgServer = _exports.PgServer;
module.exports.createPgServer = _exports.createPgServer;
module.exports.MongoServer = _exports.MongoServer;
module.exports.createMongoServer = _exports.createMongoServer;
module.exports.MultiServer = _exports.MultiServer;
module.exports.createMultiServer = _exports.createMultiServer;
module.exports.TUIShell = _exports.TUIShell;
module.exports.createTUI = _exports.createTUI;
module.exports.elfvm = _exports.elfvm;
