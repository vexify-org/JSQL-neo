import {
  jsql_reset,
  jsql_create_table,
  jsql_add_column,
  jsql_drop_table,
  jsql_insert_json,
  jsql_find,
  jsql_find_by_id,
  jsql_find_by_ids,
  jsql_update_by_id,
  jsql_update_by_ids,
  jsql_remove_by_id,
  jsql_remove_by_ids,
  jsql_count,
  jsql_begin_tx,
  jsql_commit_tx,
  jsql_rollback_tx,
} from './browser_bg.mjs';
import init from './browser_bg.mjs';

function safeJsonParse(str) {
  try { return JSON.parse(str); } catch { return str; }
}

function unsupported(op, reason) {
  const e = new Error(`${op} is not supported in the browser build: ${reason}.`);
  e.code = 'ER_NOT_SUPPORTED';
  return e;
}

// BigInt 安全序列化（Issue #38）：与 lib/bigint_json.js 的标记格式保持一致。
const BIGINT_MARKER = '__jsql_bigint__';
function bigintReplacer(_key, value) {
  return typeof value === 'bigint' ? { [BIGINT_MARKER]: value.toString() } : value;
}
function bigintReviver(_key, value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === BIGINT_MARKER && typeof value[BIGINT_MARKER] === 'string') {
      try { return BigInt(value[BIGINT_MARKER]); } catch { return value; }
    }
  }
  return value;
}
function bigintStringify(value) { return JSON.stringify(value, bigintReplacer); }
function bigintParse(text) { return JSON.parse(text, bigintReviver); }

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const SAFE_INT_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_INT_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const DECIMAL_INT_RE = /^[+-]?\d+$/;

function isIntegerType(t) {
  return t === 'integer' || t === 'int' || t === 'bigint';
}

function integerError(type, v) {
  const e = new Error(`Truncated incorrect ${type} value: '${v}'`);
  e.code = 1292;
  return e;
}

function normalizeInteger(v, type) {
  let b;
  if (typeof v === 'bigint') b = v;
  else {
    try { b = BigInt(String(v).trim()); } catch { throw integerError(type, v); }
  }
  if (b < INT64_MIN || b > INT64_MAX) throw integerError(type, b.toString());
  return (b >= SAFE_INT_MIN && b <= SAFE_INT_MAX) ? Number(b) : b;
}

function restoreInteger(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string' && DECIMAL_INT_RE.test(v)) {
    const b = BigInt(v);
    return (b >= SAFE_INT_MIN && b <= SAFE_INT_MAX) ? Number(b) : b;
  }
  if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) return BigInt(v);
  return v;
}

function normalizeIntegerInput(v, type) {
  if (typeof v === 'bigint') return normalizeInteger(v, type);
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || !Number.isSafeInteger(v)) throw integerError(type, v);
    return v;
  }
  if (typeof v === 'string' && DECIMAL_INT_RE.test(v.trim())) return normalizeInteger(v.trim(), type);
  throw integerError(type, v);
}

function normalizeRowForRust(table, schema, row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const def = schema[k];
    let t = null;
    if (typeof def === 'string') t = def.toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
    if (v !== null && v !== undefined && ['json', 'array', 'object'].includes(t) && typeof v !== 'string') {
      out[k] = bigintStringify(v);
    } else if (v !== null && v !== undefined && isIntegerType(t)) {
      out[k] = normalizeIntegerInput(v, t);
    } else if (v instanceof Date) {
      out[k] = v.toISOString();
    } else {
      out[k] = v;
    }
  }
  return out;
}

const NATIVE_TYPE_MAP = {
  text: 'string',
  varchar: 'string',
  double: 'float',
  number: 'float',
  numeric: 'float',
  decimal: 'float',
  date: 'string',
  timestamp: 'string',
  datetime: 'string',
  json: 'string',
  array: 'string',
  object: 'string',
  bool: 'boolean',
  bigint: 'bigint',
  int: 'integer',
};

