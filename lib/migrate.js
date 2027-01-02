/*
 * Migration tools: mysqldump import, JSON import/export, CSV import/export.
 *
 * Works against any engine exposing:
 *   hasTable(name) / getTableSchema(name) / find(name, {}, {limit, offset})
 *   createTable(name, schema) / insert(name, rows) / executeSQL(sql, ...)
 * (Database instances and the jsql-neo MySQL server engine both qualify.)
 */

const fs = require('fs');
const path = require('path');
const { splitStatements, executeSQL } = require('./sql');
const { parseFieldShorthand } = require('./database');
const bigintJson = require('./bigint_json');
const { createError } = require('./errors');

// audit10 G9 #699：迁移载荷的生产方/格式版本标识。
const PRODUCER_NAME = 'jsql-neo';
const PRODUCER_VERSION = require('../package.json').version;
const MIGRATION_FORMAT_VERSION = 1;
const RESERVED_PAYLOAD_KEY = (k) => typeof k === 'string' && k.startsWith('__');

// 体积护栏（CWE-770）：与 lib/sql.js 的 DEFAULT_MAX_SQL_LENGTH 同风格。
// 可用 opts.maxInputSize / opts.maxRows 覆盖；传 Infinity 关闭；chunkSize 控制每批 insert 行数。
const DEFAULT_MAX_CSV_LENGTH = 64 * 1024 * 1024;  // 64 MiB
const DEFAULT_MAX_JSON_LENGTH = 64 * 1024 * 1024;
const DEFAULT_MAX_SQL_LENGTH = 64 * 1024 * 1024;  // 与 lib/sql.js 保持一致
const DEFAULT_MAX_ROWS = 2_000_000;             // 200 万行
const DEFAULT_MAX_STATEMENTS = 200_000;          // dump 文件最多允许 20 万条语句
const DEFAULT_CHUNK_SIZE = 1000;

function normalizeSchema(schema) {
  const out = {};
  // 表级约束清单与软删开关不是列定义，逐列拷贝时必须原样保留，否则复合唯一组/二级索引/软删标记往返丢失。
  const SPECIAL_KEYS = ['__uniqueGroups__', '__indexes__', '_softDelete'];
  for (const [name, def] of Object.entries(schema || {})) {
    if (SPECIAL_KEYS.includes(name)) { out[name] = def; continue; }
    const d = typeof def === 'string' ? parseFieldShorthand(def.toLowerCase()) : { ...def };
    if (!d.type) d.type = typeof d === 'object' ? 'any' : 'string';
    if (d.type === 'int' || d.type === 'bigint' || d.type === 'smallint' || d.type === 'tinyint') d.type = 'integer';
    // #483：text/varchar/char 是导出 schema 携带的原始文本子类型，往返后必须可区分
    if (d.type === 'double' || d.type === 'real' || d.type === 'decimal' || d.type === 'numeric') d.type = 'float';
    if (d.type === 'bool') d.type = 'boolean';
    // #483：列长度是 schema 的既有约束，不能无条件删除；maxLength 别名仅在缺失 length 时回迁
    if (d.length == null && d.maxLength != null) { d.length = d.maxLength; delete d.maxLength; }
    out[name] = d;
  }
  return out;
}

// E/07：两个索引/唯一组清单按 JSON 指纹取并集。
function _listUnion(targetList, payloadList) {
  const seen = new Set();
  const out = [];
  for (const list of [targetList, payloadList]) {
    for (const item of (list || [])) {
      const key = JSON.stringify(item);
      if (!seen.has(key)) { seen.add(key); out.push(item); }
    }
  }
  return out;
}

// E/07：覆盖导入时，把目标库已演进、载荷未携带的列/索引并入重建 schema，
// 避免 dropTable + 按载荷 createTable 静默丢弃目标侧新增列与索引。
function mergeEvolvedSchema(target, payload) {
  if (!target || typeof target !== 'object') return payload;
  const out = { ...payload };
  for (const [k, def] of Object.entries(target)) {
    if (k === '__indexes__' || k === '__uniqueGroups__') continue;
    if (!(k in out)) out[k] = def;
  }
  out.__indexes__ = _listUnion(target.__indexes__, payload.__indexes__);
  out.__uniqueGroups__ = _listUnion(target.__uniqueGroups__, payload.__uniqueGroups__);
  return out;
}

