// © Vexify 2026 All Rights Reserved.
/**
 * better-sqlite3 兼容层 — worker 线程
 * 在 worker 中持有一个持久 Database，主线程通过 postMessage + Atomics 同步桥调用。
 */

const { workerData } = require('worker_threads');
const vm = require('vm');
const Database = require('./database');
const { executeSQL, parseSQL, applyParams } = require('./sql');

const PARENT = require('worker_threads').parentPort;
const PORT = workerData.port || PARENT;
let db = null;
let sab = null;
let ctrl = null;
const userFunctions = {};
const userAggregates = {};
const MAX_UDF_SOURCE = 64 * 1024;

/**
 * 编译用户注册的函数/聚合器。
 * 默认在受限 vm 沙箱中执行（无 require/process/Buffer，禁用 eval/new Function）；
 * 需要闭包/宿主能力时显式设置 JSQL_ALLOW_UNSAFE_UDF=1（信任该函数源码）。
 */
function compileUserFunction(fnStr, kind, allowObject) {
  if (typeof fnStr !== 'string' || fnStr.length === 0 || fnStr.length > MAX_UDF_SOURCE) {
    throw new Error(`${kind} source must be a non-empty string under ${MAX_UDF_SOURCE} bytes`);
  }
  if (process.env.JSQL_ALLOW_UNSAFE_UDF === '1') {
    // 兼容旧行为：显式信任时允许完整宿主权限
    // eslint-disable-next-line no-new-func
    const fn = new Function('return (' + fnStr + ')')();
    if (typeof fn !== 'function' && !(allowObject && fn && typeof fn === 'object')) {
      throw new Error(`${kind} source did not evaluate to a function`);
    }
    return fn;
  }
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  vm.runInContext(
    'globalThis.console = Object.freeze({ log(){}, info(){}, warn(){}, error(){} });',
    context,
    { timeout: 1000 }
  );
  const fn = vm.runInContext('(' + fnStr + ')', context, {
    timeout: 1000,
    filename: `jsql-${kind}.js`,
  });
  if (typeof fn !== 'function' && !(allowObject && fn && typeof fn === 'object')) {
    throw new Error(`${kind} source did not evaluate to a function`);
  }
  return fn;
}

function startEngine(filename, options) {
  const opts = options || {};
  const isMemory = filename === ':memory:' || !filename;
  if (opts.engine === 'native') {
    const { JSQL: NativeJSQL } = require('./native_client');
    const engine = new NativeJSQL({ mode: 'memory' });
    db = {
      start: async () => { await engine.start(); },
      stop: async () => { await engine.stop(); },
      hasTable: name => engine._tableNames.has(name),
      createTable: (n, s) => engine.createTable(n, s),
      dropTable: n => engine.dropTable(n),
      insert: (n, rows) => engine.insert(n, rows),
      find: (n, f, o) => engine.find(n, f, o),
      updateById: (n, id, data) => engine.updateById(n, id, data),
      updateByIds: (n, e) => engine.updateByIds(n, e),
      removeByIds: (n, ids) => engine.removeByIds(n, ids),
      count: (n, f) => engine.count ? engine.count(n, f) : engine.find(n, f || {}, {}).then(rs => rs.length),
      getTableSchema: n => engine._schemas[n] || null,
      beginTx: () => engine.beginTx(),
      commitTx: id => engine.commitTx(id),
      rollbackTx: id => engine.rollbackTx(id),
      truncate: async () => { throw new Error('truncate not supported on native engine'); },
      flush: async () => { if (engine.flush) await engine.flush(); },
      listTables: () => Array.from(engine._tableNames || []),
      _schemas: engine._schemas,
    };
    return db;
  }
  // 纯 JS 引擎
  db = new Database(isMemory ? ':memory:' : filename, opts.mode === 'hybrid' ? { mode: 'hybrid' } : {});
  return db;
}

function toRows(result) {
  // 把 executeSQL 的 select 结果转成 better-sqlite3 风格的对象行数组
  if (result && result.type === 'select' && Array.isArray(result.rows)) {
    const cols = Array.isArray(result.columns) ? result.columns : [];
    return result.rows.map(r => {
      const o = {};
      for (let i = 0; i < cols.length; i++) o[cols[i]] = r[i];
      return o;
    });
  }
  if (result && result.type === 'pragma' && result.value !== undefined) {
    return result.value;
  }
  return undefined;
}