function parseShorthandSchema(str) {
  const def = { type: str };
  const strip = (re) => {
    const next = def.type.replace(re, '').trim();
    def.type = next || def.type;
  };
  if (/\bprimary\s+key\b/i.test(def.type)) { def.primaryKey = true; strip(/\bprimary\s+key\b/gi); }
  if (/\bauto_?increment\b/i.test(def.type)) { def.autoIncrement = true; strip(/\bauto_?increment\b/gi); }
  if (/\bnot\s+null\b/i.test(def.type)) { def.required = true; strip(/\bnot\s+null\b/gi); }
  if (/\bunique\b/i.test(def.type)) { def.unique = true; strip(/\bunique\b/gi); }
  if (/\bdefault\s+(\S+)/i.test(def.type)) {
    const m = def.type.match(/\bdefault\s+(\S+)/i);
    def.default = m[1].replace(/^['"]|['"]$/g, '');
    strip(/\bdefault\s+\S+/gi);
  }
  return def;
}

function parseSchemaString(str) {
  const out = {};
  for (const seg of str.split(',')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts.shift();
    const def = parseShorthandSchema(parts.join(' ').toLowerCase().trim());
    if (def.type.length === 0) def.type = 'string';
    out[name] = def;
  }
  return out;
}

function mapNativeSchema(schema) {
  if (typeof schema === 'string') schema = parseSchemaString(schema);
  const mapped = {};
  for (const [field, def] of Object.entries(schema || {})) {
    if (typeof def === 'string') {
      const parsed = parseShorthandSchema(def.toLowerCase().trim());
      if (parsed.type.length === 0) parsed.type = 'string';
      mapped[field] = { ...parsed, type: NATIVE_TYPE_MAP[parsed.type] || parsed.type };
    } else if (def && typeof def === 'object') {
      const t = (def.type || 'string').toLowerCase();
      const out = { ...def, type: NATIVE_TYPE_MAP[t] || t };
      if (out.primary_key !== undefined && out.primaryKey === undefined) { out.primaryKey = out.primary_key; delete out.primary_key; }
      if (out.auto_increment !== undefined && out.autoIncrement === undefined) { out.autoIncrement = out.auto_increment; delete out.auto_increment; }
      mapped[field] = out;
    } else {
      mapped[field] = { type: 'string' };
    }
  }
  return mapped;
}

function restoreRow(row, schema) {
  if (typeof row !== 'object' || row === null) return row;
  let src = row;
  if (row.fields && typeof row.fields === 'object' && row.fields !== null) {
    src = { ...row.fields };
    if (row.id !== undefined) {
      const pkCols = [];
      if (schema) {
        for (const [k, def] of Object.entries(schema)) {
          if (def && typeof def === 'object' && def.autoIncrement) continue;
          const isPk = typeof def === 'string'
            ? /\bprimary\s+key\b/i.test(def)
            : !!(def && (def.primaryKey || def.primary_key));
          if (isPk) pkCols.push(k);
        }
      } else if (src.id === undefined) {
        pkCols.push('id');
      }
      for (const c of pkCols) {
        const v = src[c];
        if (v === undefined || v === null || v === 0 || v === '' || v === false) src[c] = row.id;
      }
    }
    if (row.created_at !== undefined) src.created_at = row.created_at;
    if (row.updated_at !== undefined) src.updated_at = row.updated_at;
  }
  if (!schema) return src;
  const out = {};
  for (const [field, value] of Object.entries(src)) {
    const colDef = schema[field];
    let t = null;
    if (typeof colDef === 'string') t = colDef.toLowerCase();
    else if (colDef && typeof colDef === 'object' && colDef.type) t = String(colDef.type).toLowerCase();
    if (['json', 'array', 'object'].includes(t) && typeof value === 'string') {
      try { out[field] = bigintParse(value); } catch (e) { out[field] = value; }
    } else if (isIntegerType(t)) {
      out[field] = restoreInteger(value);
    } else if ((t === 'float' || t === 'double' || t === 'number') && typeof value === 'string' && !Number.isNaN(Number(value))) {
      out[field] = Number(value);
    } else {
      out[field] = value;
    }
  }
  return out;
}

const INT64_TAG = 1;
const FLOAT_TAG = 2;
const STR_TAG = 3;
const BOOL_TAG = 4;
const INT32_TAG = 5;


export class JSQL {
  constructor(opts = {}) {
    this._flushThreshold = opts.flushThreshold || 5000;
    this._buffer = {};
    this._bufferSize = 0;
    this._tableNames = new Set();
    this._schemas = {};
    this._txId = undefined;
    this._autoPlugins = opts.modules !== false;

    this._plugins = [];
    this._hooks = {
      beforeInsert: [], afterInsert: [],
      beforeUpdate: [], afterUpdate: [],
      beforeDelete: [], afterDelete: [],
      beforeFind: [], afterFind: [],
      beforeCreateTable: [], afterCreateTable: [],
      beforeDropTable: [], afterDropTable: [],
      beforeFlush: [], afterFlush: [],
      beforeCount: [], afterCount: [],
      onStart: [], onStop: []
    };
    this._eventListeners = [];
    if (this._autoPlugins && typeof globalThis.__jsqlLoadModules === 'function') {
      globalThis.__jsqlLoadModules(this);
    }
  }

  use(plugin, opts) {
    if (typeof plugin === 'string') {
      throw new Error('use: builtin plugin names require the Node plugin runtime; pass a plugin object');
    }
    if (typeof plugin === 'function') {
      plugin = { install: plugin };
    }
    if (opts && plugin && typeof plugin === 'object') {
      plugin.config = Object.assign({}, plugin.config || {}, opts);
    }
    if (plugin.hooks) {
      for (const [event, fn] of Object.entries(plugin.hooks)) {
        if (this._hooks[event]) {
          this._hooks[event].push(fn);
        }
      }
    }
    if (typeof plugin.install === 'function') {
      plugin.install(this, this._buildCtx(plugin));
    }
    if (typeof plugin.onEvent === 'function') {
      this._eventListeners.push(plugin.onEvent);
    }
    this._plugins.push(plugin);
    return this;
  }

  _buildCtx(plugin) {
    const self = this;
    return {
      name: plugin.name || 'anonymous',
      engine: this,
      plugin,
      on(hook, fn) { return self.on(hook, fn); },
      onEvent(fn) { return self.onEvent(fn); },
      emit(eventName, data) { self._emit(eventName, data); },
      tables() { return Array.from(self._tableNames); },
      hasTable(name) { return self._tableNames.has(name); },
      getTableSchema(name) { return self._schemas[name] || null; }
    };
  }

  on(event, fn) {
    if (this._hooks[event]) {
      this._hooks[event].push(fn);
    }
    return this;
  }

  onEvent(fn) {
    this._eventListeners.push(fn);
    return this;
  }

  _emit(eventName, data) {
    for (const fn of this._eventListeners) {
      try { fn(eventName, data); } catch (e) { /* ignore */ }
    }
  }

  _runHooks(hookName, args) {
    const hooks = this._hooks[hookName];
    if (!hooks || hooks.length === 0) return true;
    for (const fn of hooks) {
      const r = fn(...args);
      if (r === false) return false;
      if (r !== undefined && args.length > 0) {
        args[0] = r;
      }
    }
    return true;
  }

  async start() {
    await this._initWasm();
    jsql_reset();
    this._runHooks('onStart', []);
    this._emit('start', {});
  }

  // audit17 U1-10：browser.mjs 在 Node 下也能初始化 —— Node 的 fetch 不支持 file://，
  // 默认 init() 会对 file URL 抛 "fetch failed"；这里用 fs 读 wasm 字节直接实例化。
  // 浏览器环境保持原来的 fetch/流式实例化路径。
  async _initWasm() {
    const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;
    if (!isNode) { await init(); return; }
    try {
      const fs = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const wasmPath = fileURLToPath(new URL('./jsql_neo_wasm_bg.wasm', import.meta.url));
      await init({ module_or_path: fs.readFileSync(wasmPath) });
    } catch (e) {
      const err = new Error(
        `jsql-neo wasm/browser.mjs: 在 Node 下加载 wasm 失败（${e && e.message}）。` +
        `Node 环境推荐使用主入口 require('jsql-neo')；browser.mjs 仅面向浏览器/打包器场景。`
      );
      err.cause = e;
      throw err;
    }
  }

  _pkOf(table) {
    const schema = this._schemas[table];
    if (!schema) return null;
    for (const [k, def] of Object.entries(schema)) {
      const isPk = (typeof def === 'string' && /\bprimary\s+key\b/i.test(def))
        || !!(def && typeof def === 'object' && (def.primaryKey || def.primary_key));
      if (isPk) return k;
    }
    return null;
  }

  _pkAutoIncrement(table) {
    const schema = this._schemas[table];
    const pk = this._pkOf(table);
    if (!pk || !schema) return false;
    const def = schema[pk];
    if (typeof def === 'string') return /\bauto_?increment\b/i.test(def);
    return !!(def && def.autoIncrement);
  }

  _coercePkId(table, id) {
    const schema = this._schemas[table];
    const pk = this._pkOf(table);
    if (!schema || !pk) return id;
    const def = schema[pk];
    let t = null;
    if (typeof def === 'string') t = def.toLowerCase();
    else if (def && typeof def === 'object' && def.type) t = String(def.type).toLowerCase();
    if (isIntegerType(t)) {
      try { return normalizeIntegerInput(id, t); } catch { return id; }
    }
    return id;
  }

  _findRawById(table, id) {
    const pk = this._pkOf(table);
    if (pk) {
      // 显式拒绝负 id：自增主键场景下会落到 jsql_find(filter) 或 u64 参数，统一语义（issue #35）。
      const nid = Number(id);
      if (Number.isFinite(nid) && nid < 0) throw new Error('id must be a non-negative number');
      const filter = {};
      filter[pk] = this._coercePkId(table, id);
      const r = safeJsonParse(jsql_find(table, bigintStringify(filter), 1, 0));
      if (r && r.error) return r;
      return Array.isArray(r) && r.length > 0 ? r[0] : null;
    }
    // 无主键表：内部行 id 是 1-based 序列号。负值会被 WASM 的 u64 参数静默回绕，
    // 这里显式拒绝（与 native 端的负 id 校验对齐）。
    const nid = Number(id);
    if (Number.isFinite(nid) && nid < 0) throw new Error('id must be a non-negative number');
    return safeJsonParse(jsql_find_by_id(table, BigInt(id)));
  }

  _seqIdByPk(table, id) {
    // 负 id 会被后续 BigInt(seq) -> u64 静默回绕（updateById/removeById 等），显式拒绝（issue #35）。
    const nid0 = Number(id);
    if (Number.isFinite(nid0) && nid0 < 0) throw new Error('id must be a non-negative number');
    const pk = this._pkOf(table);
    if (pk) {
      const filter = {};
      filter[pk] = this._coercePkId(table, id);
      const r = safeJsonParse(jsql_find(table, bigintStringify(filter), 1, 0));
      if (Array.isArray(r) && r.length > 0) return r[0].id;
      return null;
    }
    return Number(id);
  }

  async _insertBatch(table, rows) {
    const schema = this._schemas[table];
    if (schema) {
      rows = rows.map(row => normalizeRowForRust(table, schema, row));
    }
    const r = safeJsonParse(jsql_insert_json(table, bigintStringify(rows)));
    if (r && r.error) throw new Error(r.error);
    if (r && Array.isArray(r) && !this._pkAutoIncrement(table)) {
      const pk = this._pkOf(table);
      if (pk) {
        return r.map((seq, i) => {
          const row = rows[i];
          return (row && row[pk] !== undefined && row[pk] !== null) ? row[pk] : seq;
        });
      }
    }
    return r;
  }

  async _flush() {
    if (!this._runHooks('beforeFlush', [])) return null;
    const flushed = {};
    for (const [table, rows] of Object.entries(this._buffer)) {
      if (rows.length === 0) continue;
      const r = await this._insertBatch(table, rows);
      flushed[table] = r;
    }
    this._buffer = {};
    this._bufferSize = 0;
    this._runHooks('afterFlush', []);
    return flushed;
  }

  async flush() {
    await this._flush();
  }

  async insert(table, data) {
    const arr = Array.isArray(data) ? data : [data];
    if (!this._runHooks('beforeInsert', [table, arr])) return [];
    if (arr.length > 1) {
      await this._flush();
      let result;
      for (let i = 0; i < arr.length; i += this._flushThreshold) {
        const chunk = arr.slice(i, i + this._flushThreshold);
        const r = await this._insertBatch(table, chunk);
        if (r && r.error) throw new Error(r.error);
        if (!result) result = r;
      }
      this._emit('insert', { table, count: arr.length, ids: result });
      this._runHooks('afterInsert', [table, arr, result]);
      return result;
    }
    if (!this._buffer[table]) this._buffer[table] = [];
    this._buffer[table].push(arr[0]);
    this._bufferSize++;
    const flushed = await this._flush();
    const result = flushed && flushed[table] ? flushed[table] : null;
    this._emit('insert', { table, count: arr.length, ids: result });
    this._runHooks('afterInsert', [table, arr, result]);
    return result;
  }

  async insertMany(table, data) {
    return this.insert(table, data);
  }

  async createTable(name, schema) {
    await this._flush();
    if (typeof schema === 'string') schema = parseSchemaString(schema);
    if (!this._runHooks('beforeCreateTable', [name, schema])) return null;
    const r = safeJsonParse(jsql_create_table(name, JSON.stringify(mapNativeSchema(schema))));
    if (r && r.ok === false) throw new Error(r.error || 'create table failed');
    this._tableNames.add(name);
    this._schemas[name] = typeof schema === 'string' ? mapNativeSchema(schema) : schema;
    this._emit('createTable', { name, schema });
    this._runHooks('afterCreateTable', [name, schema]);
    return r;
  }

  async addColumn(table, name, def) {
    await this._flush();
    const mapped = mapNativeSchema({ [name]: def })[name];
    const r = safeJsonParse(jsql_add_column(table, name, JSON.stringify(mapped)));
    if (r && r.ok === false) throw new Error(r.error || 'add column failed');
    if (!this._schemas[table]) this._schemas[table] = {};
    this._schemas[table][name] = mapped;
    this._emit('addColumn', { table, name, def: mapped });
    return r;
  }

  async dropTable(name) {
    await this._flush();
    if (!this._runHooks('beforeDropTable', [name])) return null;
    const r = safeJsonParse(jsql_drop_table(name));
    if (r && r.ok === false) throw new Error(r.error || 'drop table failed');
    this._tableNames.delete(name);
    delete this._schemas[name];
    this._emit('dropTable', { name });
    this._runHooks('afterDropTable', [name]);
    return r;
  }

  async findById(table, id) {
    await this._flush();
    if (!this._runHooks('beforeFind', [table, { id }])) return null;
    const r = this._findRawById(table, id);
    if (r && r.error) throw new Error(r.error);
    this._runHooks('afterFind', [table, { id }, r]);
    const schema = this._schemas[table];
    if (schema && r && typeof r === 'object') return restoreRow(r, schema);
    return r;
  }

  async find(table, filter, opts = {}) {
    await this._flush();
    if (!this._runHooks('beforeFind', [table, { filter, opts }])) return [];
    const filterStr = filter ? bigintStringify(filter) : '';
    // WASM 端 jsql_find 的 limit/offset 是 usize（无符号），负数会经 wasm-bindgen
    // 静默回绕成巨大值，导致空结果或溢出。在 JS 绑定层先行校验（同 native_client.js）。
    // 未传 limit 时不做隐式截断（与 Node WASM 客户端 1e9 哨兵一致）。
    let { limit = 1e9, offset = 0 } = opts;
    limit = Number(limit);
    offset = Number(offset);
    if (!Number.isFinite(limit) || limit < 0) throw new Error('limit must be a non-negative number');
    if (!Number.isFinite(offset) || offset < 0) throw new Error('offset must be a non-negative number');
    limit = Math.trunc(limit);
    offset = Math.trunc(offset);
    const r = safeJsonParse(jsql_find(table, filterStr, limit, offset));
    if (r && r.error) throw new Error(r.error);
    this._runHooks('afterFind', [table, { filter, opts }, r]);
    const schema = this._schemas[table];
    if (schema && Array.isArray(r)) return r.map(row => restoreRow(row, schema));
    return r;
  }

  async count(table) {
    await this._flush();
    this._runHooks('beforeCount', [table]);
    const r = parseInt(jsql_count(table), 10);
    const n = isNaN(r) ? 0 : r;
    this._runHooks('afterCount', [table, n]);
    return n;
  }

  async updateByIds(table, entries) {
    const schema = this._schemas[table];
    const pairs = [];
    for (const [id, data] of entries) {
      const seq = this._seqIdByPk(table, id);
      if (seq !== null) pairs.push([seq, schema ? normalizeRowForRust(table, schema, data) : data]);
    }
    if (!this._runHooks('beforeUpdate', [table, pairs])) return;
    await this._flush();
    const r = safeJsonParse(jsql_update_by_ids(table, bigintStringify(pairs)));
    if (r && r.error) throw new Error(r.error);
    this._emit('update', { table, entries: pairs, result: r });
    this._runHooks('afterUpdate', [table, pairs, r]);
    return r;
  }

  async removeByIds(table, ids) {
    if (!this._runHooks('beforeDelete', [table, ids])) return;
    await this._flush();
    const seqs = ids.map(id => this._seqIdByPk(table, id)).filter(s => s !== null);
    const r = safeJsonParse(jsql_remove_by_ids(table, JSON.stringify(seqs)));
    if (r && r.error) throw new Error(r.error);
    this._emit('delete', { table, ids: seqs, result: r });
    this._runHooks('afterDelete', [table, ids, r]);
    return r;
  }

  async findByIds(table, ids) {
    await this._flush();
    if (!this._runHooks('beforeFind', [table, { ids }])) return null;
    let r;
    if (this._pkOf(table)) {
      r = ids.map(id => this._findRawById(table, id)).filter(x => x !== null && !(x && x.error));
    } else {
      r = safeJsonParse(jsql_find_by_ids(table, JSON.stringify(ids)));
    }
    if (r && r.error) throw new Error(r.error);
    this._runHooks('afterFind', [table, { ids }, r]);
    const schema = this._schemas[table];
    if (schema && Array.isArray(r)) return r.map(row => restoreRow(row, schema));
    return r;
  }

  findByIdsRaw(table, ids) {
    return this.findByIds(table, ids);
  }

  async updateById(table, id, data) {
    if (!this._runHooks('beforeUpdate', [table, id, data])) return;
    await this._flush();
    const seq = this._seqIdByPk(table, id);
    if (seq === null) return null;
    const schema = this._schemas[table];
    const payload = schema ? normalizeRowForRust(table, schema, data) : data;
    const r = safeJsonParse(jsql_update_by_id(table, BigInt(seq), bigintStringify(payload)));
    if (r && r.ok === false) throw new Error(r.error || 'update failed');
    this._emit('update', { table, id, data });
    this._runHooks('afterUpdate', [table, id, data, r]);
    return r;
  }

  async removeById(table, id) {
    if (!this._runHooks('beforeDelete', [table, id])) return;
    await this._flush();
    const seq = this._seqIdByPk(table, id);
    if (seq === null) return null;
    const r = safeJsonParse(jsql_remove_by_id(table, BigInt(seq)));
    if (r && r.ok === false) throw new Error(r.error || 'remove failed');
    this._emit('delete', { table, id });
    this._runHooks('afterDelete', [table, id, r]);
    return r;
  }

  // ---------- 对象 API 补齐（对齐 Node 侧 WASM/NATIVE 客户端同一原语） ----------

  async update(table, filter, updates) {
    const rows = await this.find(table, filter || {}, { limit: 1e9 });
    const pk = this._pkOf(table);
    let count = 0;
    for (const row of rows) {
      const id = pk ? row[pk] : row.id;
      await this.updateById(table, id, updates || {});
      count++;
    }
    return count;
  }

  async removeWhere(table, filter) {
    const rows = await this.find(table, filter || {}, { limit: 1e9 });
    const pk = this._pkOf(table);
    const ids = rows
      .map(r => (pk ? r[pk] : r.id))
      .filter(id => id !== undefined && id !== null);
    if (ids.length) await this.removeByIds(table, ids);
    return { ok: true, count: ids.length };
  }

  async remove(table, filter, options = {}) {
    const rows = await this.find(table, filter || {}, { limit: 1e9 });
    const multi = !!(options && options.multi === true);
    const targets = multi ? rows : rows.slice(0, 1);
    const pk = this._pkOf(table);
    const ids = targets
      .map(r => (pk ? r[pk] : r.id))
      .filter(id => id !== undefined && id !== null);
    if (ids.length) await this.removeByIds(table, ids);
    return { ok: true, count: ids.length };
  }

  async softDelete() {
    throw unsupported('SOFT DELETE', 'the core engine has no soft-delete (`_deleted`) marker');
  }

  async restore() {
    throw unsupported('RESTORE', 'the core engine has no soft-delete (`_deleted`) marker');
  }

  async truncate(table) {
    const rows = await this.find(table, {}, { limit: 1e9 });
    const pk = this._pkOf(table);
    const ids = rows
      .map(r => (pk ? r[pk] : r.id))
      .filter(id => id !== undefined && id !== null);
    if (ids.length) await this.removeByIds(table, ids);
    return ids.length;
  }

  async renameTable(oldName, newName) {
    if (oldName === newName) return this.hasTable(oldName);
    if (!this.hasTable(oldName)) throw new Error(`ER_NO_SUCH_TABLE: ${oldName}`);
    if (this.hasTable(newName)) throw new Error(`ER_TABLE_EXISTS_ERROR: ${newName}`);
    const schema = this.getTableSchema(oldName);
    const rows = await this.find(oldName, {}, { limit: 1e9 });
    await this.createTable(newName, schema);
    if (rows.length) await this.insertMany(newName, rows);
    await this.dropTable(oldName);
    return true;
  }

  async stats() {
    const tables = (await this.getTables()) || [];
    const tableStats = {};
    let totalRows = 0;
    for (const name of tables) {
      let rowCount = 0;
      try { rowCount = await this.count(name); } catch (_) { rowCount = 0; }
      const schema = this.getTableSchema(name) || {};
      tableStats[name] = {
        rowCount,
        columns: Object.keys(schema).length,
        primaryKey: this._pkOf(name),
      };
      totalRows += rowCount;
    }
    return {
      tables: tables.length,
      totalRows,
      tableStats,
      engine: (this.constructor && this.constructor.name) || 'unknown',
    };
  }

  createIndex(table, columns, opts = {}) {
    const cols = Array.isArray(columns) ? columns.slice() : [columns];
    const name = String((opts && opts.name) || cols.join('_'));
    if (!this._indexDefs) this._indexDefs = new Map();
    this._indexDefs.set(name.toLowerCase(), { table, columns: cols, name });
    return { table, columns: cols, name };
  }

  dropIndex(table, name) {
    if (!this._indexDefs) return { dropped: false };
    const lower = String(name).toLowerCase();
    if (this._indexDefs.has(lower)) { this._indexDefs.delete(lower); return { dropped: true }; }
    for (const [k, v] of this._indexDefs) {
      if (v.table === table && v.columns.some(c => String(c).toLowerCase() === lower)) {
        this._indexDefs.delete(k);
        return { dropped: true };
      }
    }
    return { dropped: false };
  }

  async insertColumns(table, columns, opts = {}) {
    const names = Object.keys(columns || {});
    let rows = 0;
    for (const name of names) {
      const col = columns[name];
      const n = Array.isArray(col) ? col.length
        : (col && col.offsets instanceof Uint32Array ? col.offsets.length - 1 : -1);
      if (n < 0) throw new TypeError(`insertColumns: unsupported column for '${name}'`);
      if (rows === 0) rows = n;
      else if (n !== rows) throw new Error(`insertColumns: column '${name}' length mismatch`);
    }
    const out = [];
    for (let i = 0; i < rows; i++) {
      const row = {};
      for (const name of names) row[name] = columns[name][i];
      out.push(row);
    }
    return this.insertMany(table, out);
  }

  async exists(table, filter) {
    const rows = await this.find(table, filter || {}, { limit: 1 });
    return Array.isArray(rows) && rows.length > 0;
  }

  query() {
    throw unsupported('SQL query', 'the SQL compiler is not bundled in the browser build');
  }

  prepare() {
    throw unsupported('prepare', 'the SQL compiler is not bundled in the browser build');
  }

  async vectorSearch(table, column, query, options = {}) {
    const { k = 10, metric = 'cosine', filter = null } = options || {};
    const rows = await this.find(table, filter || {}, { limit: 1e9 });
    const toVec = (v) => {
      if (Array.isArray(v)) return v.map(Number);
      if (typeof v === 'string') { try { return JSON.parse(v).map(Number); } catch { return null; } }
      return null;
    };
    const q = toVec(query);
    if (!Array.isArray(q)) throw new Error('vectorSearch: invalid query vector');
    const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
    const norm = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0));
    const hits = [];
    for (const row of rows) {
      if (!row || row[column] === undefined || row[column] === null) continue;
      const v = toVec(row[column]);
      if (!Array.isArray(v) || v.length !== q.length) continue;
      const dist = metric === 'euclidean'
        ? Math.sqrt(v.reduce((s, x, i) => s + (x - q[i]) ** 2, 0))
        : 1 - (dot(v, q) / (norm(v) * norm(q) || 1));
      hits.push({ row, distance: dist });
    }
    hits.sort((x, y) => x.distance - y.distance);
    return hits.slice(0, k);
  }

  async beginTx() {
    await this._flush();
    const r = safeJsonParse(jsql_begin_tx());
    if (r && r.ok === false) throw new Error(r.error || 'begin transaction failed');
    this._txId = r.txId;
    return r.txId;
  }

  async commitTx(txId) {
    const r = safeJsonParse(jsql_commit_tx(String(txId)));
    if (r && r.ok === false) throw new Error(r.error || 'commit transaction failed');
    return true;
  }

  async rollbackTx(txId) {
    const r = safeJsonParse(jsql_rollback_tx(String(txId)));
    if (r && r.ok === false) throw new Error(r.error || 'rollback transaction failed');
    return true;
  }

  async beginTransaction() {
    return this.beginTx();
  }

  async commit() {
    if (this._txId === undefined) return true;
    const r = await this.commitTx(this._txId);
    this._txId = undefined;
    return r;
  }

  async rollback() {
    if (this._txId === undefined) return true;
    const r = await this.rollbackTx(this._txId);
    this._txId = undefined;
    return r;
  }

  async hasTable(name) {
    return this._tableNames.has(name);
  }

  async getTables() {
    return Array.from(this._tableNames);
  }

  async getTableSchema(name) {
    return this._schemas[name] || null;
  }

  async stop() {
    await this._flush();
    this._runHooks('onStop', []);
    this._emit('stop', {});
  }
}