// E/07：列出目标侧有、载荷没有的演进结构（列/索引/唯一组），供导入结果告警。
function diffEvolvedSchema(target, payload) {
  const columns = [], indexes = [], groups = [];
  if (target && typeof target === 'object') {
    for (const k of Object.keys(target)) {
      if (k === '__indexes__' || k === '__uniqueGroups__') continue;
      if (!(k in (payload || {}))) columns.push(k);
    }
    const has = (list, item) => (list || []).some(x => JSON.stringify(x) === JSON.stringify(item));
    for (const item of (target.__indexes__ || [])) {
      if (!has(payload.__indexes__, item)) indexes.push(item);
    }
    for (const item of (target.__uniqueGroups__ || [])) {
      if (!has(payload.__uniqueGroups__, item)) groups.push(item);
    }
  }
  return { columns, indexes, groups };
}

function serializeValue(v) {
  // #235：NULL 与空串必须可区分（MySQL 约定 NULL 写 \N）；字面量 \N 反向转义
  if (v === null || v === undefined) return '\\N';
  if (v === '\\N') return '\\\\N';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function parseValue(str, type) {
  if (str === '\\\\N') return '\\N';   // 字面量 \N 的转义形式
  if (str === '\\N') return null;   // #235：显式 NULL 标记
  if (str === null || str === undefined) return null;
  // 允许直接传入列定义对象：DECIMAL 在引擎里 type 可能归一成 'number'，
  // 但 numericType/rawType 仍标注 decimal/numeric，需要据此区分定点数与浮点数。
  const def = (type && typeof type === 'object') ? type : null;
  const t = String(def ? (def.type || '') : (type || 'string')).toLowerCase();
  const nt = String(def && (def.numericType || def.rawType) || '').toLowerCase();
  const isDecimal = t === 'decimal' || t === 'numeric' || nt === 'decimal' || nt === 'numeric';
  if (str === '') return (t === 'string' || t === 'text' || t === 'varchar' || t === 'char') ? '' : null;
  if (t === 'integer' || t === 'int' || t === 'bigint') {
    const s = str.trim();
    if (!/^[-+]?\d+$/.test(s)) return str;
    try {
      const b = BigInt(s);
      // #235：>2^53 用 BigInt 精确保留，不能先过 Number
      return (b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)) ? Number(b) : b;
    } catch (e) { return str; }
  }
  // DECIMAL/NUMERIC 必须保留原始十进制字符串：走 Number() 会触发 IEEE754 舍入，
  // 分位与末位精度静默丢失；列类型归一交给引擎按标度处理。浮点列才转 Number。
  if (isDecimal) return str;
  if (t === 'float' || t === 'double' || t === 'number') return Number.isFinite(Number(str)) ? Number(str) : str;
  if (t === 'boolean') {
    const s = str.toLowerCase();
    if (['1', 'true', 'yes', 'y'].includes(s)) return true;
    if (['0', 'false', 'no', 'n'].includes(s)) return false;
    return str;
  }
  if (t === 'object' || t === 'array') {
    try { return JSON.parse(str); } catch (e) { return str; }
  }
  if (t === 'any') {
    // audit14 C-04：any 列承载结构化值，CSV 导出侧按 JSON.stringify 落盘；
    // 导入时对 JSON 形态的载荷还原回对象/数组，纯文本仍保持字符串。
    const trimmed = str.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try { return JSON.parse(trimmed); } catch (e) { return str; }
    }
    return str;
  }
  return str;
}

/**
 * #481：惰性逐行解析。importFromCSV 边取边分批写入，避免把整个文件物化成 rows 数组。
 * 解析前的体积/行数护栏与 parseCSV 完全一致。
 */