let _lastInsertId = 0;

async function executeStatement(sql, params, extraOpts) {
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    sql = applyParams(sql, params);
    params = null;
  }
  const result = await executeSQL(db, sql, params, {
    // #264：better-sqlite3 的 db.exec() 设计上就是执行一条或多条 SQL
    // （常用于跑建表脚本 / BEGIN;…;COMMIT;）。sqlite 兼容层的 exec 必须
    // 走 allowStacked —— 否则迁移过来的多语句脚本直接被安全策略拦掉。
    // prepare()/run()/get()/all() 等单语句路径保持拦截（allowStacked 为 false）。
    allowStacked: false,
    session: {
      get lastInsertId() { return _lastInsertId; },
      set lastInsertId(v) { _lastInsertId = Number(v); },
    },
    functions: userFunctions,
    aggregates: userAggregates,
    ...(extraOpts || {}),
  });
  if (result && result.type === 'insert' && result.insertId !== null && result.insertId !== undefined) {
    _lastInsertId = Number(result.insertId);
  }
  return result;
}

function cleanResult(r) {
  if (!r || typeof r !== 'object') return r;
  if (Array.isArray(r)) return r.map(cleanResult);
  if (Buffer.isBuffer(r) || r instanceof Uint8Array || r instanceof ArrayBuffer || ArrayBuffer.isView(r)) return r;
  const out = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === 'result' || k === 'engine') continue;
    if (v instanceof Date) out[k] = v.toISOString();
    else if (v === undefined) out[k] = null;
    else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      // P3-14: 双次 stringify 检查可能导致某些值被错误地过滤
      // 只检查一次 stringify 是否成功，然后保留原值
      try { JSON.stringify(v); out[k] = v; } catch (e) { out[k] = null; }
    } else out[k] = v;
  }
  return out;
}