function* parseCSVStream(text, opts = {}) {
  if (typeof text !== 'string') {
    throw new Error('parseCSV: csv must be a string');
  }
  // 带 BOM 的 UTF-8 文件：去掉 BOM，否则首列表头会变成 \uFEFFid
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const maxLen = opts.maxInputSize == null ? DEFAULT_MAX_CSV_LENGTH : opts.maxInputSize;
  if (typeof maxLen === 'number' && Number.isFinite(maxLen) && text.length > maxLen) {
    throw new Error(
      `CSV text too large: ${text.length} chars exceeds limit of ${maxLen} ` +
      `(raise opts.maxInputSize to allow larger input)`
    );
  }
  const maxRows = opts.maxRows == null ? DEFAULT_MAX_ROWS : opts.maxRows;
  const isFiniteMaxRows = typeof maxRows === 'number' && Number.isFinite(maxRows);

  let rowsSeen = 0;
  const emitRow = () => {
    if (isFiniteMaxRows && rowsSeen + 1 > maxRows) {
      throw new Error(
        `CSV too many rows: ${rowsSeen + 1} exceeds limit of ${maxRows} ` +
        `(raise opts.maxRows or split the file)`
      );
    }
    rowsSeen++;
    const r = row;
    row = [];
    return r;
  };
  // 把 `field += c` 改为数组收集中间 join —— 与 splitStatements 同修 O(n²)
  let fieldBuf = [];
  const flushField = () => { const s = fieldBuf.join(''); fieldBuf.length = 0; return s; };
  let row = [];
  let inQuotes = false;
  // A23-S8-09：记录当前行是否含引号包裹的字段。单列引号空字段 `""` 是显式空字符串
  // 单元格，应作为一行保留；不能与零字段的真空行混同丢弃。
  let rowQuoted = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { fieldBuf.push('"'); i += 2; continue; }
        inQuotes = false;
        i++;
        continue;
      }
      fieldBuf.push(c);
      i++;
      continue;
    }
    if (c === '"' && fieldBuf.length === 0) { inQuotes = true; rowQuoted = true; i++; continue; }
    if (c === ',') { row.push(flushField()); i++; continue; }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(flushField());
      if (row.length > 1 || row[0] !== '' || rowQuoted) yield emitRow();
      else row = [];
      rowQuoted = false;
      i++;
      continue;
    }
    fieldBuf.push(c);
    i++;
  }
  // #482：EOF 时引号仍未闭合属于格式错误，不能静默把换行并进字段
  if (inQuotes) {
    const line = text.slice(0, i).split('\n').length;
    throw new Error(
      `CSV unterminated quoted field at line ${line}, position ${i} ` +
      `(a quoted field must be closed before end of input)`
    );
  }
  if (fieldBuf.length > 0 || row.length > 0 || rowQuoted) {
    row.push(flushField());
    if (row.length > 1 || row[0] !== '' || rowQuoted) yield emitRow();
  }
}

function parseCSV(text, opts = {}) {
  return [...parseCSVStream(text, opts)];
}

function toCSV(rows, columns) {
  // S10-09：rows 必须为数组；columns 缺省时按首行对象键推断，非数组结构化拒绝，
  // 避免在 for...of / columns.map 上抛裸 TypeError（与 parseCSV 入参校验对称）。
  if (!Array.isArray(rows)) {
    throw createError('ER_PARSE_ERROR', 'toCSV: rows must be an array');
  }
  if (columns === undefined || columns === null) {
    const sample = rows[0];
    columns = sample && typeof sample === 'object' && !Array.isArray(sample)
      ? Object.keys(sample)
      : [];
  } else if (!Array.isArray(columns)) {
    throw createError('ER_PARSE_ERROR', 'toCSV: columns must be an array');
  }
  const lines = [csvLine(columns, columns)];
  for (const r of rows) lines.push(csvLine(r, columns));
  return lines.join('\n') + '\n';
}

function csvLine(row, columns) {
  const escape = (v) => {
    const s = serializeValue(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return columns.map((c, i) => escape(Array.isArray(row) ? row[i] : row[c])).join(',');
}

/**
 * 分页遍历整表，避免 `find(table, {}, { limit: 1e9 })` 把整表读进内存。
 * onRow 每批回调一次（rows 数组）。
 */
async function iterateTable(engine, table, opts, onRows) {
  const chunkSize = opts.chunkSize != null ? opts.chunkSize : DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new Error('chunkSize must be a positive integer');
  const maxRows = opts.maxRows == null ? Infinity : opts.maxRows;
  let offset = 0;
  let total = 0;
  for (;;) {
    const rows = await engine.find(table, {}, { limit: chunkSize, offset });
    if (!Array.isArray(rows) || rows.length === 0) break;
    if (rows.length > chunkSize) throw new Error('engine.find() ignored the limit option');
    total += rows.length;
    if (total > maxRows) throw new Error(`export exceeded maxRows limit of ${maxRows}`);
    await onRows(rows);
    offset += rows.length;
    if (rows.length < chunkSize) break;
  }
  return total;
}

function writeChunk(stream, text) {
  return new Promise((resolve, reject) => {
    stream.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.end(() => resolve());
  });
}

/* ---------- JSON ---------- */

async function exportTableToJSON(engine, table, options = {}) {
  // 优先取随行持久化的完整 schema（含 __uniqueGroups__ / __indexes__ 清单），
  // 不支持该口径的引擎回退 getTableSchema。
  const schema = typeof engine.getPersistedTableSchema === 'function'
    ? engine.getPersistedTableSchema(table)
    : await engine.getTableSchema(table);
  if (!schema) throw new Error(`Table '${table}' does not exist`);
  // 已提交视图：活动事务内不取未提交写入；引擎不暴露该口径时回退 find()。
  let rows = typeof engine.getCommittedRows === 'function'
    ? engine.getCommittedRows(table)
    : await engine.find(table, {}, { limit: 1e9, offset: 0 });
  // 与 backup() 同一选项名 includeSoftDeleted；JSON 导出默认排除软删除行。
  if (!options.includeSoftDeleted) rows = rows.filter(r => !(r && r._deleted));
  return { table, schema, rows };
}

async function exportAllToJSON(engine, tables, options) {
  const opts = Array.isArray(tables) ? options : (tables || options);
  const list = Array.isArray(tables) ? tables : await engine.getTables();
  const out = {};
  for (const t of list) out[t] = await exportTableToJSON(engine, t, opts);
  // audit10 G9 #699：载荷顶层写入生产包版本/格式号，导入侧可据此做兼容判定与迁移提示。
  out.__meta__ = {
    producer: PRODUCER_NAME,
    producerVersion: PRODUCER_VERSION,
    formatVersion: MIGRATION_FORMAT_VERSION,
    exportedAt: new Date().toISOString()
  };
  return out;
}

async function importFromJSON(engine, data, opts = {}) {
  const overwrite = !!(opts && opts.overwrite);
  let tables;
  if (typeof data === 'string') {
    // JSON.parse 吞超长输入也会打爆堆 —— 先加体积护栏，错误带位置
    const maxLen = opts.maxInputSize == null ? DEFAULT_MAX_JSON_LENGTH : opts.maxInputSize;
    if (typeof maxLen === 'number' && Number.isFinite(maxLen) && data.length > maxLen) {
      throw new Error(
        `JSON text too large: ${data.length} chars exceeds limit of ${maxLen} ` +
        `(raise opts.maxInputSize to allow larger input)`
      );
    }
    try { tables = bigintJson.parse(data); }
    catch (e) {
      throw new Error(`importFromJSON: invalid JSON: ${e.message}`);
    }
  } else {
    tables = data;
  }
  // #476：契约是「表名 → { schema, rows }」映射，顶层数组既不能用下标当表名，也不能静默零导入
  if (Array.isArray(tables)) {
    throw new Error('importFromJSON: invalid import payload: expected an object map of tables, got an array');
  }
  // 兼容单表形状：exportTableToJSON 返回 { table, schema, rows }
  if (tables && !Array.isArray(tables) && typeof tables === 'object'
      && tables.table && tables.schema && !tables[tables.table]) {
    const single = tables;
    tables = {};
    tables[single.table] = single;
  }
  // E/02：识别 db.backup() 产出的 __jsql_backup__ 信封（{ __jsql_backup__, schema, views, tables }），
  // 按 db.restore() 同口径解包 tables（行数组）与 schema（持久化表结构）；views 由引擎自身口径还原。
  if (tables && !Array.isArray(tables) && typeof tables === 'object'
      && tables.__jsql_backup__ && tables.tables && typeof tables.tables === 'object'
      && !Array.isArray(tables.tables)) {
    const schemaMap = tables.schema && typeof tables.schema === 'object' ? tables.schema : {};
    const unwrapped = {};
    for (const [name, rows] of Object.entries(tables.tables)) {
      unwrapped[name] = { schema: schemaMap[name], rows };
    }
    tables = unwrapped;
  }
  const created = [];
  const errors = [];
  let skipped = 0;
  let inserted = 0;
  const result = { created, inserted, errors, skipped: 0 };
  // audit10 G9 #699：保留载荷顶层的生产方/格式元信息，供调用方做来源版本判定。
  if (tables && tables.__meta__ && typeof tables.__meta__ === 'object') {
    result.source = { ...tables.__meta__ };
  }

  // #479/#478：先校验整批 payload，非法条目进 errors 通道（strict 下直接抛错，且尚未写入任何表）
  const valid = [];
  for (const [name, t] of Object.entries(tables || {})) {
    if (RESERVED_PAYLOAD_KEY(name)) continue;   // __meta__ 等元信息键不是表
    if (!t || !t.schema) {
      if (opts.strict) throw new Error(`importFromJSON: table '${name}': missing schema`);
      errors.push({ table: name, reason: 'missing schema', type: t === null ? 'null' : typeof t });
      skipped++;
      continue;
    }
    if (t.rows !== undefined && !Array.isArray(t.rows)) {
      if (opts.strict) throw new Error(`importFromJSON: table '${name}': rows must be an array (got ${typeof t.rows})`);
      errors.push({ table: name, reason: 'rows must be an array', type: typeof t.rows });
      skipped++;
      continue;
    }
    valid.push([name, t]);
  }

  // #361：整批导入包事务，任一张表失败即回滚本次全部 DDL/DML。
  // 引擎不提供 begin/commit/rollback 时退回补偿清理（删本次新建表、还原被覆盖表）。
  const canTx = typeof engine.begin === 'function' && typeof engine.commit === 'function'
    && typeof engine.rollback === 'function';
  let txActive = false;
  if (canTx) {
    try { engine.begin(); txActive = true; }
    catch (_) { /* 调用方已有事务，改用补偿清理 */ }
  }
  const touched = [];
  try {
    for (const [name, t] of valid) {
      let backup = null;
      let mergedSchema = normalizeSchema(t.schema);
      if (engine.hasTable(name)) {
        if (!overwrite) throw new Error(`Table '${name}' already exists; pass { overwrite: true } to replace it`);
        if (!txActive) {
          backup = { schema: engine.getTableSchema(name), rows: await engine.find(name, {}, { limit: 1e9, offset: 0 }) };
        }
        // E/07：覆盖重建前并入目标库已演进的列/索引，并在结果里告警保留了哪些目标侧结构。
        const targetSchema = typeof engine.getPersistedTableSchema === 'function'
          ? engine.getPersistedTableSchema(name)
          : engine.getTableSchema(name);
        const evolved = diffEvolvedSchema(targetSchema, mergedSchema);
        mergedSchema = mergeEvolvedSchema(targetSchema, mergedSchema);
        if (evolved.columns.length || evolved.indexes.length || evolved.groups.length) {
          (result.warnings = result.warnings || []).push({
            kind: 'schemaEvolved',
            table: name,
            retainedColumns: evolved.columns,
            retainedIndexes: evolved.indexes,
            retainedUniqueGroups: evolved.groups
          });
        }
        await engine.dropTable(name);
      }
      touched.push({ name, backup });
      await engine.createTable(name, mergedSchema);
      created.push(name);
      if (Array.isArray(t.rows) && t.rows.length > 0) {
        // #454：只保留目标 schema 内的列，schema 外的幽灵字段不得写进存储行。
        const schemaCols = new Set(Object.keys(mergedSchema));
        const ghostCols = new Set();
        // E/05：内部状态键（_deleted / _deletedAt / _id 等下划线前缀）随行保留，
        // 不能被当幽灵列剥掉，否则软删行往返后复活成可见活动行。
        const keepInternal = (k) => k.startsWith('_');
        // 分块 insert —— 避免全量 rows.map 先攒再 insert
        const chunkSize = opts.chunkSize != null ? opts.chunkSize : DEFAULT_CHUNK_SIZE;
        for (let i = 0; i < t.rows.length; i += chunkSize) {
          const chunk = t.rows.slice(i, i + chunkSize).map(r => {
            const out = {};
            for (const k of Object.keys(r)) {
              if (schemaCols.has(k) || keepInternal(k)) out[k] = r[k];
              else ghostCols.add(k);
            }
            return out;
          });
          const ids = await engine.insert(name, chunk);
          inserted += Array.isArray(ids) ? ids.length : chunk.length;
        }
        if (ghostCols.size > 0) {
          (result.warnings = result.warnings || []).push({
            kind: 'unknownColumn',
            columns: [...ghostCols].slice(0, 50)
          });
          if (opts.strictColumns) throw new Error(`importFromJSON: columns not in schema: ${[...ghostCols].join(', ')}`);
        }
      }
    }
    if (txActive) engine.commit();
    result.inserted = inserted;
    result.skipped = skipped;
    return result;
  } catch (e) {
    if (txActive) {
      try { engine.rollback(); } catch (_) { /* 不覆盖原始异常 */ }
    } else {
      for (const { name, backup } of touched.reverse()) {
        try {
          if (engine.hasTable(name)) await engine.dropTable(name);
          if (backup) {
            await engine.createTable(name, backup.schema);
            if (backup.rows && backup.rows.length > 0) await engine.insert(name, backup.rows);
          }
        } catch (_) { /* 尽力补偿，不覆盖原始异常 */ }
      }
    }
    throw e;
  }
}

/* ---------- CSV ---------- */

async function exportTableToCSV(engine, table) {
  const schema = await engine.getTableSchema(table);
  if (!schema) throw new Error(`Table '${table}' does not exist`);
  const columns = Object.keys(schema);
  // E/04：与导入侧 #481 流式口径对称，按 chunk 分块遍历，不再一次 find(limit:1e9)
  // 把整表行物化成一个 rows 数组；公开 API 仍返回完整 CSV 字符串，但行集合不整体驻留内存。
  const parts = [csvLine(columns, columns) + '\n'];
  await iterateTable(engine, table, {}, async (rows) => {
    for (const row of rows) parts.push(csvLine(row, columns) + '\n');
  });
  return parts.join('');
}

async function importFromCSV(engine, table, csv, opts = {}) {
  // getTableSchema 对缺失表抛 1146；导入路径需要「无 schema」态继续走下面的
  // auto-create / 友好报错分支，这里按 null 兼容回退。
  let schema = opts.schema;
  if (!schema) {
    try { schema = await engine.getTableSchema(table); } catch (_) { schema = null; }
  }
  // audit7 H6-48：overwrite 与 JSON 导入同口径——已存在的目标表先替换，
  // 否则重复导入备份必然撞上已存在表。
  if (opts.overwrite && typeof engine.dropTable === 'function' && engine.hasTable(table)) {
    await engine.dropTable(table);
  }
  // #362/#454：行宽、幽灵列、重复表头统一走 warnings 通道，strictRows 决定是否中止
  const warnings = [];
  // #481：流式解析，不再 parseCSV 一次性物化整份文件
  const iter = parseCSVStream(csv, opts);
  let columns;
  let start = 0;
  if (opts.header !== false) {
    const first = iter.next();
    if (first.done) return { inserted: 0 };
    columns = first.value;
    start = 1;
  } else if (schema) {
    columns = Object.keys(schema);
  } else {
    const first = iter.next();
    if (first.done) return { inserted: 0 };
    columns = first.value.map((_, i) => 'col' + (i + 1));
  }
  // #477：重复表头让后列静默覆盖前列，必须显式告警（列名 + 出现位置）
  const firstIndex = new Map();
  const dupMap = new Map();
  columns.forEach((c, j) => {
    if (firstIndex.has(c)) {
      if (!dupMap.has(c)) dupMap.set(c, [firstIndex.get(c)]);
      dupMap.get(c).push(j);
    } else firstIndex.set(c, j);
  });
  if (dupMap.size > 0) {
    for (const [column, indices] of dupMap) warnings.push({ kind: 'duplicateHeader', column, indices });
    if (opts.strictRows) {
      throw new Error(`CSV duplicate header column(s): ${[...dupMap.keys()].join(', ')}`);
    }
  }
  if (!engine.hasTable(table)) {
    if (!schema) {
      throw new Error(
        `Table '${table}' does not exist. Create it first, or supply a schema to auto-create it: ` +
        `(1) Node API: pass opts.schema; ` +
        `(2) CLI: place a schema file named <file>.csv.schema.json next to the CSV, ` +
        `e.g. {"id":"integer primary key","name":"string"}; ` +
        `(3) create the table beforehand (CREATE TABLE ${table} (...)), then re-run the import.`
      );
    }
    await engine.createTable(table, normalizeSchema(schema));
  }
  // #454：按目标表 schema 做白名单投影；schema 外的未知列不得写进存储行。
  const liveSchema = schema || (await (async () => {
    try { return await engine.getTableSchema(table); } catch (_) { return null; }
  })());
  const schemaCols = liveSchema ? new Set(Object.keys(liveSchema)) : new Set();
  // 主键字段定位：空值主键此前只按字面量列名 `id` 剔除，非 `id` 主键保留空串主键，多行空行撞 1062。
  const pkField = liveSchema
    ? Object.keys(liveSchema).find(f => {
        const def = liveSchema[f] || {};
        return !!(def.primaryKey || def.primary === true);
      })
    : null;
  // audit16 J-09：SQL 标识符在默认排序规则下大小写不敏感；表头大小写变体按折叠后的列名映射到 schema 原列名。
  const schemaByLower = new Map();
  if (liveSchema) {
    for (const k of Object.keys(liveSchema)) schemaByLower.set(String(k).toLowerCase(), k);
  }
  const chunkSize = opts.chunkSize != null ? opts.chunkSize : DEFAULT_CHUNK_SIZE;
  let inserted = 0;
  let rowNo = start;
  let batch = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const rows = batch.map(b => b.data);
    try {
      const ids = await engine.insert(table, rows);
      inserted += Array.isArray(ids) ? ids.length : rows.length;
    } catch (e) {
      // 与 Database#importCSV 同一口径：批量插入被某一行的类型非法值拖垮时，
      // 退化为逐行插入，坏行记入 warnings 跳过，其余行继续入库，不再整批回滚。
      for (const { data, row: rno } of batch) {
        try {
          const ids = await engine.insert(table, [data]);
          inserted += Array.isArray(ids) ? ids.length : 1;
        } catch (e2) {
          if (warnings.length < 50) warnings.push({
            row: rno,
            code: e2.code || e2.errno || 'ER_TRUNCATED_WRONG_VALUE',
            message: e2.message,
          });
        }
      }
    }
    batch = [];
  };
  for (const raw of iter) {
    rowNo++;
    if (raw.length !== columns.length) {
      const kind = raw.length > columns.length ? 'extra' : 'missing';
      const n = Math.abs(raw.length - columns.length);
      if (warnings.length < 50) warnings.push({ row: rowNo, kind, count: n, expected: columns.length, actual: raw.length });
      if (opts.strictRows) throw new Error(`CSV row ${rowNo}: expected ${columns.length} fields, got ${raw.length}`);
    }
    const row = {};
    for (let j = 0; j < columns.length; j++) {
      // audit16 J-09：先按精确名匹配，未命中再按大小写折叠匹配；命中后写入 schema 原列名，
      // 避免 _pruneRowToSchema 按精确键名裁剪时把折叠后的小写键丢掉。
      const matchedCol = schemaCols.has(columns[j])
        ? columns[j]
        : schemaByLower.get(String(columns[j]).toLowerCase());
      if (liveSchema && !matchedCol) {
        // #454：schema 外的幽灵列丢弃，记入 warnings（与 #362 行宽告警同一通道）。
        if (warnings.length < 50) warnings.push({ row: rowNo, kind: 'unknownColumn', column: columns[j] });
        if (opts.strictColumns) throw new Error(`CSV row ${rowNo}: column '${columns[j]}' is not in table schema`);
        continue;
      }
      const colDef = liveSchema && liveSchema[matchedCol] ? liveSchema[matchedCol] : null;
      row[matchedCol || columns[j]] = parseValue(raw[j], colDef || 'string');
    }
    // 空值主键处理：自增主键（或无显式主键、沿用旧口径回退到 `id`）删除空值后交引擎兜底；
    // 非自增主键留空会落成 NULL 主键 / 撞重复键，跳过该行并告警，不写入空主键行。
    if (pkField) {
      const pkVal = row[pkField];
      if (pkVal === null || pkVal === undefined || pkVal === '') {
        const pkDef = liveSchema && liveSchema[pkField] ? liveSchema[pkField] : null;
        const pkAutoInc = !!(pkDef && (pkDef.autoIncrement || pkDef.autoIncrementation));
        delete row[pkField];
        if (!pkAutoInc) {
          if (warnings.length < 50) warnings.push({ row: rowNo, kind: 'emptyPrimaryKey', column: pkField });
          if (opts.strictRows) throw new Error(`CSV row ${rowNo}: empty primary key '${pkField}'`);
          continue;
        }
      }
    } else if (row.id === null || row.id === undefined || row.id === '') {
      delete row.id;
    }
    batch.push({ data: row, row: rowNo });
    if (batch.length >= chunkSize) await flush();
  }
  await flush();
  const out = { inserted };
  if (warnings.length > 0) out.warnings = warnings;
  return out;
}

/* ---------- mysqldump ---------- */

async function importDump(engine, sqlText, opts = {}) {
  // splitStatements 自身有体积护栏，但这里要让用户能通过 opts.maxInputSize 覆盖，
  // 还要额外加「语句数量」护栏 —— 64 MiB 里可能塞几百万条小 INSERT，每条都合法但合起来打爆堆。
  const maxLen = opts.maxInputSize == null ? DEFAULT_MAX_SQL_LENGTH : opts.maxInputSize;
  const splitOpts = { maxLength: maxLen };
  const statements = splitStatements(sqlText, splitOpts);

  const maxStmts = opts.maxStatements == null ? DEFAULT_MAX_STATEMENTS : opts.maxStatements;
  if (typeof maxStmts === 'number' && Number.isFinite(maxStmts) && statements.length > maxStmts) {
    throw new Error(
      `SQL dump too many statements: ${statements.length} exceeds limit of ${maxStmts} ` +
      `(raise opts.maxStatements or split the dump file)`
    );
  }

  const created = [];
  let inserted = 0;
  const errors = [];
  for (const raw of statements) {
    const stmt = raw.trim();
    if (!stmt) continue;
    if (stmt.startsWith('--') || stmt.startsWith('#')) continue;
    const upper = stmt.toUpperCase();
    if (upper.startsWith('LOCK ') || upper.startsWith('UNLOCK ')) continue;
    if (upper.startsWith('/*!')) continue;
    if (upper.startsWith('SET ') && opts.skipSet !== false) continue;
    // mysqldump --databases 头部固定带库级 CREATE DATABASE / USE；本引擎不支持
    // 多库，按兼容噪声跳过，与 LOCK/SET 同口径，不把它计入 errors。
    if (upper.startsWith('CREATE DATABASE') || upper.startsWith('USE ')) continue;
    // A23-S8-03：--overwrite 与 JSON/CSV 导入同口径——CREATE TABLE 命中已存在表时
    // 先按同名表 DROP 再重建，避免 .sql dump 重复导入仍报 Table already exists。
    if (upper.startsWith('CREATE TABLE') && opts.overwrite &&
      typeof engine.hasTable === 'function' && typeof engine.dropTable === 'function') {
      const createMatch = stmt.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"\[]?([A-Za-z_$][\w$]*)[`"\]]?/i);
      if (createMatch && engine.hasTable(createMatch[1])) {
        await engine.dropTable(createMatch[1]);
      }
    }
    try {
      const r = await executeSQL(engine, stmt, { safety: false });
      if (r && r.type === 'createTable') created.push(r.table);
      if (r && r.type === 'insert') inserted += (r.ids || []).length || r.affectedRows || 0;
    } catch (e) {
      if (opts.strict) throw e;
      errors.push({ sql: stmt.slice(0, 120), error: e.message });
    }
  }
  return { created, inserted, errors };
}