async function handleOp(op, args) {
  let result;
  switch (op) {
    case 'start': {
      await startEngine(args[0], args[1]).start();
      result = { ok: true };
      break;
    }
    case 'close': {
      if (db && typeof db.stop === 'function') await db.stop();
      result = { ok: true };
      break;
    }
    case 'exec': {
      // #264：exec 固定允许堆叠多语句（better-sqlite3 语义）
      result = await executeStatement(args[0], args[1], { allowStacked: true });
      break;
    }
    case 'run': {
      const r = await executeStatement(args[0], args[1]);
      // A22-S11-08：better-sqlite3 语义下 lastInsertRowid 保留连接上最近一次
      // 成功 INSERT 的 rowid，不被后续 UPDATE/DELETE 清零；非 insert 回读
      // 已缓存的 _lastInsertId，而不是恒取 0。
      if (r && r.type === 'insert' && r.insertId !== undefined && r.insertId !== null) {
        _lastInsertId = Number(r.insertId);
      }
      result = {
        changes: r ? (r.affectedRows || 0) : 0,
        lastInsertRowid: _lastInsertId,
      };
      break;
    }
    case 'get': {
      const r = await executeStatement(args[0], args[1]);
      const rows = toRows(r);
      result = Array.isArray(rows) ? (rows.length > 0 ? rows[0] : undefined) : rows;
      break;
    }
    case 'all': {
      const r = await executeStatement(args[0], args[1]);
      const rows = toRows(r);
      result = rows === undefined || rows === null ? [] : rows;
      break;
    }
    case 'raw': {
      const r = await executeStatement(args[0], args[1]);
      let rows = r && r.type === 'select' ? (r.rows || []) : (toRows(r) || []);
      const cols = r && Array.isArray(r.columns) ? r.columns : (rows.length > 0 ? Object.keys(rows[0]) : []);
      if (Array.isArray(rows) && rows.length > 0 && typeof rows[0] === 'object' && !Array.isArray(rows[0])) {
        rows = rows.map(row => cols.map(c => row[c]));
      }
      result = rows;
      break;
    }
    case 'columns': {
      const r = await executeStatement(args[0], args[1]);
      const cols = r && r.type === 'select' && Array.isArray(r.columns) ? r.columns : [];
      // #296：columns() 的 type 反映声明类型，而不是恒为 TEXT
      let schema = null;
      try {
        if (r && r.table && typeof db.getTableSchema === 'function') schema = await db.getTableSchema(r.table);
      } catch (e) { schema = null; }
      const sqlTypeOf = (def) => {
        const t = String((def && def.type) || 'string').toLowerCase();
        if (t === 'integer' || t === 'int' || t === 'bigint' || t === 'boolean') return 'INTEGER';
        if (t === 'number' || t === 'float' || t === 'double' || t === 'real' || t === 'decimal') return 'REAL';
        if (t === 'object' || t === 'array') return 'TEXT';
        return 'TEXT';
      };
      result = cols.map((name, i) => ({
        name,
        type: sqlTypeOf(schema && schema[name]),
        column: name,
        table: r && r.table ? r.table : null,
        database: null,
      }));
      break;
    }
    case 'parse': {
      const stmt = parseSQL(args[0]);
      result = { type: stmt.type, name: stmt.name || stmt.table || null };
      break;
    }
    case 'hasTable': {
      result = typeof db.hasTable === 'function' ? db.hasTable(args[0]) : false;
      break;
    }
    case 'registerFunction': {
      const [name, fnStr, deterministic] = args;
      // 用函数源码在 worker 中重建（无闭包依赖的纯函数）
      try {
        const fn = compileUserFunction(fnStr, 'registerFunction');
        userFunctions[String(name).toUpperCase()] = fn;
        result = { ok: true };
      } catch (e) {
        throw new Error('Failed to register function ' + name + ': ' + e.message);
      }
      break;
    }
    case 'clearFunctions': {
      for (const k of Object.keys(userFunctions)) delete userFunctions[k];
      result = { ok: true };
      break;
    }
    case 'registerAggregate': {
      const [name, specStr, deterministic] = args;
      try {
        const spec = compileUserFunction(specStr, 'registerAggregate', true);
        userAggregates[String(name).toUpperCase()] = spec;
        result = { ok: true };
      } catch (e) {
        throw new Error('Failed to register aggregate ' + name + ': ' + e.message);
      }
      break;
    }
    case 'serialize': {
      const { exportAllToJSON } = require('./migrate');
      const tables = db.listTables ? db.listTables() : Array.from(db._tableNames || []);
      const dump = await exportAllToJSON(db, tables);
      result = Buffer.from(JSON.stringify(dump), 'utf8');
      break;
    }
    case 'deserialize': {
      const { importFromJSON } = require('./migrate');
      const dump = JSON.parse(Buffer.from(args[0]).toString('utf8'));
      // 目标库非空时拒绝反序列化（better-sqlite3 "Database is not empty" 口径），
      // 避免静默覆盖既有表数据（S11-09）。
      const existing = db.listTables ? db.listTables() : Array.from(db._tableNames || []);
      if (existing && existing.length > 0) throw new Error('Database is not empty');
      await importFromJSON(db, dump, { overwrite: true });
      if (typeof db.save === 'function') db.save();
      result = { ok: true };
      break;
    }
    case 'backup': {
      // 复制到另一个 sqlite 兼容库
      const { exportAllToJSON } = require('./migrate');
      const target = args[0];
      const tables = db.listTables ? db.listTables() : Array.from(db._tableNames || []);
      const dump = await exportAllToJSON(db, tables);
      // 目标由主线程用另一个 Database 加载，此处返回 dump
      result = Buffer.from(JSON.stringify(dump), 'utf8');
      break;
    }
    case 'clearAggregates': {
      for (const k of Object.keys(userAggregates)) delete userAggregates[k];
      result = { ok: true };
      break;
    }
    default:
      throw new Error(`Unknown op: ${op}`);
  }
  return result;
}

PARENT.on('message', async (msg) => {
  const { id, op, args, sab: sabArr } = msg;
  if (sabArr) {
    sab = sabArr;
    ctrl = new Int32Array(sab);
  }
  let payload;
  try {
    payload = { ok: true, result: cleanResult(await handleOp(op, args)) };
  } catch (e) {
    payload = { ok: false, error: { message: e.message, code: e.code || 'SQLITE_ERROR' } };
  }
  PORT.postMessage({ id, ...payload });
  if (ctrl) {
    Atomics.store(ctrl, 0, id);
    Atomics.notify(ctrl, 0);
  }
});

PARENT.on('close', async () => {
  try {
    if (db && typeof db.stop === 'function') await db.stop();
  } catch (e) { /* ignore */ }
});