async function importDumpFile(engine, filePath, opts = {}) {
  // 先看文件大小再决定是否读 —— 避免 fs.readFileSync 把超大 dump 一次性吃进堆
  const maxLen = opts.maxInputSize == null ? DEFAULT_MAX_SQL_LENGTH : opts.maxInputSize;
  const stat = fs.statSync(filePath);
  if (typeof maxLen === 'number' && Number.isFinite(maxLen) && stat.size > maxLen) {
    throw new Error(
      `Dump file too large: ${stat.size} bytes exceeds limit of ${maxLen} ` +
      `(raise opts.maxInputSize or split the file)`
    );
  }
  const text = fs.readFileSync(filePath, 'utf8');
  return importDump(engine, text, opts);
}

async function exportToFile(engine, table, filePath, opts = {}) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.json' && ext !== '.csv') {
    throw new Error('Unsupported export format (use .json or .csv): ' + filePath);
  }
  // E/01：与 API 路径 exportTableToJSON 同口径，优先取随行持久化的完整 schema
  // （含 __uniqueGroups__ / __indexes__ 清单），否则 CLI 单文件导出会丢掉表级约束。
  const schema = typeof engine.getPersistedTableSchema === 'function'
    ? engine.getPersistedTableSchema(table)
    : await engine.getTableSchema(table);
  if (!schema) throw new Error(`Table '${table}' does not exist`);
  const columns = Object.keys(schema);
  // #480：与 Database#exportCSV 对齐，递归创建缺失的父目录
  // A20-S8-11：父级是普通文件（或不可写）时裸 EEXIST 不易定位，翻译成可读的路径错误。
  const outDir = path.dirname(filePath);
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      throw new Error(`Output path's parent is not a directory: '${outDir || '.'}' (it exists as a file; choose a different output path).`);
    }
    throw new Error(`Cannot create output directory for '${filePath}': ${e.message}`);
  }
  const stream = fs.createWriteStream(filePath, { encoding: 'utf8' });
  // 防止磁盘写满等异步错误在 write 回调之外变成未捕获异常
  stream.on('error', () => {});
  let bytes = 0;
  const write = async (text) => {
    bytes += Buffer.byteLength(text, 'utf8');
    await writeChunk(stream, text);
  };
  try {
    if (ext === '.json') {
      await write(
        '{\n  "table": ' + bigintJson.stringify(table) +
        ',\n  "schema": ' + bigintJson.stringify(schema, 2) +
        ',\n  "rows": [\n'
      );
      let first = true;
      await iterateTable(engine, table, opts, async (rows) => {
        let buf = '';
        for (const row of rows) {
          buf += (first ? '    ' : ',\n    ') + bigintJson.stringify(row);
          first = false;
        }
        await write(buf);
      });
      await write('\n  ]\n}\n');
    } else {
      await write(csvLine(columns, columns) + '\n');
      await iterateTable(engine, table, opts, async (rows) => {
        let buf = '';
        for (const row of rows) buf += csvLine(row, columns) + '\n';
        await write(buf);
      });
    }
    await closeStream(stream);
    return bytes;
  } catch (e) {
    stream.destroy();
    try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
    throw e;
  }
}

module.exports = {
  normalizeSchema,
  parseCSV,
  parseCSVStream,
  toCSV,
  csvLine,
  iterateTable,
  exportTableToJSON,
  exportAllToJSON,
  importFromJSON,
  exportTableToCSV,
  importFromCSV,
  importDump,
  importDumpFile,
  exportToFile,
};
