// © Vexify 2026 All Rights Reserved.
/**
 * JSQL Table — 表操作引擎 v2.0
 * B-Tree 自动索引、日期类型、错误码、外键 CASCADE、长度/精度校验
 */

const Query = require('./query');
const BTree = require('./btree');
const { createRowCache } = require('./row_cache');
const { validateDateType, now } = require('./date-types');
const { isKnownColumnType, columnTypeOf } = require('./column_types');
const { createError, JSQL_Error } = require('./errors');
const { ObjectId, valuesEqual, arrayIncludesValue, orAnyElement, anyElementRange } = require('./objectid');
const bigintJson = require('./bigint_json');
const { normalizeVectorString } = require('./vector');

// S10-12：不传 db 独立构造的 Table 可做纯内存 CRUD；缺 db 时写入侧的脏标记 /
// 变更事件 / WAL 回投交给空操作桩，避免访问 undefined._markDirty 抛内部 TypeError。
// 外键 / 改名 / 附加库等需要真实引擎的路径仍要求 db 存在，不在桩内伪造能力。
const NULL_DB = {
    _markDirty() {},
    _emitChange() {},
    _walLogUpsert() {},
    _walLogRemove() {},
    _walLogReplaceTable() {},
    _tables: undefined,
    _indexRegistry: undefined,
    _attached: undefined
};

// A23-S13-05：对象 schema 用 dimension / dim 别名声明向量维度时，统一归一到标准字段
// vectorDim；别名键从表定义中移除，使自省 / 持久化 / 重开校验只读 vectorDim 的上层能取到维度。
function normalizeVectorDef(def) {
    if (def && typeof def === 'object' && !Array.isArray(def) && def.type === 'vector') {
        if (def.vectorDim === undefined) {
            const alt = def.dimension !== undefined ? def.dimension : def.dim;
            if (alt !== undefined) def.vectorDim = alt;
        }
        if (def.dimension !== undefined) delete def.dimension;
        if (def.dim !== undefined) delete def.dim;
    }
    return def;
}

// ---------------------------------------------------------------------------
// DEFAULT 表达式求值（Issue #72）
//
// 此前只有字符串 'CURRENT_TIMESTAMP' 被特判成 now()，其他函数式默认值
// （'NOW()'、'NOW(6)'、'LOCALTIMESTAMP' 等）会被原样当成列值塞进数据行，
// 随后被日期校验当作非法日期，报出误导性的 "Incorrect date value: '<列名>'"。
// 这里统一按字符串形态识别：
//   • CURRENT_TIMESTAMP / NOW[(n)] / LOCALTIMESTAMP[(n)] / LOCALTIME[(n)]
//     → 当前时间戳（MySQL 语义）
//   • 其他「函数调用形式」的默认值 → 明确报不支持，而不是拿列名当值
//   • 普通字面量（'abc'、'0'、'{}' 等）→ 原样返回，保持向后兼容
// 注意：JS 侧 `default: () => ...` 的函数仍在调用处直接 dv()。
// ---------------------------------------------------------------------------
const NOW_DEFAULT_RE = /^(?:CURRENT_TIMESTAMP|NOW|LOCALTIMESTAMP|LOCALTIME)\s*(?:\(\s*\d*\s*\))?$/i;
const FUNC_CALL_DEFAULT_RE = /^[A-Za-z_$][\w$]*\s*\([\s\S]*\)$/;

/**
 * 唯一键的「归一化比较键」（Issue #245）。
 *
 * 背景：等值比较走大小写折叠（lib/sql.js 的 ciEq，默认 utf8mb4_general_ci
 * 大小写不敏感），而 UNIQUE 校验走原始值的严格相等 —— 两套口径从未统一。
 * 结果是 `e VARCHAR(10) UNIQUE` 上 'a' 与 'A' 能共存，而 `WHERE e='a'`
 * 又能同时命中两行，唯一约束形同虚设。
 *
 * MySQL 的 UNIQUE 索引按列的排序规则比较，utf8mb4_general_ci 下
 * 'a' 与 'A' 是同一个键值，第二条 INSERT 必须报 1062。
 *
 * 规则：
 *   · 字符串 → 折叠大小写（toLowerCase），与 ciEq 一致；
 *   · BINARY / VARBINARY / BLOB 类型列 → 保持原样（字节敏感）；
 *   · 其它值（数字、布尔、BigInt、null）→ 原样。
 */
function uniqueCompareKey(value, def) {
    if (typeof value !== 'string') return value;
    const d = (def && typeof def === 'object') ? def : null;
    const t = String((d ? d.type : def) || '').toLowerCase();
    if (t === 'binary' || t === 'varbinary' || t === 'blob' || t === 'longblob'
        || t === 'mediumblob' || t === 'tinyblob') {
        return value;   // 二进制列按字节比较，区分大小写
    }
    // audit12 C/09：显式 COLLATE *_bin / *_binary 排序规则列同样按字节敏感；
    // 默认（无 collation 或 *_ci）仍折叠大小写，保持既有 CI 口径。
    const coll = String((d && d.collation) || '').toLowerCase();
    if (/(?:_bin|_binary)$/.test(coll) || coll === 'binary') return value;
    return value.toLowerCase();
}

function resolveDefaultValue(dv, fieldName) {
    if (typeof dv === 'function') return dv();
    if (typeof dv !== 'string') return dv;
    const expr = dv.trim();
    if (NOW_DEFAULT_RE.test(expr)) return now();
    if (FUNC_CALL_DEFAULT_RE.test(expr)) {
        throw new JSQL_Error(1235,
            `Unsupported default expression '${expr}' for column '${fieldName}'`);
    }
    return dv;
}

/**
 * 解析向量列声明的维度：优先 vectorDim，兼容 dimension / dim 别名。
 * A22-S13-04：向量列必须声明正整数维度；缺省返回 undefined 由调用侧拒绝。
 */
function resolveVectorDim(def) {
    const d = def.vectorDim !== undefined ? def.vectorDim
        : (def.dimension !== undefined ? def.dimension : def.dim);
    return d;
}

/** 向量列维度声明是否合法（正整数）。 */
function isValidVectorDim(d) {
    return d !== undefined && d !== null && Number.isInteger(Number(d)) && Number(d) >= 1;
}

// ---------------------------------------------------------------------------
// 64 位整数（Issue #38）
//
// JS 的 number 只能精确表示 |v| <= 2^53-1。integer/int/bigint 列原先用
// Number(v) 归一，>2^53 的输入（无论 number 还是十进制字符串）都会被静默
// 截断成 53 位浮点，SQL 路径则因为字面量被解析成 BigInt 而报 1292 —— 两条
// 路径行为不一致且都丢精度。
//
// 现在的语义：
//   • BigInt 输入      → 精确接受（在 int64 范围内）；
//   • 十进制字符串输入 → 精确解析成 BigInt，安全范围内仍存成 number（兼容旧行为）；
//   • 超安全范围的 number → 明确报 1292（调用方在 JS 层就已丢精度，不能静默入库）；
//   • 超出 int64 范围 → 明确报 1292（持久化格式是 8 字节有符号整数）。
// ---------------------------------------------------------------------------
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const SAFE_INT_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_INT_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const DECIMAL_INT_RE = /^[+-]?\d+$/;
/**
 * 从持久化的 CHECK SQL 文本重新编译判定函数（Issue #70）。
 * 惰性 require 避免 table.js ↔ sql.js 的加载顺序耦合。
 * 编译失败直接抛错：约束无法重建时必须显式失败，不能静默丢弃。
 */
function compileCheckSql(sqlText) {
    const { compileCheckExpr } = require('./sql');
    return compileCheckExpr(sqlText);
}


function integerError(type, v) {
    return createError('ER_TRUNCATED_WRONG_VALUE', type, v);
}

/**
 * 把已经确认是十进制整数的字符串/BigInt 归一成 number（安全范围内）或 BigInt。
 * 超出 int64 抛 1292，避免持久化时被 BigInt64 写入静默回绕。
 */
function normalizeInteger(v, type) {
    let b;
    if (typeof v === 'bigint') b = v;
    else {
        try { b = BigInt(v); } catch (_) { throw integerError(type, v); }
    }
    if (b < INT64_MIN || b > INT64_MAX) throw integerError(type, b.toString());
    if (b >= SAFE_INT_MIN && b <= SAFE_INT_MAX) return Number(b);
    return b;
}

/**
 * DECIMAL(p,s) 精度/标度口径校验：
 *   整数部分位数 ≤ p - s；总位数 ≤ p。
 * 与字符长度无关（'9999999999.99' 是 13 个字符，但 DECIMAL(12,2) 合法）。
 * 非十进制形态（指数、null）不在这里判，交由既有数值归一/归一失败路径处理。
 */
function decimalWithinRange(raw, def) {
    const p = def.decimalPrecision != null ? def.decimalPrecision : def.precision;
    const s = def.decimalScale != null ? def.decimalScale : def.scale;
    if (p == null) return true;
    let v = raw;
    if (v === null || v === undefined) return true;
    if (typeof v === 'bigint') v = v.toString();
    if (typeof v === 'number') { if (!Number.isFinite(v)) return true; v = String(v); }
    v = String(v).trim();
    if (v === '') return true;
    const body = v.startsWith('-') || v.startsWith('+') ? v.slice(1) : v;
    if (!/^\d+(\.\d+)?$/.test(body)) return true;
    const dot = body.indexOf('.');
    const intPart = dot >= 0 ? body.slice(0, dot) : body;
    const fracPart = dot >= 0 ? body.slice(dot + 1) : '';
    const intDigits = (intPart.replace(/^0+/, '') || '0').length;
    const totalDigits = intDigits + fracPart.replace(/0+$/, '').length;
    if (intDigits > p - (s != null ? s : 0)) return false;
    if (totalDigits > p) return false;
    return true;
}

/**
 * 会被 _compileMatcher 编译成快路径的操作符。
 *
 * 收录标准：语义简单、求值廉价，且能在编译期确定目标值。
 * 不在表内的操作符（$inSub / $elemMatch / $textSearch / $expr / 作为值级
 * 逻辑的 $and $or $not …）走退回路径，逐字段交给 _matchOperator，语义不变。
 */
const FAST_MATCH_OPS = new Set([
    '$eq', '$ne', '$gt', '$gte', '$lt', '$lte',
    '$in', '$nin', '$between', '$exists', '$isNull',
    '$startsWith', '$endsWith', '$contains', '$type', '$size', '$all',
]);

function isSafeRegex(pattern) {
    if (typeof pattern !== 'string') return false;
    if (pattern.length > 256) return false;
    const groups = [];
    let i = 0;
    const n = pattern.length;
    while (i < n) {
        const c = pattern[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[') {
            while (i < n && pattern[i] !== ']') i++;
            i++;
            continue;
        }
        if (c === '(') {
            const nxt = pattern[i + 1];
            if (nxt === '?') {
                const t = pattern[i + 2];
                if (t === ':') {
                    groups.push({ hasQuant: false, hasAlt: false });
                    i += 3;
                    continue;
                }
                if (t === '=' || t === '!') {
                    let depth = 1, j = i + 3;
                    for (; j < n && depth > 0; j++) {
                        if (pattern[j] === '\\') { j++; continue; }
                        if (pattern[j] === '(') depth++;
                        else if (pattern[j] === ')') depth--;
                    }
                    i = j;
                    continue;
                }
                if (t === '<') {
                    const u = pattern[i + 3];
                    if (u === '=' || u === '!') {
                        let depth = 1, j = i + 4;
                        for (; j < n && depth > 0; j++) {
                            if (pattern[j] === '\\') { j++; continue; }
                            if (pattern[j] === '(') depth++;
                            else if (pattern[j] === ')') depth--;
                        }
                        i = j;
                        continue;
                    }
                    const gt = pattern.indexOf('>', i + 3);
                    if (gt === -1) return false;
                    groups.push({ hasQuant: false, hasAlt: false });
                    i = gt + 1;
                    continue;
                }
                return false;
            }
            groups.push({ hasQuant: false, hasAlt: false });
            i++;
            continue;
        }
        if (c === ')') {
            const g = groups.pop();
            if (!g) return false;
            let qi = i + 1;
            let quant = null;
            if (pattern[qi] === '+' || pattern[qi] === '*' || pattern[qi] === '?') {
                quant = pattern[qi];
            } else if (pattern[qi] === '{') {
                const close = pattern.indexOf('}', qi);
                if (close === -1) return false;
                quant = pattern.slice(qi, close + 1);
                qi = close + 1;
            }
            if (quant && (g.hasQuant || g.hasAlt)) return false;
            i = qi;
            continue;
        }
        if (c === '+' || c === '*' || c === '?') {
            if (groups.length > 0) groups[groups.length - 1].hasQuant = true;
            i++;
            continue;
        }
        if (c === '{' && /[0-9]/.test(pattern[i + 1] || '')) {
            const close = pattern.indexOf('}', i);
            if (close === -1) return false;
            if (groups.length > 0) groups[groups.length - 1].hasQuant = true;
            i = close + 1;
            continue;
        }
        if (c === '|') {
            if (groups.length > 0) groups[groups.length - 1].hasAlt = true;
            i++;
            continue;
        }
        i++;
    }
    return groups.length === 0;
}

class Table {
    constructor(name, schema, db) {
        this._name = name;
        this._schema = schema;
        this._db = db || NULL_DB;
        // 行级懒加载缓存（仅 hybrid/disk 目录模式启用）；普通模式下为 null，
        // `_rows` 就是普通数组。
        this._rowCache = null;
        this.__rows = [];
        this._indexes = {};          // 旧版 hash 索引（兼容）
        this._btrees = {};           // B-Tree 索引 { fieldName: BTree }
        this._uniqueIndexes = [];    // CREATE UNIQUE INDEX 注册的（复合）唯一索引
        this._autoIncrement = 0;
        this._dirty = false;
        this._hooks = {
            beforeInsert: [], afterInsert: [],
            beforeUpdate: [], afterUpdate: [],
            beforeRemove: [], afterRemove: []
        };
        this._softDelete = false;
        this._computedFields = {};

        // 行级脏标记（仅 hybrid/disk 目录模式使用）：刷盘时只写变更行，
        // 不再整表重写。`_dirtyUpserts` 存行对象引用（更新是原地修改，
        // 取用时的值即最新值），`_dirtyDeletes` 存被删除的主键值。
        this._dirtyUpserts = new Set();
        this._dirtyDeletes = new Set();
        this._dirtyAll = false;

        // 列式存储缓存（一键转换）。`_rows` 始终是权威数据；列存只是
        // 「每个字段一个数组」的查询加速视图，任何写入都会把它置空，
        // 因此不可能出现两份数据不一致。
        this._columnar = null;

        this._primaryKey = null;
        this._pkIndex = null;
        this._autoIncrementField = null;
        // U4-08：一张表可以有多个自增列（如 PG 的 id SERIAL + big BIGSERIAL），
        // 每个自增列各自维护独立序列；_autoIncrementField 保留首个自增列供旧逻辑/元数据使用。
        this._autoIncrementFields = [];
        this._autoIncrementCounters = {};
        this._foreignKeys = [];
        this._checkConstraints = [];
        this._defaults = {};
        this._dateFields = {};       // { fieldName: 'date'|'datetime'|'timestamp' }

        // #198：先收集全部主键列，构造结束后再决定单列主键还是复合主键
        this._primaryKeys = [];
        for (const [field, def] of Object.entries(schema)) {
            // schema 字段名归一化：驼峰 primaryKey/autoIncrement 与下划线
            // primary_key/auto_increment 两种写法都要认。
            //
            // 此前这里只认驼峰，而 native_client 在交给 Rust 之前会归一化
            // （lib/native_client.js 里 primary_key → primaryKey）。结果：
            // README 与官方示例用的下划线写法，在 native 下正常，在纯 JS 下
            // **静默失效** —— 自增 id 不生成，find({id:1}) 永远返回空，
            // 而且不报任何错。这是纯 JS 与 native 的行为分歧。
            if (def && typeof def === 'object' && !Array.isArray(def)) {
                normalizeVectorDef(def);
                if (def.primary_key !== undefined && def.primaryKey === undefined) def.primaryKey = def.primary_key;
                if (def.auto_increment !== undefined && def.autoIncrement === undefined) def.autoIncrement = def.auto_increment;
                if (def.primary_key !== undefined) delete def.primary_key;
                if (def.auto_increment !== undefined) delete def.auto_increment;
            }
            // A22-S13-04：向量列必须在 schema 层声明正整数维度；缺省维度直接拒绝建表，
            // 而不是在写入路径上跳过维度校验、放行任意维度向量。
            if (def && typeof def === 'object' && def.type === 'vector') {
                const vd = resolveVectorDim(def);
                if (!isValidVectorDim(vd)) {
                    throw new Error(
                        `VECTOR column '${field}' requires a positive integer dimension, e.g. VECTOR(3)`);
                }
                def.vectorDim = Number(vd);
            }
            const isPk = !!(def.primaryKey || def.primary === true);
            if (isPk) this._primaryKeys.push(field);
            // A23-S12-06：列类型词汇表与 WASM/NATIVE 绑定层（核心 Rust 枚举）对齐，
            // 未知类型在建表期即拒绝，避免三引擎同一 schema 一端建表成功一端报错。
            if (!isKnownColumnType(def)) {
                throw createError('ER_PARSE_ERROR', `unknown column type '${columnTypeOf(def)}' in column '${field}'`);
            }
            if (def.autoIncrement) {
                if (this._autoIncrementField === null) this._autoIncrementField = field;
                this._autoIncrementFields.push(field);
                this._autoIncrementCounters[field] = 0;
                if (isPk) this._primaryKey = field;
            }
            if (def.default !== undefined) {
                this._defaults[field] = def.default;
            }
            this._registerChecks(field, def);
            // 同一子列可挂多个外键（def.foreignKeys 数组）；def.foreignKey 为向后兼容的首条。
            const fkDefs = Array.isArray(def.foreignKeys) && def.foreignKeys.length
              ? def.foreignKeys
              : (def.foreignKey ? [def.foreignKey] : []);
            for (const fkDef of fkDefs) {
                const entry = {
                    field,
                    table: fkDef.table,
                    refField: fkDef.field || 'id',
                    onDelete: fkDef.onDelete || 'restrict',
                    onUpdate: fkDef.onUpdate || 'restrict',
                };
                if (fkDef.name) entry.name = fkDef.name;
                this._foreignKeys.push(entry);
            }
            if (def.computed) {
                this._computedFields[field] = def.computed;
            }
            // 日期类型
            if (['date', 'datetime', 'timestamp', 'time'].includes(def.type)) {
                this._dateFields[field] = def.type;
            }
        }

        // MySQL 口径：每张表至多一个 AUTO_INCREMENT 列（内部隐式主键 id 不计入）。
        const aiDeclared = Object.keys(schema).filter(k => schema[k] && schema[k].autoIncrement && !schema[k].__implicit);
        if (aiDeclared.length > 1) throw createError('ER_WRONG_FIELD_WITH_GROUP');

        if (schema._softDelete) {
            this._softDelete = true;
        }

        // #198：单列主键维持既有 O(1) 索引；复合主键转为复合唯一组按元组判重
        if (this._primaryKeys.length === 1) {
            this._primaryKey = this._primaryKeys[0];
        } else if (this._primaryKeys.length > 1) {
            this._primaryKey = null;
            const columns = this._primaryKeys.slice();
            this._uniqueIndexes.push({ name: 'PRIMARY', columns, key: columns.join('\u001f') });
        }
        // #205：表级 UNIQUE(a,b) 由解析层登记为复合唯一组，不能拆成单列唯一
        if (Array.isArray(schema.__uniqueGroups__)) {
            for (const cols of schema.__uniqueGroups__) {
                const key = cols.join('\u001f');
                if (!this._uniqueIndexes.some(u => u.key === key)) {
                    this._uniqueIndexes.push({ name: null, columns: cols.slice(), key });
                }
            }
            delete schema.__uniqueGroups__;
        }
        // #475：非唯一二级索引定义随 schema 落盘，重载时先建空 Map，
        // 之后 _loadRows 再按行重建位置；此前索引元数据重启即静默丢失。
        if (Array.isArray(schema.__indexes__)) {
            for (const col of schema.__indexes__) {
                if (schema[col] && !this._indexes[col]) this.createIndex(col);
            }
            delete schema.__indexes__;
        }

        this._pkIndex = this._primaryKey ? new Map() : null;
        this._cachedSchemaFields = Object.keys(schema).filter(f => f !== '_softDelete');
        this._cachedDateFields = Object.keys(this._dateFields);
        this._cachedUniqueFields = this._cachedSchemaFields.filter(f => schema[f].unique);
        this._cachedRequiredFields = this._cachedSchemaFields.filter(f => schema[f].required);
        // #245：需要按「折叠大小写后的键」做唯一性判定的列
        this._ciUniqueFields = this._cachedUniqueFields.slice();
        this._ciUnique = {};        // field -> Map(foldedKey -> count)
        this._autoCreateBTrees();
    }

    // `_rows` 通过访问器暴露：任何整体替换（_loadRows / truncate / WAL 回放）
    // 都会自动丢弃行缓存，避免旧的定位符继续指向已被重写的文件。
    get _rows() {
        return this.__rows;
    }

    set _rows(rows) {
        this._detachRowCache();
        this.__rows = rows;
    }

    _detachRowCache() {
        const cache = this._rowCache;
        this._rowCache = null;
        this._rowReader = null;
        if (cache) cache.close();
    }

    /**
     * 用磁盘定位符初始化行级懒加载。
     * @param {Array<{block:number, off:number}>} locators - 有效行位置（顺序同 readTableSync）
     * @param {(block:number, off:number) => object} loader - 单行读取函数
     * @param {object} [reader] - 底层 JSQLFormat 句柄（缓存丢弃时一并关闭）
     */
    _loadRowRefs(locators, loader, reader) {
        this._detachRowCache();
        const cache = createRowCache(this, locators, loader, () => {
            if (reader && typeof reader._close === 'function') {
                try { reader._close(); } catch (e) { /* 忽略关闭失败 */ }
            }
        });
        this.__rows = cache.rows;
        this._rowCache = cache;
        this._rowReader = reader || null;
        this._rebuildRowMetaStreaming();
    }

    /** 从磁盘逐行读取并重建主键索引 / B-Tree / 自增计数，不把整表留在内存。 */
    _rebuildRowMetaStreaming() {
        const cache = this._rowCache;
        if (!cache) return;

        if (this._autoIncrementFields && this._autoIncrementFields.length) {
            cache.scan(row => {
                for (const field of this._autoIncrementFields) {
                    this._observeAutoInc(field, row[field]);
                }
            });
        }

        if (this._pkIndex && this._primaryKey) {
            const field = this._primaryKey;
            this._pkIndex.clear();
            cache.scan((row, i) => {
                const v = row[field];
                if (v !== undefined && v !== null) this._pkIndex.set(v, i);
            });
        }

        for (const field of Object.keys(this._btrees)) {
            const tree = this._btrees[field];
            tree.clear();
            cache.scan((row, i) => {
                const v = row[field];
                if (v !== undefined && v !== null) tree.insert(v, i);
            });
        }

        for (const field of Object.keys(this._indexes)) this.createIndex(field);
    }

    /** 供 Database 在内存压力下按 LRU 逐行淘汰；返回实际淘汰行数。 */
    _evictRows(max) {
        if (!this._rowCache) return 0;
        return this._rowCache.evict(max === undefined ? Infinity : max);
    }

    /** 整表重写后刷新全部定位符（行顺序不变）。 */
    _resetRowLocators(locators) {
        if (this._rowCache) this._rowCache.reset(locators);
    }

    /** 行级刷盘后更新被写入行的定位符。 */
    _applyFlushedLocators(rows, locators) {
        if (this._rowCache) this._rowCache.applyLocators(rows, locators);
    }

    // P1-2: DDL 后统一刷新 schema 缓存。
    // dropColumn/renameColumn 过去只改 _cachedSchemaFields，unique/required/numeric/
    // date/computed 缓存残留旧列 → insertMany 等路径拿到陈旧 schema 直接崩溃或漏校验。
    _refreshSchemaCache() {
        this._cachedSchemaFields = Object.keys(this._schema).filter(f => f !== '_softDelete');
        this._cachedDateFields = Object.keys(this._dateFields);
        this._cachedUniqueFields = this._cachedSchemaFields.filter(f => this._schema[f] && this._schema[f].unique);
        this._cachedRequiredFields = this._cachedSchemaFields.filter(f => this._schema[f] && this._schema[f].required);
        this._cachedNumericFields = this._cachedSchemaFields.filter(f => ['integer', 'int', 'float', 'number', 'decimal'].includes(this._schema[f] && this._schema[f].type));
        this._cachedComputedFields = this._cachedSchemaFields.filter(f => this._computedFields[f]);
    }

    /**
     * 注册一个列的 CHECK 约束（Issue #70）。
     * 支持三种来源：
     *   • def.check     —— 已编译的判定函数（CREATE TABLE 解析时生成）
     *                    也接受**字符串表达式**（Issue #251，如 'a > 0'），
     *                    与 index.d.ts 声明的 `check?: string` 一致；
     *   • def.checks[]  —— 表级 CHECK，元素形如 { sql, fn }
     *   • def.checkSql  —— JSON 持久化后只剩文本，惰性重新编译
     * 判定函数统一签名为 (值, 整行) => boolean，跨列条件也能拿到整行。
     */
    _registerChecks(field, def) {
        if (!def) return;
        if (typeof def.check === 'function') {
            this._checkConstraints.push({ field, fn: def.check, name: def.checkName || null, sql: def.checkSql || null });
        } else if (typeof def.check === 'string' && def.check.trim()) {
            // #251：JS 建表 API 传字符串 CHECK 表达式（index.d.ts:28 声明为 string）
            // 此前只认 function，字符串落入两个分支之间被静默丢弃 ——
            // getTableSchema() 还把 'a > 0' 显示出来，让人以为约束在保护数据。
            const fn = compileCheckSql(def.check);
            if (fn) {
                this._checkConstraints.push({ field, fn, name: def.checkName || null, sql: def.checkSql || def.check });
                // 同时记录 SQL 文本，保证 JSON 快照重载后能重新编译
                if (!def.checkSql) def.checkSql = def.check;
            } else {
                // 无法编译的表达式必须显式报错，不能静默忽略
                throw createError('ER_CHECK_CONSTRAINT', `${this._name}.${field}`,
                    `cannot compile CHECK expression: ${def.check}`);
            }
        } else if (typeof def.checkSql === 'string' && def.checkSql) {
            const fn = compileCheckSql(def.checkSql);
            if (fn) this._checkConstraints.push({ field, fn, name: def.checkName || null, sql: def.checkSql });
        }
        if (Array.isArray(def.checks)) {
            for (const entry of def.checks) {
                if (!entry) continue;
                let fn = typeof entry === 'function' ? entry : entry.fn;
                if (typeof fn !== 'function' && entry.sql) fn = compileCheckSql(entry.sql);
                if (fn) this._checkConstraints.push({ field, fn, name: entry.name || null, sql: entry.sql || null });
            }
        }
    }

    /** 类型隐式默认值（与 sql.js implicitDefaultForType 同口径），加列回填投影用。 */
    _implicitDefaultForType(type) {
        const t = String(type || '').toLowerCase();
        if (['integer', 'int', 'bigint', 'smallint', 'tinyint', 'mediumint', 'number',
            'float', 'double', 'real', 'decimal', 'numeric'].includes(t)) return 0;
        if (t === 'boolean' || t === 'bool') return false;
        if (t === 'date') return '0000-01-01';
        if (t === 'datetime' || t === 'timestamp') return '0000-01-01 00:00:00';
        if (t === 'time') return '00:00:00';
        return '';
    }

    /**
     * audit11 B/09：加列带 CHECK 时，在列定义落表前对回填后的存量行预求值；
     * 违规行抛 ER_CHECK_CONSTRAINT，不能让违反约束的历史行静默落库。
     */
    _assertExistingRowsCheck(field, def) {
        const fns = [];
        if (typeof def.check === 'function') fns.push(def.check);
        else if (typeof def.check === 'string' && def.check.trim()) {
            const fn = compileCheckSql(def.check);
            if (!fn) throw createError('ER_CHECK_CONSTRAINT', `${this._name}.${field}`,
                `cannot compile CHECK expression: ${def.check}`);
            fns.push(fn);
        } else if (typeof def.checkSql === 'string' && def.checkSql) {
            const fn = compileCheckSql(def.checkSql);
            if (fn) fns.push(fn);
        }
        if (Array.isArray(def.checks)) {
            for (const entry of def.checks) {
                if (!entry) continue;
                let fn = typeof entry === 'function' ? entry : entry.fn;
                if (typeof fn !== 'function' && entry.sql) fn = compileCheckSql(entry.sql);
                if (fn) fns.push(fn);
            }
        }
        if (!fns.length) return;
        for (const row of this._rows) {
            const projected = { ...row };
            if (!(field in projected)) {
                if (def.default !== undefined) {
                    projected[field] = typeof def.default === 'function' ? def.default() : def.default;
                } else if (def.required) {
                    projected[field] = this._implicitDefaultForType(def.type);
                } else {
                    projected[field] = null;
                }
            }
            for (const fn of fns) {
                let ok;
                try { ok = fn(projected[field], projected); } catch (_) { ok = false; }
                if (!ok) throw createError('ER_CHECK_CONSTRAINT', this._name + '.' + field);
            }
        }
    }

    /** 校验全部 CHECK 约束（整行上下文，列级/表级统一走这里）。 */
    _enforceChecks(data) {
        for (const { field, fn } of this._checkConstraints) {
            if (typeof fn !== 'function') continue;
            let ok;
            try {
                ok = fn(data ? data[field] : undefined, data || {});
            } catch (_) {
                ok = false;   // 求值失败视为违反，绝不静默放行
            }
            if (!ok) throw createError('ER_CHECK_CONSTRAINT', this._name + '.' + field);
        }
    }

    _autoCreateBTrees() {
        for (const [field, def] of Object.entries(this._schema)) {
            if (field === '_softDelete') continue;
            if (def.primaryKey || def.primary === true || def.unique) {
                // 复合主键的单列成员不是唯一键（唯一性是整元组），用非唯一 BTree 避免误报 1062。
                const uniq = !!(def.unique || (def.primaryKey && this._primaryKeys.length <= 1));
                this._btrees[field] = new BTree(64, uniq);
            }
        }
    }

    // ============================================================
    // 插入
    // ============================================================

    /* ---------- 列式存储（一键转换） ---------- */

    /**
     * 把当前表转成列存：按字段拆成「每个字段一个数组」。
     *
     * 行存 `_rows` 仍是权威数据，列存是查询用的派生缓存 —— 任何写入都会
     * 通过 `_invalidateColumnar()` 丢弃它。这样语义绝对安全：绝不会读到
     * 两份不一致的数据，代价是「转换后写入，需要重新转换」。
     *
     * 适合的场景：批量导入 → 转换 → 反复扫描/聚合（OLAP 读多写少）。
     */
    toColumnar() {
        const names = Object.keys(this._schema);
        const n = this._rows.length;
        const cols = new Map();
        for (const name of names) cols.set(name, new Array(n));
        for (let i = 0; i < n; i++) {
            const row = this._rows[i];
            for (const name of names) {
                const v = row[name];
                cols.get(name)[i] = v === undefined ? null : v;
            }
        }
        this._columnar = { names, cols, rowCount: n };
        return { table: this._name, engine: 'columnar', rows: n, columns: names.length };
    }

    /** 转回行存（丢弃列存缓存）。 */
    toRow() {
        const had = !!this._columnar;
        this._columnar = null;
        return { table: this._name, engine: 'row', wasColumnar: had };
    }

    isColumnar() { return !!this._columnar; }

    /** 列存缓存失效。任何改变 `_rows` 的操作都必须调用。 */
    _invalidateColumnar() {
        if (this._columnar) this._columnar = null;
    }

    insert(data, opts = {}) {
        this._invalidateColumnar();
        for (const hook of this._hooks.beforeInsert) {
            data = hook({ ...data }) || data;
        }

        data = this._applyDefaults(data);
        data = this._applyComputed(data);
        data = this._validateDataTypes(data);
        // #269：INSERT IGNORE 的单行路径也要能降级为 warning（跳过该行）
        if (opts.ignore === true) {
            try {
                this._validateConstraints(data, -1);
            } catch (e) {
                if (!isIgnorableInsertError(e)) throw e;
                const warning = {
                    index: 0,
                    code: e.code || e.errno || 'ER_UNKNOWN',
                    errno: e.errno,
                    message: e.message,
                };
                const res = [];
                res.warnings = [warning];
                return res;
            }
        } else {
            this._validateConstraints(data, -1);
        }

        // #268：AUTO_INCREMENT 列显式插入 0（或 NULL）表示「由引擎分配」，
        // 与不提供该列等价 —— MySQL 8.0 默认 sql_mode 就是这样
        // （除非显式开 NO_AUTO_VALUE_ON_ZERO）。
        // 此前只把 undefined 当「未提供」，0 被原样落库 → 表里出现 id=0，
        // 后续自增序列整体错位。
        if (this._autoIncrementFields && this._autoIncrementFields.length) {
            for (const field of this._autoIncrementFields) {
                const av = data[field];
                if (av === undefined || av === null || av === 0) {
                    data[field] = this._allocAutoInc(field);
                } else {
                    this._observeAutoInc(field, av);
                }
            }
        }

        const rowIndex = this._rows.length;
        this._rows.push({ ...data });
        this._addToIndexes(rowIndex, data);
        this._dirty = true;
        this._db._markDirty(this._name);

        for (const hook of this._hooks.afterInsert) {
            try { hook(data); }
            catch (err) {
                // AFTER 触发器抛错：补偿撤销刚落库的行与索引，避免「报错但数据已留」。
                this._rows.pop();
                this._removeFromIndexes(rowIndex, data);
                this._dirty = true;
                throw err;
            }
        }
        this._db._emitChange('insert', this._name, data);
        this._db._walLogUpsert(this._name, [data]);
        this._markRowDirty(this._rows[rowIndex]);

        return data;
    }

    insertMany(items, opts = {}) {
        if (items.length === 0) return [];
        // #269：INSERT IGNORE 的行级降级语义。
        // MySQL 的 IGNORE 把「可忽略的错误」（CHECK 违反、重复键、超长、数值越界）
        // 降级为 warning 并**只跳过该行**，其余行照常插入。
        // 此前 IGNORE 只处理了「键冲突」行，CHECK 违反会整条语句抛 3819 并回滚全部行。
        const ignore = opts.ignore === true;
        const warnings = [];
        for (const hook of this._hooks.beforeInsert) {
            const mapped = new Array(items.length);
            for (let i = 0; i < items.length; i++) mapped[i] = hook({ ...items[i] }) || items[i];
            items = mapped;
        }
        const N = items.length;
        const uniqueTracker = {};
        for (const field of this._cachedUniqueFields) {
            uniqueTracker[field] = new Set();
            for (const row of this._rows) {
                // #245：与 _validateConstraints 同一口径 —— 用折叠键，
                // 否则 'a' 与 'A' 在批量插入路径上仍能共存。
                if (row._deleted) continue; // 软删除行不参与唯一性占用
                if (row[field] !== undefined && row[field] !== null) {
                    uniqueTracker[field].add(uniqueCompareKey(row[field], this._schema[field]));
                }
            }
        }
        const compositeUniqueSets = this._compositeUniqueSets();
        const autoIncField = this._autoIncrementField;
        const autoIncFields = this._autoIncrementFields || (autoIncField ? [autoIncField] : []);
        const defaults = this._defaults;
        const computedFields = this._computedFields;
        const schema = this._schema;
        const checkConstraints = this._checkConstraints;
        const foreignKeys = this._foreignKeys;
        // 批量热路径：把与行无关的反射结果提到循环外，避免每行都 Object.entries/keys 分配。
        const defaultEntries = Object.entries(defaults);
        const computedKeys = Object.keys(computedFields);
        const schemaFields = this._cachedSchemaFields;
        const dateFieldEntries = Object.entries(this._dateFields);
        // 类型归一计划：按列预计算 [field, lowerType, def]，避免每行都 Object.entries + toLowerCase。
        const typePlan = { inPlace: true, dateEntries: dateFieldEntries, schemaEntries: [] };
        for (const [field, def] of Object.entries(schema)) {
            if (field === '_softDelete') continue;
            typePlan.schemaEntries.push([field, String(def.type || '').toLowerCase(), def]);
        }
        // 批量预分配自增 ID 范围：先扫描显式提供的最大值，一次性推进计数器，
        // 再在循环内用本地序号递增，避免批量内重复读取/写入同一计数器字段。
        const baseAutoInc = this._autoIncrement;
        if (autoIncField) {
            let maxExplicit = 0;
            for (const it of items) {
                const v = it[autoIncField];
                if (v !== undefined && v !== null) {
                    const n = Number(v);
                    if (!isNaN(n) && n > maxExplicit) maxExplicit = n;
                }
            }
            if (maxExplicit > baseAutoInc) {
                this._autoIncrement = maxExplicit;
            }
        }
        // U4-08：除首个自增列以外的其余自增列（如 BIGSERIAL）也预扫显式最大值
        for (const f of autoIncFields) {
            if (f === autoIncField) continue;
            for (const it of items) this._observeAutoInc(f, it[f]);
        }
        let autoIncSeq = 0;
        // #201：先在临时数组上完成全部校验，全部通过后再统一落库；
        // 任一行违反约束则整条语句原子失败，不残留前序行。
        const prepared = new Array(N);
        const pkSeen = new Set();
        const skippedRows = [];
        for (let i = 0; i < N; i++) {
          // #269：IGNORE 模式下，可忽略的错误只跳过本行；其它模式保持原子失败。
          try {
            // 在副本上做默认值/计算列/类型归一，避免污染调用方传入的原始对象
            let data = { ...items[i] };
            for (let di = 0; di < defaultEntries.length; di++) {
                const f = defaultEntries[di][0], dv = defaultEntries[di][1];
                if (data[f] === undefined) data[f] = resolveDefaultValue(dv, f);
            }
            for (let ci = 0; ci < computedKeys.length; ci++) {
                const f = computedKeys[ci];
                data[f] = computedFields[f](data);
            }
            // 与单条 insert 保持一致：归一时间/数值/布尔/字符串类型（此前 insertMany 跳过了这一步）
            data = this._validateDataTypes(data, false, typePlan);
            for (const field of schemaFields) {
                const def = schema[field];
                if (def.required && (data[field] === undefined || data[field] === null)
                    && !(def.autoIncrement && data[field] === undefined)) throw createError('ER_BAD_NULL_ERROR', field);
                // 与 _validateConstraints 保持一致：主键（非自增）不接受显式 NULL
                if ((def.primaryKey || def.primary === true) && !def.autoIncrement
                    && data[field] === null) throw createError('ER_BAD_NULL_ERROR', field);
                if (def.unique && data[field] !== undefined && data[field] !== null) {
                    // #245：折叠键，与 _validateConstraints 保持同一口径
                    const ukey = uniqueCompareKey(data[field], def);
                    if (uniqueTracker[field].has(ukey)) throw createError('ER_DUP_ENTRY', String(data[field]), field);
                    uniqueTracker[field].add(ukey);
                }
                // #267：按 Unicode code point 计长度，emoji 算 1 个字符
                // 日期时间列的括号参数是 fsp（小数秒精度），不是字符长度，不参与超长校验（audit14 D-01）
                const _temporal = def.type === 'date' || def.type === 'datetime' || def.type === 'timestamp' || def.type === 'time';
                const _decimal = def.type === 'decimal' || def.numericType === 'numeric';
                if (def.length && !_temporal && !_decimal && typeof data[field] === 'string' && [...data[field]].length > def.length) throw createError('ER_DATA_TOO_LONG', field);
                if (def.type === 'integer' || def.type === 'int' || def.type === 'bigint' || def.type === 'number') {
                    const raw = data[field];
                    // BigInt 与 number 的 </> 比较是精确的，不要先 Number() 丢精度
                    const v = typeof raw === 'bigint' ? raw : (def.type === 'number' ? raw : Number(raw));
                    const min = typeof raw === 'bigint' && Number.isInteger(def.min) ? BigInt(def.min) : def.min;
                    const max = typeof raw === 'bigint' && Number.isInteger(def.max) ? BigInt(def.max) : def.max;
                    if (raw !== undefined && raw !== null && def.min !== undefined && v < min) throw createError('ER_OUT_OF_RANGE', field);
                    if (raw !== undefined && raw !== null && def.max !== undefined && v > max) throw createError('ER_OUT_OF_RANGE', field);
                    // audit21 S1-05：UNSIGNED 列下界为 0，负数按越界（1264）拒绝。
                    if (def.unsigned && raw !== undefined && raw !== null) {
                        const neg = typeof v === 'bigint' ? v < 0n : Number.isFinite(Number(v)) && Number(v) < 0;
                        if (neg) throw createError('ER_OUT_OF_RANGE', field);
                    }
                }
            }
            // CHECK 约束统一在列循环外整体校验（支持跨列/表级约束）
            this._enforceChecks(data);
            this._checkCompositeUnique(data, -1, compositeUniqueSets);
            // 主键唯一性检查（主键可能不在 _cachedUniqueFields 中）
            // 自增主键由引擎在下方统一分配（baseAutoInc + 序号），天然唯一，跳过两次哈希查找。
            const pkAutoAssigned = autoIncField && autoIncField === this._primaryKey
                && (data[autoIncField] === undefined || data[autoIncField] === null || data[autoIncField] === 0);
            if (!pkAutoAssigned && this._primaryKey && data[this._primaryKey] !== undefined && data[this._primaryKey] !== null) {
                const pkVal = data[this._primaryKey];
                if (this._pkIndex && this._pkIndex.has(pkVal)) {
                    throw createError('ER_DUP_ENTRY', String(pkVal), this._primaryKey);
                }
                if (pkSeen.has(pkVal)) throw createError('ER_DUP_ENTRY', String(pkVal), this._primaryKey);
                pkSeen.add(pkVal);
            }
            for (const fk of foreignKeys) {
                if (data[fk.field] !== undefined && data[fk.field] !== null) {
                    const refTable = this._resolveTable(fk.table);
                    // #246：解析不到父表时必须报错，不能静默跳过 ——
                    // 静默跳过等于「当作没有外键」，坏引用会被写进表。
                    if (!refTable) throw createError('ER_NO_REFERENCED_ROW');
                    const exists = refTable.findOne({ [fk.refField]: data[fk.field] });
                    if (!exists) throw createError('ER_NO_REFERENCED_ROW');
                }
            }
            // #268：自增列插 0 / NULL 表示「由引擎分配」（与 insert 单条路径同口径）
            if (autoIncField) {
                const av = data[autoIncField];
                if (av === undefined || av === null || av === 0) {
                    autoIncSeq++;
                    data[autoIncField] = baseAutoInc + autoIncSeq;
                    this._autoIncrement = data[autoIncField];
                    if (this._autoIncrementCounters) this._autoIncrementCounters[autoIncField] = data[autoIncField];
                } else if (av > this._autoIncrement) {
                    this._autoIncrement = av;
                    if (this._autoIncrementCounters) this._autoIncrementCounters[autoIncField] = av;
                }
            }
            // U4-08：其余自增列同样逐行补号（各自独立序列）
            for (const f of autoIncFields) {
                if (f === autoIncField) continue;
                const av = data[f];
                if (av === undefined || av === null || av === 0) data[f] = this._allocAutoInc(f);
                else this._observeAutoInc(f, av);
            }
            prepared[i] = data;
          } catch (e) {
            // #269：IGNORE 模式下把「可忽略的错误」降级为 warning，只跳过本行。
            // MySQL 的 IGNORE 覆盖：CHECK 违反、重复键、数据超长、数值越界、
            // NOT NULL 违反。其它错误（如外键不存在）仍应抛出。
            if (!ignore || !isIgnorableInsertError(e)) throw e;
            warnings.push({
                index: i,
                code: e.code || e.errno || 'ER_UNKNOWN',
                errno: e.errno,
                message: e.message,
            });
            prepared[i] = null;   // 标记为跳过
          }
        }
        const result = [];
        const pushed = [];
        const baseRowIdx = this._rows.length;
        let insertedCount = 0;
        for (let i = 0; i < N; i++) {
            const data = prepared[i];
            if (data === null) continue;   // #269：被 IGNORE 跳过的行不落库
            const rowIdx = this._rows.length;
            const rowCopy = Object.assign({}, data);
            this._rows.push(rowCopy);
            pushed.push(rowCopy);
            insertedCount++;
            // #529：统一走 _addToIndexes，补上 legacy hash 二级索引登记
            // （此前只更新 _pkIndex / _btrees，_indexes 漏登记导致等值查询漏行）
            this._addToIndexes(rowIdx, data);
            // 不写回调用方传入的 items，改为返回归一后的新数组
            result.push(data);
        }
        this._dirty = true;
        this._db._markDirty(this._name);
        for (const hook of this._hooks.afterInsert) {
            for (let i = 0; i < result.length; i++) {
                try {
                    hook(result[i]);
                } catch (err) {
                    // audit13 D/02：AFTER 触发器抛错必须补偿已落库行（含前序成功行）
                    // 与索引，与单行 insert 同口径，避免「报错但前序行残留」。
                    for (let j = pushed.length - 1; j >= 0; j--) {
                        const rowIndex = this._rows.indexOf(pushed[j]);
                        if (rowIndex !== -1) {
                            this._rows.splice(rowIndex, 1);
                            this._removeFromIndexes(rowIndex, pushed[j]);
                        }
                    }
                    this._dirty = true;
                    this._db._markDirty(this._name);
                    throw err;
                }
            }
        }
        this._db._emitChange('insertMany', this._name, { count: insertedCount });
        this._db._walLogUpsert(this._name, result);
        for (let i = 0; i < insertedCount; i++) this._markRowDirty(this._rows[this._rows.length - insertedCount + i]);
        // #269：把被 IGNORE 跳过的行作为 warnings 返回给上层
        if (warnings.length > 0) result.warnings = warnings;
        return result;
    }

    upsert(data) {
        if (this._primaryKey && data[this._primaryKey] !== undefined) {
            const existing = this.findById(data[this._primaryKey]);
            if (existing) {
                this.updateById(data[this._primaryKey], data);
                return this.findById(data[this._primaryKey]);
            }
        }
        return this.insert(data);
    }

    // ============================================================
    // 查询（支持 B-Tree 加速）
    // ============================================================

    find(query = {}) {
        let rows = this._getVisibleRows();
        if (Object.keys(query).length > 0) {
            rows = this._applyFilterOptimized(rows, query);
        }
        return rows.map(r => ({ ...r }));
    }

    findOne(query = {}) {
        let rows = this._getVisibleRows();
        if (Object.keys(query).length > 0) {
            rows = this._applyFilterOptimized(rows, query);
        }
        return rows.length > 0 ? { ...rows[0] } : null;
    }

    exists(query = {}) {
        if (Object.keys(query).length === 0) return this._getVisibleRows().length > 0;
        const rows = this._applyFilterOptimized(this._getVisibleRows(), query);
        return rows.length > 0;
    }

    // S10-02：复合主键列（单列主键表返回 null）
    _compositePkColumns() {
        return Array.isArray(this._primaryKeys) && this._primaryKeys.length > 1 ? this._primaryKeys : null;
    }

    _isCompositePkId(id) {
        const cols = this._compositePkColumns();
        return !!cols && Array.isArray(id) && id.length === cols.length;
    }

    _matchCompositeRow(row, id) {
        const cols = this._compositePkColumns();
        return cols.every((c, i) => row[c] === this._coerceQueryValue(c, id[i]));
    }

    _findCompositeIndex(id) {
        return this._rows.findIndex(r => r && !r._deleted && this._matchCompositeRow(r, id));
    }

    findById(id) {
        // S10-02：复合主键按元组逐列归一后点查。
        if (this._compositePkColumns() && this._isCompositePkId(id)) {
            const idx = this._findCompositeIndex(id);
            if (idx === -1) return null;
            const row = this._rows[idx];
            return row && !row._deleted ? { ...row } : null;
        }
        if (!this._primaryKey) throw createError('ER_PARSE_ERROR', 'Table has no primary key');
        // Issue #44：字符串主键查询值先按列类型归一，否则索引静默未命中
        const key = this._coerceQueryValue(this._primaryKey, id);
        // Hash 索引 O(1)
        if (this._pkIndex) {
            const rowIndex = this._pkIndex.get(key);
            if (rowIndex !== undefined) {
                const row = this._rows[rowIndex];
                if (row && !row._deleted) return { ...row };
            }
        } else if (this._btrees[this._primaryKey]) {
            const indices = this._btrees[this._primaryKey].search(key);
            if (indices.length > 0) {
                const row = this._rows[indices[0]];
                if (row && !row._deleted) return { ...row };
            }
        }
        // 索引未命中不等于不存在：回落主键列全表匹配（类型差异 / 索引未覆盖的行）
        const row = this._rows.find(r => r && !r._deleted && r[this._primaryKey] === key);
        return row ? { ...row } : null;
    }

    findAll() {
        return this._getVisibleRows().map(r => ({ ...r }));
    }

    count(query = {}) {
        if (Object.keys(query).length === 0) return this._getVisibleRows().length;
        return this._applyFilterOptimized(this._getVisibleRows(), query).length;
    }

    where(conditions) {
        return new Query(this, conditions);
    }

    // ============================================================
    // 更新
    // ============================================================

    update(query, updates, opts = {}) {
        // S10-08：更新载荷必须是普通对象；null/undefined/数组/标量结构化拒绝。
        if (updates === null || updates === undefined || typeof updates !== 'object' || Array.isArray(updates)) {
            throw createError('ER_PARSE_ERROR', 'Update payload must be a plain object');
        }
        this._invalidateColumnar();
        for (const hook of this._hooks.beforeUpdate) {
            updates = hook(query, { ...updates }) || updates;
        }

        updates = this._pruneUpdatesToSchema(this._validateDataTypes(updates, true));
        const matched = this._applyFilterOptimized(this._getVisibleRows(), query);
        let count = 0;
        const applied = [];

        for (const row of matched) {
            const index = this._rows.indexOf(row);
            if (index === -1) continue;

            const oldData = { ...this._rows[index] };
            const merged = { ...this._rows[index], ...updates };
            this._validateConstraints(merged, index, undefined, opts);

            this._removeFromIndexes(index, oldData);
            Object.assign(this._rows[index], updates);
            this._addToIndexes(index, this._rows[index]);
            this._markRowDirty(this._rows[index], this._primaryKey ? oldData[this._primaryKey] : undefined);
            applied.push({ index, oldData });
            count++;
        }

        if (count > 0) {
            this._dirty = true;
            this._db._markDirty(this._name);
            for (const hook of this._hooks.afterUpdate) {
                try { hook(query, updates, count); }
                catch (err) {
                    // AFTER 触发器抛错：回滚本次更新已合并的行到旧值并恢复索引。
                    for (const { index, oldData } of applied) {
                        const cur = this._rows[index];
                        if (!cur) continue;
                        this._removeFromIndexes(index, cur);
                        Object.assign(cur, oldData);
                        this._addToIndexes(index, cur);
                    }
                    throw err;
                }
            }
            this._db._emitChange('update', this._name, { query, updates, count });
            // 无单列主键表没有可回放的匹配键：更新若记成 append-only insert，
            // 崩溃回放会按新行追加、旧版本残留形成重复键行（audit7 H1-4）。
            // 与 remove 路径一致，改记整表镜像，回放时整体替换。
            if (!this._primaryKey && !(Array.isArray(this._primaryKeys) && this._primaryKeys.length > 1)) {
                this._db._walLogReplaceTable(this._name);
            } else {
                this._db._walLogUpsert(this._name, matched);
            }
        }
        return count;
    }

    updateById(id, updates) {
        // S10-08：更新载荷必须是普通对象。
        if (updates === null || updates === undefined || typeof updates !== 'object' || Array.isArray(updates)) {
            throw createError('ER_PARSE_ERROR', 'Update payload must be a plain object');
        }
        const comp = this._compositePkColumns();
        const queryObj = comp
            ? Object.fromEntries(comp.map((c, i) => [c, id[i]]))
            : (this._primaryKey ? { [this._primaryKey]: id } : {});
        updates = this._pruneUpdatesToSchema(this._validateDataTypes(updates, true));
        let rowIndex;
        if (comp && this._isCompositePkId(id)) {
            for (const hook of this._hooks.beforeUpdate) {
                updates = hook(queryObj, { ...updates }) || updates;
            }
            updates = this._validateDataTypes(updates, true);
            rowIndex = this._findCompositeIndex(id);
        } else {
            if (!this._primaryKey) throw createError('ER_PARSE_ERROR', 'Table has no primary key');
            for (const hook of this._hooks.beforeUpdate) {
                updates = hook({ [this._primaryKey]: id }, { ...updates }) || updates;
            }
            updates = this._validateDataTypes(updates, true);
            const pkKey = this._coerceQueryValue(this._primaryKey, id);
            if (this._pkIndex) {
                rowIndex = this._pkIndex.get(pkKey);
            } else if (this._btrees[this._primaryKey]) {
                const indices = this._btrees[this._primaryKey].search(pkKey);
                rowIndex = indices.length > 0 ? indices[0] : undefined;
            }
            if (rowIndex === undefined) {
                // Issue #44：索引未命中时回落全表匹配
                const found = this._rows.findIndex(r => r && !r._deleted && r[this._primaryKey] === pkKey);
                if (found !== -1) rowIndex = found;
            }
        }
        if (rowIndex === undefined || rowIndex === -1) return 0;
        const row = this._rows[rowIndex];
        if (row && row._deleted) return 0;
        // P1-3：主键被更新时传播到外键引用（CASCADE / SET NULL / RESTRICT）
        if (this._primaryKey && updates[this._primaryKey] !== undefined && updates[this._primaryKey] !== this._coerceQueryValue(this._primaryKey, id)) {
            this._propagatePKUpdate(this._coerceQueryValue(this._primaryKey, id), updates[this._primaryKey]);
        }
        const oldData = { ...row };
        const merged = { ...row, ...updates };
        this._validateConstraints(merged, rowIndex);
        this._removeFromIndexes(rowIndex, oldData);
        Object.assign(row, updates);
        this._addToIndexes(rowIndex, row);
        this._dirty = true;
        this._db._markDirty(this._name);
        for (const hook of this._hooks.afterUpdate) {
            hook(queryObj, updates, 1);
        }
        this._db._emitChange('update', this._name, { query: queryObj, updates, count: 1 });
        this._db._walLogUpsert(this._name, [row]);
        this._markRowDirty(row, oldData[this._primaryKey]);
        return 1;
    }

    // ============================================================
    // 删除 & 外键 CASCADE
    // ============================================================

    remove(query = {}) {
        this._invalidateColumnar();
        for (const hook of this._hooks.beforeRemove) {
            if (hook(query) === false) return 0;
        }

        if (Object.keys(query).length === 0) {
            return this._truncate();
        }

        const toRemove = this._applyFilterOptimized(this._getVisibleRows(), query);
        return this._removeRows(toRemove, query);
    }

    /**
     * audit13 D/01：按已匹配行集合执行硬删除，统一走外键级联（`_cascadeForeignKeys`）、
     * 索引维护、`afterRemove` 表级触发器与 WAL。数据库层的 `removeWhere` / `remove` /
     * 无主键 `removeByIds` 此前直滤 `_rows`，绕过这条链路，导致触发器不触发、子表行悬空。
     * @param {Array<object>} toRemove 已在可见行内匹配出的目标行
     * @param {object} query 触发 afterRemove 时回传给钩子的查询条件
     * @returns {number} 实际删除行数
     */
    _removeRows(toRemove, query) {
        let count = 0;
        const removeIndices = [];

        // S1-04：先对全部待删行做 RESTRICT/NO ACTION 前置校验，任何一条被引用即整句拒绝，
        // 之后才执行 CASCADE/SET NULL，避免失败语句留下已级联/置空的部分改动。
        for (const row of toRemove) {
            const index = this._rows.indexOf(row);
            if (index === -1) continue;
            this._checkRestrictReferences(row);
        }
        for (const row of toRemove) {
            const index = this._rows.indexOf(row);
            if (index === -1) continue;
            this._cascadeForeignKeys(row);
            this._removeFromIndexes(index, row);
            removeIndices.push(index);
            count++;
        }

        if (count > 0) {
            removeIndices.sort((a, b) => b - a);
            for (const idx of removeIndices) {
                const lastIdx = this._rows.length - 1;
                if (idx < lastIdx) {
                    const lastRow = this._rows[lastIdx];
                    this._rows[idx] = lastRow;
                    if (this._pkIndex && this._primaryKey) {
                        this._pkIndex.set(lastRow[this._primaryKey], idx);
                    }
                    for (const [field, tree] of Object.entries(this._btrees)) {
                        const val = lastRow[field];
                        if (val !== undefined && val !== null) {
                            tree.remove(val, lastIdx);
                            tree.insert(val, idx);
                        }
                    }
                    for (const field of Object.keys(this._indexes)) {
                        const val = lastRow[field];
                        const k = this._idxKey(val);
                        if (val !== undefined && this._indexes[field].has(k)) {
                            const positions = this._indexes[field].get(k);
                            const pi = positions.indexOf(lastIdx);
                            if (pi !== -1) positions[pi] = idx;
                        }
                    }
                }
                this._rows.pop();
            }
            this._dirty = true;
            this._db._markDirty(this._name);
            for (const hook of this._hooks.afterRemove) {
                hook(query, count);
            }
            this._db._emitChange('remove', this._name, { query, count });
            this._db._walLogRemove(this._name, toRemove);
            if (this._primaryKey) {
                for (const row of toRemove) this._markRowDeleted(row[this._primaryKey]);
            } else {
                this._markAllRowsDirty();
            }
        }
        return count;
    }

    removeById(id) {
        const comp = this._compositePkColumns();
        let rowIndex;
        if (comp && this._isCompositePkId(id)) {
            rowIndex = this._findCompositeIndex(id);
        } else {
            if (!this._primaryKey) throw createError('ER_PARSE_ERROR', 'Table has no primary key');
            // Issue #44：同 findById，先按列类型归一查询值
            const pkKey = this._coerceQueryValue(this._primaryKey, id);
            if (this._pkIndex) {
                rowIndex = this._pkIndex.get(pkKey);
            } else if (this._btrees[this._primaryKey]) {
                const indices = this._btrees[this._primaryKey].search(pkKey);
                rowIndex = indices.length > 0 ? indices[0] : undefined;
            }
            if (rowIndex === undefined) {
                // Issue #44：索引未命中时回落全表匹配
                const found = this._rows.findIndex(r => r && !r._deleted && r[this._primaryKey] === pkKey);
                if (found !== -1) rowIndex = found;
            }
        }
        if (rowIndex === undefined || rowIndex === -1) return 0;
        const row = this._rows[rowIndex];
        if (!row || row._deleted) return 0;
        // S10-02：复合主键删除条件按元组构造。
        const removeQuery = comp
            ? Object.fromEntries(comp.map((c, i) => [c, id[i]]))
            : { [this._primaryKey]: id };
        // #79：按 id 删除也要触发 beforeRemove（与 remove() 一致），返回 false 则中止。
        // 此前 removeById 只触发 afterRemove，beforeRemove 钩子静默失效。
        for (const hook of this._hooks.beforeRemove) {
            if (hook(removeQuery) === false) return 0;
        }
        this._checkRestrictReferences(row);
        this._cascadeForeignKeys(row);
        this._removeFromIndexes(rowIndex, row);
        const lastIdx = this._rows.length - 1;
        if (rowIndex < lastIdx) {
            const lastRow = this._rows[lastIdx];
            this._rows[rowIndex] = lastRow;
            if (this._pkIndex && this._primaryKey) {
                this._pkIndex.set(lastRow[this._primaryKey], rowIndex);
            }
            for (const [field, tree] of Object.entries(this._btrees)) {
                const val = lastRow[field];
                if (val !== undefined && val !== null) {
                    tree.remove(val, lastIdx);
                    tree.insert(val, rowIndex);
                }
            }
            for (const field of Object.keys(this._indexes)) {
                const val = lastRow[field];
                const k = this._idxKey(val);
                if (val !== undefined && this._indexes[field].has(k)) {
                    const positions = this._indexes[field].get(k);
                    const pi = positions.indexOf(lastIdx);
                    if (pi !== -1) positions[pi] = rowIndex;
                }
            }
        }
        this._rows.pop();
        this._dirty = true;
        this._db._markDirty(this._name);
        for (const hook of this._hooks.afterRemove) {
            hook(removeQuery, 1);
        }
        this._db._emitChange('remove', this._name, { query: removeQuery, count: 1 });
        this._db._walLogRemove(this._name, [row]);
        this._markRowDeleted(row[this._primaryKey]);
        return 1;
    }

    removeSoft(query = {}) {
        if (!this._softDelete) throw createError('ER_NOT_SUPPORTED', 'Soft delete is not enabled');
        const matched = this._applyFilterOptimized(this._getVisibleRows(), query);
        let count = 0;
        const now = new Date().toISOString();
        for (const row of matched) {
            const index = this._rows.indexOf(row);
            if (index === -1) continue;
            this._removeFromIndexes(index, row);
            row._deleted = true;
            row._deletedAt = now;
            // 软删除行不再登记进唯一/普通索引：其占用的唯一键应可被新行复用，
            // 唯一性校验按可见行口径跳过 _deleted 行（与 _getVisibleRows 一致）。
            count++;
        }
        if (count > 0) {
            this._dirty = true;
            this._db._markDirty(this._name);
            for (const hook of this._hooks.afterRemove) {
                hook(query, count);
            }
            this._db._emitChange('remove', this._name, { query, count, soft: true });
            this._db._walLogUpsert(this._name, matched);
            for (const row of matched) this._markRowDirty(row);
        }
        return count;
    }

    _findRowIndex(id) {
        if (this._pkIndex && this._primaryKey) {
            const idx = this._pkIndex.get(id);
            if (idx !== undefined) return idx;
        }
        for (let i = 0; i < this._rows.length; i++) {
            if (this._rows[i][this._primaryKey] === id) return i;
        }
        return -1;
    }

    restore(query = {}) {
        if (!this._softDelete) throw createError('ER_NOT_SUPPORTED', 'Soft delete is not enabled');
        // #450：restore 要匹配的恰恰是被可见性过滤跳过的 _deleted 行；
        // _applyFilter 在软删除模式下先剔除所有 _deleted 行，走它恒匹配为空。
        // 这里直接在全量行上按 query 匹配软删除行，再对称地撤下索引、清标记、重新登记。
        const match = this._compileMatcher(query);
        const matched = [];
        for (const row of this._rows) {
            if (!row._deleted) continue;
            if (match(row)) matched.push(row);
        }
        let count = 0;
        for (const row of matched) {
            const index = this._rows.indexOf(row);
            if (index === -1) continue;
            this._removeFromIndexes(index, row);
            delete row._deleted;
            delete row._deletedAt;
            this._addToIndexes(index, row);
            count++;
        }
        if (count > 0) {
            this._dirty = true;
            this._db._markDirty(this._name);
            for (const hook of this._hooks.afterRemove) {
                hook(query, count);
            }
            this._db._emitChange('restore', this._name, { query, count });
            this._db._walLogUpsert(this._name, matched);
            for (const row of matched) this._markRowDirty(row);
        }
        return count;
    }

    // 彻底硬删已软删除的行（purge）：与 restore() 对称的反向入口。
    // 只匹配 _deleted 行，普通可见行不受影响；没有本入口时软删行永久滞留并独占唯一槽位。
    purge(query = {}) {
        if (!this._softDelete) throw createError('ER_NOT_SUPPORTED', 'Soft delete is not enabled');
        this._invalidateColumnar();
        const match = this._compileMatcher(query);
        const matched = [];
        for (const row of this._rows) {
            if (!row._deleted) continue;
            if (match(row)) matched.push(row);
        }
        let count = 0;
        const removeIndices = [];
        for (const row of matched) {
            const index = this._rows.indexOf(row);
            if (index === -1) continue;
            this._checkRestrictReferences(row);
            this._cascadeForeignKeys(row);
            this._removeFromIndexes(index, row);
            removeIndices.push(index);
            count++;
        }
        if (count > 0) {
            removeIndices.sort((a, b) => b - a);
            for (const idx of removeIndices) {
                const lastIdx = this._rows.length - 1;
                if (idx < lastIdx) {
                    const lastRow = this._rows[lastIdx];
                    this._rows[idx] = lastRow;
                    if (this._pkIndex && this._primaryKey) {
                        this._pkIndex.set(lastRow[this._primaryKey], idx);
                    }
                    for (const [field, tree] of Object.entries(this._btrees)) {
                        const val = lastRow[field];
                        if (val !== undefined && val !== null) {
                            tree.remove(val, lastIdx);
                            tree.insert(val, idx);
                        }
                    }
                    for (const [field, vals] of Object.entries(this._indexes)) {
                        const val = lastRow[field];
                        if (val !== undefined && vals.has(val)) {
                            const positions = vals.get(val);
                            const pi = positions.indexOf(lastIdx);
                            if (pi !== -1) positions[pi] = idx;
                        }
                    }
                }
                this._rows.pop();
            }
            this._dirty = true;
            this._db._markDirty(this._name);
            this._db._emitChange('remove', this._name, { query, count, purge: true });
            this._db._walLogRemove(this._name, matched);
            if (this._primaryKey) {
                for (const row of matched) this._markRowDeleted(row[this._primaryKey]);
            } else {
                this._markAllRowsDirty();
            }
        }
        return count;
    }

    truncate() {
        this._invalidateColumnar();
        return this._truncate();
    }

    _truncate() {
        const count = this._rows.length;
        this._rows = [];
        if (this._pkIndex) this._pkIndex.clear();
        for (const key of Object.keys(this._btrees)) {
            this._btrees[key].clear();
        }
        this._indexes = {};
        this._autoIncrement = 0;
        for (const f of (this._autoIncrementFields || [])) this._autoIncrementCounters[f] = 0;
        // P1-13: truncate 不应重置软删除模式——保留原值
        this._dirty = true;
        this._db._markDirty(this._name);
        this._db._walLogReplaceTable(this._name);
        this._markAllRowsDirty();
        return count;
    }

    // ============================================================
    // ALTER TABLE
    // ============================================================

    addColumn(field, definition, position) {
        if (this._schema[field]) throw createError('ER_DUP_FIELDNAME', field);
        // S1-15：AFTER <不存在的列> 必须报 1054 Unknown column，位置子句不得被静默忽略。
        if (position && position.after && !this._schema[position.after]) {
            throw createError('ER_BAD_FIELD_ERROR', position.after, this._name);
        }
        // audit11 B/09：先按回填投影校验存量行 CHECK，违规拒绝后再落列定义。
        this._assertExistingRowsCheck(field, definition);
        this._schema[field] = normalizeVectorDef(definition);
        // audit16 A-10：按 AFTER <col> / FIRST 子句重排列顺序（此前位置子句被丢弃，新列追加到末尾）
        if (position) this._reorderColumn(field, position);
        // P1-14: 更新缓存字段列表，使新列的 unique/required 约束生效
        if (!this._cachedSchemaFields.includes(field)) this._cachedSchemaFields.push(field);
        if (definition.unique && !this._cachedUniqueFields.includes(field)) this._cachedUniqueFields.push(field);
        if (definition.required && !this._cachedRequiredFields.includes(field)) this._cachedRequiredFields.push(field);
        if (definition.default !== undefined) {
            this._defaults[field] = definition.default;
            for (const row of this._rows) {
                if (row[field] === undefined) {
                    row[field] = typeof definition.default === 'function' ? definition.default() : definition.default;
                }
            }
        }
        this._registerChecks(field, definition);
        const fkDefs = Array.isArray(definition.foreignKeys) && definition.foreignKeys.length
            ? definition.foreignKeys
            : (definition.foreignKey ? [definition.foreignKey] : []);
        for (const fkDef of fkDefs) {
            const entry = {
                field,
                table: fkDef.table,
                refField: fkDef.field || 'id',
                onDelete: fkDef.onDelete || 'restrict',
                onUpdate: fkDef.onUpdate || 'restrict',
            };
            if (fkDef.name) entry.name = fkDef.name;
            this._foreignKeys.push(entry);
        }
        if (definition.computed) this._computedFields[field] = definition.computed;
        if (definition.autoIncrement) {
            // MySQL 口径：至多一个 AUTO_INCREMENT 列；第二个在 DDL 阶段拒绝。
            const existing = this._autoIncrementFields
                .filter(f => !(this._schema[f] && this._schema[f].__implicit));
            if (existing.length > 0) throw createError('ER_WRONG_FIELD_WITH_GROUP');
        }
        if (definition.autoIncrement && !this._autoIncrementFields.includes(field)) {
            this._autoIncrementFields.push(field);
            this._autoIncrementCounters[field] = 0;
            if (this._autoIncrementField === null) this._autoIncrementField = field;
        }
        if (['date', 'datetime', 'timestamp', 'time'].includes(definition.type)) {
            this._dateFields[field] = definition.type;
        }
        if (definition.primaryKey || definition.unique) {
            const uniq = !!(definition.unique || (definition.primaryKey && this._primaryKeys.length <= 1));
            this._btrees[field] = new BTree(64, uniq);
            this._rebuildBTree(field);
        }
        // P1-8: 添加主键列时设置 _primaryKey 并重建 pkIndex
        if (definition.primaryKey) {
            this._primaryKey = field;
            if (this._pkIndex) this._pkIndex.clear();
            for (let i = 0; i < this._rows.length; i++) {
                const val = this._rows[i][field];
                if (val !== undefined && val !== null) this._pkIndex.set(val, i);
            }
        }
        this._refreshSchemaCache();
        this._dirty = true;
        this._db._markDirty(this._name);
        this._markAllRowsDirty();   // schema 变更：整表重写
        this._persistSchemaChange(); // #474：立即落快照，避免崩溃后 schema 与 WAL 行分歧
        return this;
    }

    // audit16 A-10：把新列按 FIRST / AFTER 位置重排进 _schema（对象键顺序即列顺序）。
    _reorderColumn(field, position) {
        if (!this._schema[field]) return;
        const keys = Object.keys(this._schema);
        const next = {};
        if (position === 'first') {
            next[field] = this._schema[field];
            for (const k of keys) if (k !== field) next[k] = this._schema[k];
        } else if (position && position.after) {
            const anchor = position.after;
            if (!this._schema[anchor]) throw createError('ER_BAD_FIELD_ERROR', anchor, this._name);
            if (anchor === field) return;
            for (const k of keys) {
                if (k === field) continue;
                next[k] = this._schema[k];
                if (k === anchor) next[field] = this._schema[field];
            }
            if (!(field in next)) next[field] = this._schema[field];
        } else {
            return;
        }
        this._schema = next;
    }

    dropColumn(field) {
        if (!this._schema[field]) throw createError('ER_CANT_DROP_FIELD', field);
        delete this._schema[field];
        delete this._defaults[field];
        delete this._btrees[field];
        delete this._indexes[field];
        // R18-B2：同步清理索引登记表中引用已删除列的条目（含复合索引），
        // 否则 SHOW INDEX 仍报旧列、DROP INDEX 找不到物理索引。
        const regMap = this._db && this._db._indexRegistry;
        if (regMap && typeof regMap.entries === 'function') {
            for (const [regKey, entry] of Array.from(regMap.entries())) {
                if (entry && entry.table === this._name && Array.isArray(entry.columns) && entry.columns.includes(field)) {
                    regMap.delete(regKey);
                }
            }
        }
        this._checkConstraints = this._checkConstraints.filter(c => c.field !== field);
        this._foreignKeys = this._foreignKeys.filter(fk => fk.field !== field);
        delete this._computedFields[field];
        delete this._dateFields[field];
        // DROP COLUMN 必须同步移除引用该列的（复合）唯一组登记，
        // 否则残留组按已删除列名取值为 undefined，后续唯一校验被静默跳过。
        this._uniqueIndexes = (this._uniqueIndexes || []).filter(u => !(u.columns || []).includes(field));
        for (const row of this._rows) {
            delete row[field];
        }
        // P1-8: 删除主键列时清空 pkIndex
        if (this._primaryKey === field) {
            this._primaryKey = null;
            if (this._pkIndex) this._pkIndex.clear();
        }
        if (this._autoIncrementFields && this._autoIncrementFields.includes(field)) {
            this._autoIncrementFields = this._autoIncrementFields.filter(f => f !== field);
            delete this._autoIncrementCounters[field];
            if (this._autoIncrementField === field) this._autoIncrementField = this._autoIncrementFields[0] || null;
        }
        this._refreshSchemaCache();
        this._dirty = true;
        this._db._markDirty(this._name);
        this._markAllRowsDirty();   // schema 变更：整表重写
        this._persistSchemaChange(); // #474：立即落快照，避免崩溃后 schema 与 WAL 行分歧
        return this;
    }

    /**
     * #357：列改名后，CHECK 约束里写死的列名必须一起改写并重编译。
     * 此前只改了 _checkConstraints[].field（列归属），表达式文本仍是旧列名，
     * 于是 `CHECK (a > 0)` 在 a 改名成 b 之后开始求值 null/旧字段 → 约束静默失效。
     */
    _rewriteColumnRefs(oldName, newName) {
        const esc = String(oldName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`\\b${esc}\\b`, 'g');
        const rewrite = (txt) => String(txt).replace(re, newName);
        for (const [col, def] of Object.entries(this._schema || {})) {
            if (!def || typeof def !== 'object') continue;
            let changed = false;
            if (typeof def.checkSql === 'string' && def.checkSql) {
                const next = rewrite(def.checkSql);
                if (next !== def.checkSql) { def.checkSql = next; changed = true; }
            }
            if (typeof def.check === 'string') {
                const next = rewrite(def.check);
                if (next !== def.check) { def.check = next; changed = true; }
            }
            if (changed && typeof def.checkSql === 'string' && def.checkSql) {
                // _checkConstraints 里存的是编译后的 fn，光改文本不会生效，必须重编译替换
                const fn = compileCheckSql(def.checkSql);
                if (fn) {
                    const entry = this._checkConstraints.find(c => c.field === col);
                    if (entry) entry.fn = fn;
                    else this._checkConstraints.push({ field: col, fn });
                }
            }
            if (Array.isArray(def.checks)) {
                for (const entry of def.checks) {
                    if (!entry || typeof entry.sql !== 'string') continue;
                    const next = rewrite(entry.sql);
                    if (next === entry.sql) continue;
                    entry.sql = next;
                    if (typeof entry.fn === 'function') entry.fn = compileCheckSql(next);
                }
            }
        }
        // 表级 CHECK 若带独立文本也一并改写
        for (const c of (this._checkConstraints || [])) {
            if (!c || typeof c.sql !== 'string') continue;
            const next = rewrite(c.sql);
            if (next === c.sql) continue;
            c.sql = next;
            try { c.fn = compileCheckSql(next); } catch (_) { /* 保存路径会报错 */ }
        }
    }

    renameColumn(oldName, newName) {
        if (!this._schema[oldName]) throw createError('ER_BAD_FIELD_ERROR', oldName, this._name);
        if (this._schema[newName]) throw createError('ER_DUP_FIELDNAME', newName);
        // 按原顺序重建 schema：直接 delete+赋值会把该列挪到末尾，破坏 SELECT * 列序。
        const nextSchema = {};
        for (const [k, v] of Object.entries(this._schema)) {
            nextSchema[k === oldName ? newName : k] = v;
        }
        this._schema = nextSchema;
        if (this._defaults[oldName] !== undefined) {
            this._defaults[newName] = this._defaults[oldName];
            delete this._defaults[oldName];
        }
        if (this._btrees[oldName]) {
            this._btrees[newName] = this._btrees[oldName];
            delete this._btrees[oldName];
            this._btrees[newName].clear();
            for (let i = 0; i < this._rows.length; i++) {
                const val = this._rows[i][newName];
                if (val !== undefined && val !== null) this._btrees[newName].insert(val, i);
            }
        }
        for (const row of this._rows) {
            if (!(oldName in row)) continue;
            const rebuilt = {};
            for (const [k, v] of Object.entries(row)) rebuilt[k === oldName ? newName : k] = v;
            for (const k of Object.keys(row)) delete row[k];
            Object.assign(row, rebuilt);
        }
        if (this._indexes[oldName]) {
            this._indexes[newName] = this._indexes[oldName];
            delete this._indexes[oldName];
        }
        for (const fk of this._foreignKeys) {
            if (fk.field === oldName) fk.field = newName;
        }
        this._checkConstraints = this._checkConstraints.map(c =>
            c.field === oldName ? { ...c, field: newName } : c);
        if (this._computedFields[oldName]) {
            this._computedFields[newName] = this._computedFields[oldName];
            delete this._computedFields[oldName];
        }
        if (this._dateFields[oldName]) {
            this._dateFields[newName] = this._dateFields[oldName];
            delete this._dateFields[oldName];
        }
        if (this._primaryKey === oldName) this._primaryKey = newName;
        if (Array.isArray(this._primaryKeys)) {
            this._primaryKeys = this._primaryKeys.map(k => (k === oldName ? newName : k));
        }
        if (Array.isArray(this._autoIncrementFields)) {
            this._autoIncrementFields = this._autoIncrementFields.map(f => (f === oldName ? newName : f));
        }
        if (this._autoIncrementCounters && oldName in this._autoIncrementCounters) {
            this._autoIncrementCounters[newName] = this._autoIncrementCounters[oldName];
            delete this._autoIncrementCounters[oldName];
        }
        if (this._autoIncrementField === oldName) this._autoIncrementField = newName;
        // 复合/单列唯一组的列登记与 key 必须随列改名迁移，否则唯一校验按旧列名取值而静默跳过。
        for (const u of this._uniqueIndexes || []) {
            if (Array.isArray(u.columns)) {
                u.columns = u.columns.map(c => (c === oldName ? newName : c));
                u.key = u.columns.join('\u001f');
            }
        }
        // 显式命名索引登记（SHOW INDEX / DROP INDEX 的反查表）同步列名。
        if (this._db && this._db._indexRegistry && typeof this._db._indexRegistry.forEach === 'function') {
            for (const entry of this._db._indexRegistry.values()) {
                if (!entry || String(entry.table).toLowerCase() !== String(this._name).toLowerCase()) continue;
                if (Array.isArray(entry.columns)) {
                    entry.columns = entry.columns.map(c => (c === oldName ? newName : c));
                }
            }
        }
        this._rewriteColumnRefs(oldName, newName);
        // audit11 B/08：父表被引用列改名，级联更新子表外键 refField。
        if (this._db && typeof this._db._rewriteForeignKeyRefField === 'function') {
            this._db._rewriteForeignKeyRefField(this._name, oldName, newName);
        }
        // 列改名同步重写依赖视图 AST 中的列引用，否则视图仍指向旧列名而报 1054。
        if (this._db && typeof this._db._rewriteViewColumnRefs === 'function') {
            this._db._rewriteViewColumnRefs(this._name, oldName, newName);
        }
        this._refreshSchemaCache();
        this._cachedNumericFields = this._cachedSchemaFields.filter(f => ['integer', 'int', 'float', 'number', 'decimal'].includes(this._schema[f] && this._schema[f].type));
        this._cachedComputedFields = this._cachedSchemaFields.filter(f => this._computedFields[f]);
        this._dirty = true;
        this._db._markDirty(this._name);
        this._markAllRowsDirty();   // schema 变更：整表重写
        this._persistSchemaChange(); // #474：立即落快照，避免崩溃后 schema 与 WAL 行分歧
        return this;
    }

    /**
     * ALTER 改类型 / 收紧必填时复核存量行（audit11 B/01、B/02）：
     * - 新定义 required：存量 NULL/undefined 直接拒绝（ER_BAD_NULL_ERROR），
     *   不能让违反 NOT NULL 的历史行与新约束共存；
     * - 类型有定义：按新列定义把存量值归一；无法转换的值拒绝
     *   （ER_TRUNCATED_WRONG_VALUE），不能让错类型值静默留在别的类型列里。
     * 先干跑收集转换结果，全部通过后再回写，中途失败不留半转换状态。
     */
    _migrateExistingRowsForColumn(field, def) {
        const merged = { ...this._schema[field], ...def };
        const type = String(merged.type || '').toLowerCase();
        const required = !!merged.required;
        const converted = new Map();
        for (let i = 0; i < this._rows.length; i++) {
            const row = this._rows[i];
            const v = row[field];
            if (v === undefined || v === null) {
                if (required) throw createError('ER_BAD_NULL_ERROR', field);
                continue;
            }
            // 日期/时间列的校验走 validateDateType，_coerceField 不覆盖，原样保留
            if (['date', 'datetime', 'timestamp', 'time'].includes(type)) continue;
            const out = {};
            this._coerceField(out, field, type, merged, row);
            if (out[field] !== undefined) converted.set(i, out[field]);
        }
        for (const [i, val] of converted) this._rows[i][field] = val;
    }

    /**
     * 存量行唯一/主键查重（audit11 B/04、B/05）：
     * NULL 分量按唯一语义跳过；primary=true 时 NULL 直接拒绝（ER_BAD_NULL_ERROR）。
     * 重复非空键抛 ER_DUP_ENTRY，不能让重复历史行与新约束共存。
     */
    _assertExistingRowsUnique(columns, keyName, { primary = false } = {}) {
        const seen = new Set();
        for (const row of this._rows) {
            if (columns.some(c => row[c] === undefined || row[c] === null)) {
                if (primary) throw createError('ER_BAD_NULL_ERROR', columns.join(','));
                continue;
            }
            const k = columns.map(c => String(uniqueCompareKey(row[c], this._schema[c]))).join('\u001f');
            if (seen.has(k)) throw createError('ER_DUP_ENTRY', k, keyName || columns.join(','));
            seen.add(k);
        }
    }

    /**
     * 加列前按回填投影值预查重（audit11 B/05）：在列定义/默认值登记变更之前
     * 拒绝重复，避免抛错时留下已回填的重复幽灵列。
     */
    _assertProjectionUnique(def, values, keyName) {
        const seen = new Set();
        for (const v of values) {
            if (v === undefined || v === null) continue;
            const k = String(uniqueCompareKey(v, def));
            if (seen.has(k)) throw createError('ER_DUP_ENTRY', k, keyName);
            seen.add(k);
        }
    }

    modifyColumn(field, definition) {
        if (!this._schema[field]) throw createError('ER_BAD_FIELD_ERROR', field, this._name);
        // 先按新定义校验/转换存量行，通过后再替换 schema；中途失败不留半变更状态。
        this._migrateExistingRowsForColumn(field, definition);
        this._schema[field] = normalizeVectorDef({ ...this._schema[field], ...definition });
        if (definition.default !== undefined) this._defaults[field] = definition.default;
        this._checkConstraints = this._checkConstraints.filter(c => c.field !== field);
        this._registerChecks(field, definition);
        if (definition.primaryKey !== undefined || definition.unique !== undefined) {
            if (definition.primaryKey || definition.unique) {
                const uniq = !!(definition.unique || (definition.primaryKey && this._primaryKeys.length <= 1));
                if (!this._btrees[field] || this._btrees[field]._unique !== uniq) {
                    this._btrees[field] = new BTree(64, uniq);
                }
                this._rebuildBTree(field);
            } else {
                delete this._btrees[field];
            }
        }
        if (definition.type && ['date', 'datetime', 'timestamp', 'time'].includes(definition.type)) {
            this._dateFields[field] = definition.type;
        } else if (definition.type) {
            delete this._dateFields[field];
        }
        this._refreshSchemaCache();
        this._dirty = true;
        this._db._markDirty(this._name);
        this._markAllRowsDirty();   // schema 变更：整表重写
        this._persistSchemaChange(); // #474：立即落快照，避免崩溃后 schema 与 WAL 行分歧
        return this;
    }

    describe() {
        return {
            name: this._name,
            columns: { ...this._schema },
            primaryKey: this._primaryKey,
            rowCount: this._getVisibleRows().length,
            btreeIndexes: Object.keys(this._btrees),
            hashIndexes: Object.keys(this._indexes),
            softDelete: this._softDelete,
            foreignKeys: this._foreignKeys.map(fk => ({ field: fk.field, table: fk.table }))
        };
    }

    /**
     * #474：DDL 后立刻落快照。WAL 只能重放行变更，没有 schema op；
     * 若 schema 变更只留在内存，快照前的崩溃回放会把新列挂到旧 schema 上。
     * 事务中不能落盘（会固化未提交状态），调用方稍后提交的快照会包含 DDL。
     */
    _persistSchemaChange() {
        const db = this._db;
        if (!db || db._transaction || db._txId !== undefined || typeof db.save !== 'function') return;
        try { db.save(); } catch (_) { /* 只读/内存等场景忽略 */ }
    }

    /**
     * #451：落盘用的 schema 快照。复合唯一组不落在任何单列定义里，
     * 必须随 schema 一起持久化（meta / jsql 头 / legacy 快照），
     * 否则重启后 _uniqueIndexes 为空、重复组合键被静默接受。
     * 重载时构造器从 schema.__uniqueGroups__ 重建 _uniqueIndexes。
     */
    _persistedSchema() {
        const out = { ...this._schema };
        const groups = (this._uniqueIndexes || [])
            .filter(u => u.columns && u.columns.length >= 2 && u.name !== 'PRIMARY')
            .map(u => u.columns.slice());
        if (groups.length > 0) out.__uniqueGroups__ = groups;
        else delete out.__uniqueGroups__;
        // #475：非唯一二级索引列名清单随 schema 落盘
        const indexes = Object.keys(this._indexes);
        if (indexes.length > 0) out.__indexes__ = indexes;
        else delete out.__indexes__;
        return out;
    }

    selectInto(newTableName, newSchema, query = {}) {
        const rows = this._applyFilterOptimized(this._getVisibleRows(), query);
        this._db.createTable(newTableName, newSchema);
        const newTable = this._db._tables[newTableName];
        for (const row of rows) {
            newTable.insert(row);
        }
        return newTable;
    }

    textSearch(field, terms) {
        const searchTerms = Array.isArray(terms) ? terms : terms.split(/\s+/);
        const rows = this._getVisibleRows();
        const scored = [];
        for (const row of rows) {
            const value = String(row[field] || '').toLowerCase();
            let score = 0;
            for (const term of searchTerms) {
                const t = term.toLowerCase();
                const idx = value.indexOf(t);
                if (idx !== -1) {
                    score += 10 + (idx === 0 ? 5 : 0) + (value === t ? 20 : 0)
                        + (value.length - idx) / value.length * 5;
                }
            }
            if (score > 0) scored.push({ ...row, _score: score });
        }
        return scored.sort((a, b) => b._score - a._score);
    }

    // ============================================================
    // 索引
    // ============================================================

    createIndex(field, opts) {
        // CREATE [UNIQUE] INDEX：支持复合列与唯一约束注册
        if (Array.isArray(field) || (opts && (opts.unique || opts.name))) {
            const columns = Array.isArray(field) ? field.slice() : [field];
            if (opts && opts.unique) {
                const key = columns.join('\u001f');
                // #207：在已有重复键的数据上建唯一索引必须失败，不能静默建成
                // #245：重复判定用折叠键，与写入路径同一口径
                const seen = new Set();
                for (const row of this._rows) {
                    if (columns.some(c => row[c] === undefined || row[c] === null)) continue;
                    const k = columns.map(c => String(uniqueCompareKey(row[c], this._schema[c]))).join('\u001f');
                    if (seen.has(k)) throw createError('ER_DUP_ENTRY', k, columns.join(','));
                    seen.add(k);
                }
                if (!this._uniqueIndexes.some(u => u.key === key)) {
                    this._uniqueIndexes.push({ name: opts.name, columns, key });
                }
                // 单列唯一索引复用 schema.unique 的成熟校验路径（insert/update 全覆盖）
                if (columns.length === 1 && this._schema[columns[0]]) {
                    this._schema[columns[0]].unique = true;
                    if (!this._cachedUniqueFields.includes(columns[0])) this._cachedUniqueFields.push(columns[0]);
                }
            }
            for (const col of columns) if (!this._indexes[col]) this.createIndex(col);
            return this._uniqueIndexes;
        }
        this._indexes[field] = new Map();
        for (let i = 0; i < this._rows.length; i++) {
            const value = this._rows[i][field];
            if (value !== undefined) {
                const k = this._idxKey(value);
                if (!this._indexes[field].has(k)) {
                    this._indexes[field].set(k, []);
                }
                this._indexes[field].get(k).push(i);
            }
        }
        // #716：普通（非唯一）二级索引同时维护一棵有序 B-Tree。
        // 此前只有主键/唯一列建 BTree，普通索引仅有哈希 Map —— 只能服务等值匹配，
        // ORDER BY / 范围顺序遍历仍对全量行做数组排序。写入路径
        //（_addToIndexes / _removeFromIndexes）已统一遍历 this._btrees 维护，
        // 这里只需建树并回填存量行；主键/唯一列已有 unique=true 的树，不覆盖。
        if (this._schema[field] && !this._btrees[field]) {
            this.createBTreeIndex(field, false);
        }
        return this._indexes[field];
    }

    // 复合唯一索引校验：NULL 不参与唯一性；excludeIndex 供 UPDATE 跳过自身
    _checkCompositeUnique(data, excludeIndex, existingSets) {
        const uniques = this._uniqueIndexes || [];
        for (let j = 0; j < uniques.length; j++) {
            const u = uniques[j];
            if (u.columns.length < 2) continue;
            if (u.columns.some(c => data[c] === undefined || data[c] === null)) continue;
            // #245：复合键同样按折叠口径比较（各列用自己的列定义决定是否折叠）
            const k = u.columns.map(c => String(uniqueCompareKey(data[c], this._schema[c]))).join('\u001f');
            if (existingSets) {
                if (existingSets[j].has(k)) throw createError('ER_DUP_ENTRY', k, u.columns.join(','));
                existingSets[j].add(k);
            } else {
                for (let i = 0; i < this._rows.length; i++) {
                    if (i === excludeIndex) continue;
                    const row = this._rows[i];
                    if (row._deleted) continue;
                    if (u.columns.some(c => row[c] === undefined || row[c] === null)) continue;
                    const rk = u.columns.map(c => String(uniqueCompareKey(row[c], this._schema[c]))).join('\u001f');
                    if (rk === k) {
                        throw createError('ER_DUP_ENTRY', k, u.columns.join(','));
                    }
                }
            }
        }
    }

    _compositeUniqueSets() {
        return (this._uniqueIndexes || []).map(u => {
            const set = new Set();
            for (const row of this._rows) {
                if (row._deleted) continue;
                if (u.columns.some(c => row[c] === undefined || row[c] === null)) continue;
                // #245：折叠键，与写入路径一致
                set.add(u.columns.map(c => String(uniqueCompareKey(row[c], this._schema[c]))).join('\u001f'));
            }
            return set;
        });
    }

    dropIndex(field) {
        delete this._indexes[field];
        delete this._btrees[field];
    }

    /**
     * 创建 B-Tree 索引（O(log n) 查询）
     */
    createBTreeIndex(field, unique = false) {
        this._btrees[field] = new BTree(64, unique);
        this._rebuildBTree(field);
        return this._btrees[field];
    }

    _rebuildBTree(field) {
        if (this._btrees[field]) {
            this._btrees[field].clear();
            for (let i = 0; i < this._rows.length; i++) {
                const val = this._rows[i][field];
                if (val !== undefined && val !== null) {
                    this._btrees[field].insert(val, i);
                }
            }
        }
    }


    _rebuildAllBTrees() {
        for (const field of Object.keys(this._btrees)) {
            this._rebuildBTree(field);
        }
    }

    // ============================================================
    // 事件钩子
    // ============================================================

    on(event, callback) {
        if (this._hooks[event]) {
            this._hooks[event].push(callback);
        }
        return this;
    }

    off(event, callback) {
        if (this._hooks[event]) {
            this._hooks[event] = this._hooks[event].filter(cb => cb !== callback);
        }
        return this;
    }

    // ============================================================
    // 内部: 过滤器（B-Tree 加速）
    // ============================================================

    _rowsFromIndices(indices) {
        const subset = [];
        for (let i = 0; i < indices.length; i++) {
            const row = this._rows[indices[i]];
            if (row) subset.push(row);
        }
        return subset;
    }

    _likePrefix(pattern) {
        if (typeof pattern !== 'string' || pattern.length === 0) return null;
        if (pattern[0] === '%' || pattern[0] === '_') return null;
        let end = pattern.length;
        for (let i = 0; i < pattern.length; i++) {
            const c = pattern[i];
            if (c === '%' || c === '_') { end = i; break; }
        }
        return end > 0 ? pattern.slice(0, end) : null;
    }

    /**
     * Issue #44：按列声明类型归一查询值。
     *
     * 索引（B-Tree / hash）命中用的是严格 ===，所以字符串 '5' 永远搜不到
     * INT 列里的数字 5，表现为「静默返回空」；SQL 的 WHERE 路径早就在
     * 解析阶段强转过了，文档 API 这条路径没有。
     *
     * 归一结果与 insert 时 _validateDataTypes 的产物一致（整数 → number/BigInt、
     * 浮点 → number、布尔 → boolean、字符串列 → string）。无法归一的值原样返回。
     */
    _coerceQueryValue(field, value) {
        const def = this._schema && this._schema[field];
        if (!def || typeof def === 'string' || value === null || value === undefined) return value;
        // 日期列：Date 查询值先归一成落库的字符串形态（validateDateType 与
        // insert 路径同一套），否则 find({d: new Date(...)}) 的条件永远不等
        const dateType = this._dateFields[field];
        if (dateType && value instanceof Date) {
            try { return validateDateType(value, dateType, field); } catch (_) { return value; }
        }
        const t = String(def.type || '').toLowerCase();
        if (t === 'integer' || t === 'int' || t === 'bigint') {
            if (typeof value === 'bigint') {
                return (value >= SAFE_INT_MIN && value <= SAFE_INT_MAX) ? Number(value) : value;
            }
            if (typeof value === 'number') return value;
            if (typeof value === 'string' && DECIMAL_INT_RE.test(value.trim())) {
                try { return normalizeInteger(value.trim(), t); } catch (_) { return value; }
            }
            return value;
        }
        if (t === 'float' || t === 'double' || t === 'number' || t === 'real') {
            if (typeof value === 'number') return value;
            if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) return Number(value);
            return value;
        }
        if (t === 'boolean' || t === 'bool') {
            if (typeof value === 'boolean') return value;
            if (value === 0 || value === 1) return !!value;
            if (typeof value === 'string' && ['true', 'false', '1', '0'].includes(value.toLowerCase())) {
                return value.toLowerCase() === 'true' || value === '1';
            }
            return value;
        }
        if (t === 'string' || t === 'text' || t === 'varchar' || t === 'char') {
            if (typeof value === 'string') return value;
            if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date) return String(value);
            return value;
        }
        return value;
    }

    /** 按 schema 归一 query 中的等值 / $eq / $in / 范围值（Issue #44）。 */
    _coerceQuery(query) {
        let out = null;
        const set = (field, value) => {
            if (!out) out = { ...query };
            out[field] = value;
        };
        for (const [field, condition] of Object.entries(query)) {
            if (field === '$or' || field === '$and' || field === '$nor') {
                if (Array.isArray(condition)) {
                    const subs = condition.map(c => (c && typeof c === 'object' && !Array.isArray(c)) ? this._coerceQuery(c) : c);
                    if (subs.some((s, i) => s !== condition[i])) set(field, subs);
                }
                continue;
            }
            if (field === '$not' || field[0] === '$' || !this._schema[field]) continue;
            const next = this._coerceCondition(field, condition);
            if (next !== condition) set(field, next);
        }
        return out || query;
    }

    _coerceCondition(field, condition) {
        // 零枚举键对象（Date / ObjectId / Buffer）是「值」不是条件结构，
        // 也要过 _coerceQueryValue（日期列的 Date 查询值在等值路径同样要归一）
        if (condition === null || typeof condition !== 'object' || condition instanceof RegExp
            || Object.keys(condition).length === 0) {
            return this._coerceQueryValue(field, condition);
        }
        if (Array.isArray(condition)) {
            const next = condition.map(v => this._coerceQueryValue(field, v));
            return next.some((v, i) => v !== condition[i]) ? next : condition;
        }
        const keys = Object.keys(condition);
        if (keys.length === 0 || !keys.every(k => k[0] === '$')) return condition;
        let copy = null;
        for (const [op, val] of Object.entries(condition)) {
            let next = val;
            if (op === '$eq' || op === '$ne' || op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') {
                next = this._coerceQueryValue(field, val);
            } else if ((op === '$in' || op === '$nin' || op === '$between') && Array.isArray(val)) {
                next = val.map(v => this._coerceQueryValue(field, v));
            }
            if (next !== val) {
                if (!copy) copy = { ...condition };
                copy[op] = next;
            }
        }
        return copy || condition;
    }

    /**
     * Issue #44：索引查找前先把查询值归一成列声明类型，避免 '5' 查不到 5
     *
     * Mongo 数组语义落地后，还多了一层索引正确性约束：B-Tree / hash 索引的
     * 键是整字段值（数组只会以整体为键），数组字段的「元素命中」行不会
     * 出现在索引候选里 —— 索引预过滤会静默丢行。schemaless 字段与
     * object/array/json 类型列可能存数组，跳过索引快路径走全表过滤；
     * 标量类型列的写入被 _validateDataTypes 挡住数组，索引仍然安全。
     */
    _fieldMayHoldArrays(field) {
        const def = this._schema[field];
        if (!def) return true;
        const t = (typeof def === 'string' ? def : String(def.type || '')).toLowerCase();
        return t === '' || t === 'object' || t === 'array' || t === 'json' || t === 'jsonb';
    }

    _applyFilterOptimized(rows, query, opts) {
        // Issue #44：索引查找前先把查询值归一成列声明类型，避免 '5' 查不到 5
        const q = this._coerceQuery(query);
        // audit11 C/06：SQL 层按 CI 比较字符串，存储层匹配器是 CS。经 SQL 下推时
        // （opts._sqlCi）索引候选直接回传，交由 SQL 层 evaluateExpr 的 ciEq 复筛，
        // 不在 CS 匹配器里二次过滤；API 直连路径不传该标记，仍保持既有 CS 语义。
        const sqlCi = !!(opts && opts._sqlCi);
        const postFilter = (candidates) => sqlCi ? candidates : this._applyFilter(candidates, q);
        for (const [field, condition] of Object.entries(q)) {
            if (field === '$or' || field === '$and' || field === '$nor' || field === '$not') continue;
            if ((this._indexes[field] || this._btrees[field]) && this._fieldMayHoldArrays(field)) continue;
            // #716 兼容：字符串列的所有索引分支必须让位于 #723 的 CI 折叠语义。
            // B-Tree 的 search / prefix / range 都是精确（区分大小写）比较，
            // 若抢在哈希索引之前使用，`WHERE code='ALPHA'` 会漏掉 'alpha'。
            // 字符串列统一走哈希索引（_indexes）或全表求值。
            const colDef = this._schema[field];
            const isStrCol = !!(colDef && ['text', 'varchar', 'char', 'string']
                .includes(String(colDef.type || '').toLowerCase()));
            if (typeof condition !== 'object' || condition === null || Array.isArray(condition) || condition instanceof RegExp) {
                if (this._btrees[field] && !isStrCol) {
                    const indices = this._btrees[field].search(condition);
                    // #44：索引未命中时回落全表过滤——索引键是严格相等的，
                    // 类型/形态不一致的行会被漏掉，不能直接断言「没有数据」。
                    if (indices.length === 0) return postFilter(rows);
                    return postFilter(this._rowsFromIndices(indices));
                }
                if (this._indexes[field]) {
                    const idxs = this._ciIndexLookup(field, condition);
                    if (idxs.length === 0) return postFilter(rows);
                    return postFilter(this._rowsFromIndices(idxs));
                }
                // 字符串列没有哈希索引时落到循环末尾的全表过滤（B-Tree 是 CS，
                // 直接用它会把大小写等价行漏掉）。
            }
            if (condition && typeof condition === 'object') {
                if (this._btrees[field] && !isStrCol && Array.isArray(condition.$in) && condition.$in.length > 0) {
                    const indices = this._btrees[field].searchMany(condition.$in);
                    if (indices.length === 0) return postFilter(rows);
                    return postFilter(this._rowsFromIndices(indices));
                }
                if (this._btrees[field] && !isStrCol && typeof condition.$like === 'string') {
                    const prefix = this._likePrefix(condition.$like);
                    if (prefix) {
                        const indices = this._btrees[field].prefix(prefix);
                        if (indices.length === 0) return postFilter(rows);
                        return postFilter(this._rowsFromIndices(indices));
                    }
                }
                if (this._btrees[field] && !isStrCol && (condition.$gt !== undefined || condition.$gte !== undefined ||
                    condition.$lt !== undefined || condition.$lte !== undefined || condition.$between)) {
                    let min, max, exclusiveMin = false, exclusiveMax = false;
                    if (condition.$between && Array.isArray(condition.$between) && condition.$between.length === 2) {
                        min = condition.$between[0];
                        max = condition.$between[1];
                    } else {
                        if (condition.$gte !== undefined) min = condition.$gte;
                        else if (condition.$gt !== undefined) { min = condition.$gt; exclusiveMin = true; }
                        if (condition.$lte !== undefined) max = condition.$lte;
                        else if (condition.$lt !== undefined) { max = condition.$lt; exclusiveMax = true; }
                    }
                    if (min === undefined && max === undefined) continue;
                    let indices;
                    if (min !== undefined && max !== undefined) {
                        indices = this._btrees[field].range(min, max);
                    } else if (min !== undefined) {
                        indices = exclusiveMin ? this._btrees[field].greaterThan(min) : this._btrees[field].greaterThanEqual(min);
                    } else {
                        indices = exclusiveMax ? this._btrees[field].lessThan(max) : this._btrees[field].lessThanEqual(max);
                    }
                    // 与等值/$in 路径一致：空命中回落全表过滤，不能当「无数据」
                    if (indices.length === 0) return postFilter(rows);
                    return postFilter(this._rowsFromIndices(indices));
                }
            }
        }
        return postFilter(rows);
    }

    // audit11 C/06：字符串索引键按小写折叠存储/查找（CI），等值命中 O(1)，
    // 大小写等价行落在同一桶；其余类型保持原值键。
    _idxKey(v) {
        return typeof v === 'string' ? v.toLowerCase() : v;
    }

    _ciIndexLookup(field, condition) {
        const map = this._indexes[field];
        if (!map) return [];
        return map.get(this._idxKey(condition)) || [];
    }

    /**
     * 把 filter 编译成一个谓词函数。
     *
     * 动机（实测数据，10 万行）：
     *   _matchRow 每行都要做 Object.entries(query)、Object.keys(condition)、
     *   以及一串 startswith 判断。这部分占单次全表扫描耗时的 **98%** ——
     *   点查 13.9ms/次，其中 13.6ms 是反射；同样语义的手写循环只要 0.28ms。
     *   $like / $regex 更糟：正则每行每字段重编一次。
     *
     * 做法：编译一次，把字段、路径、操作符、正则全部预先解析好，
     * 循环里只剩取值和比较。语义与 _matchRow 逐一对应。
     *
     * 遇到冷门操作符（$inSub / $elemMatch / $textSearch / $expr …）
     * 时**只把那一个字段**退回 _matchRow，其余字段仍走快路径 ——
     * 既保住语义，也不让混合查询整体退回。
     */
    _compileMatcher(query) {
        const self = this;
        const parts = [];
        for (const [field, condition] of Object.entries(query)) {
            // --- 顶层逻辑操作符 ---
            if (field === '$or' || field === '$and' || field === '$nor') {
                if (!Array.isArray(condition)) { parts.push({ k: 0 }); continue; }   // 原实现直接 return false
                const k = field === '$or' ? 3 : field === '$and' ? 4 : 6;
                parts.push({ k, subs: condition.map(c => self._compileMatcher(c)) });
                continue;
            }
            if (field === '$not') {
                // $not 的条件形态太多（对象/标量都合法），整体退回，保证逐字一致
                parts.push({ k: 7, q: { $not: condition } });
                continue;
            }

            // --- 字段路径：点号路径预先切好，循环里不再 split/includes ---
            const path = (field.indexOf('.') !== -1 && field[0] !== '$') ? field.split('.') : null;

            // ObjectId 是值不是嵌套条件：没有这道守卫时会按 {_bytes,_hex} 结构
            // 匹配，任一侧被 toString() 缓存过 _hex 后等值静默失效
            // ObjectId / Date / Buffer 是值不是嵌套条件：没有这道守卫时会按
            // {自身可枚举键} 结构匹配（Date 键为空 → vacuous 全表匹配；ObjectId
            // 按 _bytes 结构比，被 toString() 缓存过 _hex 后等值静默失效）
            const plainObj = condition !== null && typeof condition === 'object'
                && !Array.isArray(condition) && !(condition instanceof RegExp)
                && !(condition instanceof ObjectId) && !(condition instanceof Date) && !Buffer.isBuffer(condition);

            if (!plainObj) {
                parts.push({ k: 1, path, field, target: self._normalizeVectorTarget(field, null, condition) });   // 等值
                continue;
            }

            const keys = Object.keys(condition);
            const isOp = keys.length > 0 && keys.every(k => k[0] === '$');
            if (!isOp) {
                // 嵌套对象匹配
                parts.push({ k: 5, path, field, sub: self._compileMatcher(condition) });
                continue;
            }

            // --- 操作符：能编译的编译，不能的整体退回这一字段 ---
            const ops = [];
            let ok = true;
            for (const [op, target] of Object.entries(condition)) {
                if (op === '$like' && typeof target === 'string') {
                    const escaped = target
                        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                        .replace(/%/g, '.*')
                        .replace(/_/g, '.');
                    ops.push({ op, re: new RegExp('^' + escaped + '$', 'i') });
                } else if (op === '$regex' && !(target instanceof RegExp) && typeof target === 'string') {
                    if (!isSafeRegex(target)) throw createError('ER_BAD_REGEX', String(target));
                    ops.push({ op, re: new RegExp(target) });
                } else if (FAST_MATCH_OPS.has(op)) {
                    ops.push({ op, target: self._normalizeVectorTarget(field, op, target) });
                } else {
                    ok = false;
                    break;
                }
            }
            if (!ok) { parts.push({ k: 7, q: { [field]: condition } }); continue; }
            parts.push({ k: 2, path, field, ops, cond: condition });
        }

        return function match(row) {
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                switch (p.k) {
                    case 1: {   // 等值
                        const v = p.path ? self._walk(row, p.path) : row[p.field];
                        // 数组目标按 IN 成员匹配（与 toSQL 的 IN 渲染口径一致）
                        if (Array.isArray(p.target)) {
                            if (!orAnyElement(v, el => arrayIncludesValue(p.target, el))) return false;
                            break;
                        }
                        // 数组值走通用匹配器（Mongo 元素语义）；标量保持快路径，
                        // 但相等判定补上 valuesEqual（同字节 ObjectId 不 ===）
                        if (Array.isArray(v)) {
                            if (!self._matchRow(row, { [p.field]: p.target })) return false;
                            break;
                        }
                        if (v !== p.target && !valuesEqual(v, p.target)) return false;
                        break;
                    }
                    case 2: {   // 操作符
                        const v = p.path ? self._walk(row, p.path) : row[p.field];
                        // 数组值整字段退回 _matchRow（元素语义逐操作符生效）
                        if (Array.isArray(v)) {
                            if (!self._matchRow(row, { [p.field]: p.cond })) return false;
                            break;
                        }
                        const ops = p.ops;
                        for (let j = 0; j < ops.length; j++) {
                            const o = ops[j];
                            const op = o.op;
                            if (op === '$eq') { if (v !== o.target && !valuesEqual(v, o.target)) return false; }
                            else if (op === '$ne') { if (valuesEqual(v, o.target)) return false; }
                            // 范围操作符 null/缺失永不命中（JS 的 null > -1 === true），
                            // 与 _matchOperator 的 anyElementRange 语义一致
                            else if (op === '$gt') { if (v == null || !(v > o.target)) return false; }
                            else if (op === '$gte') { if (v == null || !(v >= o.target)) return false; }
                            else if (op === '$lt') { if (v == null || !(v < o.target)) return false; }
                            else if (op === '$lte') { if (v == null || !(v <= o.target)) return false; }
                            else if (op === '$in') {
                                if (!Array.isArray(o.target) || !arrayIncludesValue(o.target, v)) return false;
                            }
                            else if (op === '$nin') {
                                // 非数组 target 时原实现返回 false（不匹配），不能当成通过
                                if (!Array.isArray(o.target) || arrayIncludesValue(o.target, v)) return false;
                            }
                            else if (op === '$between') {
                                if (!Array.isArray(o.target) || o.target.length !== 2 || v == null
                                    || !(v >= o.target[0]) || !(v <= o.target[1])) return false;
                            }
                            else if (op === '$exists') { if (o.target ? v === undefined : v !== undefined) return false; }
                            else if (op === '$isNull') {
                                const isn = v === null || v === undefined;
                                if (o.target ? !isn : isn) return false;
                            }
                            else if (op === '$startsWith') { if (typeof v !== 'string' || !v.startsWith(o.target)) return false; }
                            else if (op === '$endsWith') { if (typeof v !== 'string' || !v.endsWith(o.target)) return false; }
                            else if (op === '$contains') { if (!Array.isArray(v) || v.indexOf(o.target) === -1) return false; }
                            else if (op === '$type') { if (typeof v !== o.target) return false; }
                            else if (op === '$size') { if (!Array.isArray(v) || v.length !== o.target) return false; }
                            else if (op === '$like') {
                                if (typeof v !== 'string') return false;
                                if (!o.re.test(v)) return false;
                            }
                            else if (op === '$regex') {
                                if (o.re instanceof RegExp) { if (!o.re.test(String(v))) return false; }
                                else if (!o.re.test(v)) return false;
                            }
                            else { if (!self._matchOperator(v, op, o.target)) return false; }
                        }
                        break;
                    }
                    case 3: {   // $or
                        let hit = false;
                        for (let j = 0; j < p.subs.length; j++) { if (p.subs[j](row)) { hit = true; break; } }
                        if (!hit) return false;
                        break;
                    }
                    case 4: {   // $and
                        for (let j = 0; j < p.subs.length; j++) if (!p.subs[j](row)) return false;
                        break;
                    }
                    case 6: {   // $nor：任一子条件命中即不匹配
                        for (let j = 0; j < p.subs.length; j++) if (p.subs[j](row)) return false;
                        break;
                    }
                    case 5: {   // 嵌套对象
                        const v = p.path ? self._walk(row, p.path) : row[p.field];
                        if (v === null || typeof v !== 'object') return false;
                        if (!p.sub(v)) return false;
                        break;
                    }
                    case 7: {   // 退回原有逐字段求值
                        if (!self._matchRow(row, p.q)) return false;
                        break;
                    }
                    default: return false;   // k===0：原实现直接 return false
                }
            }
            return true;
        };
    }

    /** 点号路径取值，与 _resolvePath 的分支语义一致 */
    _walk(row, parts) {
        let v = row;
        for (let i = 0; i < parts.length; i++) {
            if (v === null || v === undefined) return undefined;
            v = v[parts[i]];
        }
        return v;
    }

    _applyFilter(rows, query) {
        const match = this._compileMatcher(query);
        const soft = this._softDelete;
        const result = [];
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            // 软删除行不应出现在任何查询结果中
            if (soft && r._deleted) continue;
            if (match(r)) result.push(r);
        }
        return result;
    }

    _matchRow(row, query) {
        // 空条件守卫：null/undefined 条件不参与匹配，避免 Object.entries 抛裸 TypeError。
        if (query === null || query === undefined) return false;
        for (const [field, condition] of Object.entries(query)) {
            if (field === '$or') {
                if (!Array.isArray(condition) || !condition.some(sub => this._matchRow(row, sub))) return false;
                continue;
            }
            if (field === '$and') {
                if (!Array.isArray(condition) || !condition.every(sub => this._matchRow(row, sub))) return false;
                continue;
            }
            if (field === '$nor') {
                // 与 Mongo / 绑定层 binding_filter.matchRow 口径一致：任一子条件命中即不匹配。
                if (!Array.isArray(condition) || condition.some(sub => this._matchRow(row, sub))) return false;
                continue;
            }
            if (field === '$not') {
                if (this._matchRow(row, condition)) return false;
                continue;
            }

            const value = this._resolvePath(row, field);

            if (condition !== null && typeof condition === 'object' && !Array.isArray(condition) && !(condition instanceof RegExp) && !(condition instanceof ObjectId)) {
                const keys = Object.keys(condition);
                const isOperator = keys.every(k => k.startsWith('$'));
                if (isOperator && keys.length > 0) {
                    for (const [op, target] of Object.entries(condition)) {
                        if (!this._matchOperator(value, op, this._normalizeVectorTarget(field, op, target))) return false;
                    }
                } else {
                    if (value !== null && typeof value === 'object') {
                        if (!this._matchRow(value, condition)) return false;
                    } else {
                        return false;
                    }
                }
            } else {
                // Mongo 数组语义：字段是数组时任一元素相等即匹配；
                // 条件值本身是数组时按 IN 成员匹配（与编译快路径/toSQL 口径一致）。
                const hit = Array.isArray(condition)
                    ? orAnyElement(value, el => arrayIncludesValue(condition, el))
                    : orAnyElement(value, el => valuesEqual(el, this._normalizeVectorTarget(field, null, condition)));
                if (!hit) return false;
            }
        }
        return true;
    }

    // 向量列的过滤目标与写入口径一致：数组/TypedArray 先归一为规范 JSON 串，
    // 否则存储串与数组直接比较永不命中。非向量列原样返回。
    _normalizeVectorTarget(field, op, target) {
        const def = this._schema && this._schema[field];
        if (!def || String(def.type || '').toLowerCase() !== 'vector') return target;
        const canon = (v) => {
            if (v === null || v === undefined || typeof v === 'string') return v;
            try { return normalizeVectorString(v); } catch (_) { return v; }
        };
        if (op === '$in' || op === '$nin' || op === '$all') {
            return Array.isArray(target) ? target.map(canon) : target;
        }
        return canon(target);
    }

    _matchOperator(value, op, target) {
        switch (op) {
            // 等值 / $in / $regex 家族带 Mongo 数组语义：字段是数组时任一
            // 元素命中即匹配；$ne / $nin 是同一语义的取反。
            case '$eq': return orAnyElement(value, el => valuesEqual(el, target));
            case '$ne': return !orAnyElement(value, el => valuesEqual(el, target));
            case '$gt': return anyElementRange(value, el => el > target);
            case '$gte': return anyElementRange(value, el => el >= target);
            case '$lt': return anyElementRange(value, el => el < target);
            case '$lte': return anyElementRange(value, el => el <= target);
            case '$in': return Array.isArray(target) && orAnyElement(value, el => arrayIncludesValue(target, el));
            case '$nin': return Array.isArray(target) && !orAnyElement(value, el => arrayIncludesValue(target, el));
            case '$like':
                if (typeof value !== 'string' || typeof target !== 'string') return false;
                {
                    const escaped = target
                        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                        .replace(/%/g, '.*')
                        .replace(/_/g, '.');
                    return new RegExp('^' + escaped + '$', 'i').test(value);
                }
            case '$regex':
                if (target instanceof RegExp) return orAnyElement(value, el => target.test(String(el)));
                if (!isSafeRegex(target)) throw createError('ER_BAD_REGEX', String(target));
                return orAnyElement(value, el => new RegExp(target).test(String(el)));
            case '$exists':
                return target ? value !== undefined : value === undefined;
            case '$between':
                return Array.isArray(target) && target.length === 2
                    && anyElementRange(value, el => el >= target[0] && el <= target[1]);
            case '$and':
                return Array.isArray(target) && target.every(sub => this._matchRow({ _val: value }, { _val: sub }));
            case '$or':
                return Array.isArray(target) && target.some(sub => this._matchRow({ _val: value }, { _val: sub }));
            case '$not':
                return !this._matchRow({ _val: value }, { _val: target });
            case '$contains':
                return Array.isArray(value) && value.includes(target);
            case '$type':
                // 'array' 特判：typeof 数组是 'object'，直接比永远不命中
                return target === 'array' ? Array.isArray(value) : typeof value === target;
            case '$size':
                return Array.isArray(value) && value.length === target;
            case '$all':
                // Mongo：数组字段须包含 target 中的每一个值（逐元素相等）；
                // 标量字段上 {$all:[x]} 退化为等值匹配；空 target 恒不匹配
                // （[].every() vacuous true 的陷阱）。shortcut: 不支持
                // $all: [{$elemMatch: ...}] 外键形式，需要时再补。
                return Array.isArray(target) && target.length > 0
                    && target.every(t => orAnyElement(value, el => valuesEqual(el, t)));
            case '$elemMatch':
                // 对象元素按子文档匹配；标量/数组元素包成 {_val: el} 走
                // 操作符路径（与上面 $and/$or 的值级匹配同一手法）——此前
                // 标量元素直接 el === target，操作符条件永远不命中。
                return Array.isArray(value) && value.some(el =>
                    (el !== null && typeof el === 'object' && !Array.isArray(el))
                        ? this._matchRow(el, target)
                        : this._matchRow({ _val: el }, { _val: target }));
            case '$isNull':
                return target ? value === null || value === undefined : value !== null && value !== undefined;
            case '$startsWith':
                return typeof value === 'string' && value.startsWith(target);
            case '$endsWith':
                return typeof value === 'string' && value.endsWith(target);
            case '$search':
                if (typeof value !== 'string') return false;
                const terms = Array.isArray(target) ? target : [target];
                return terms.every(t => value.toLowerCase().includes(t.toLowerCase()));
            case '$textSearch':
                if (typeof value !== 'string') return false;
                const sTerms = Array.isArray(target) ? target : target.split(/\s+/);
                return sTerms.some(t => value.toLowerCase().includes(t.toLowerCase()));
            case '$inSub':
                if (!target || !target.table) return false;
                const subRows = target.table._applyFilter(target.table._rows, target.query || {});
                return subRows.some(r => r[target.field] === value);
            case '$notInSub':
                if (!target || !target.table) return false;
                const subRows2 = target.table._applyFilter(target.table._rows, target.query || {});
                return !subRows2.some(r => r[target.field] === value);
            case '$expr':
                if (typeof target === 'function') return target(value);
                return false;
            default:
                return false;
        }
    }

    _resolvePath(row, field) {
        if (field.includes('.') && !field.startsWith('$')) {
            const parts = field.split('.');
            let value = row;
            for (const part of parts) {
                if (value === null || value === undefined) return undefined;
                value = value[part];
            }
            return value;
        }
        return row[field];
    }

    // ============================================================
    // 内部: 约束校验
    // ============================================================

    _validateConstraints(data, excludeIndex, uniqueTracker, opts = {}) {
        // CHECK 约束（含跨列/表级）：整行校验一次，不能按"当前列"门控 ——
        // 否则 UPDATE 只改 y 时，挂在 x 上的 CHECK(x > y) 就漏检了。
        this._enforceChecks(data);
        for (const [field, def] of Object.entries(this._schema)) {
            if (field === '_softDelete') continue;

            // NOT NULL
            if (def.required && (data[field] === undefined || data[field] === null)
                && !(def.autoIncrement && data[field] === undefined)) {
                throw createError('ER_BAD_NULL_ERROR', field);
            }

            // PRIMARY KEY 不允许显式 NULL。
            // CREATE TABLE 里只写 PRIMARY KEY 时 def.required 并没被置上（只有 NOT NULL 才会），
            // 于是 INSERT ... VALUES (NULL, ...) 能写进一行没有身份的数据：
            // 主键索引里查不到、二次插入也不冲突，等于绕过了唯一约束。
            // 自增主键例外：MySQL 会自行分配（这里 storage 层也已经逐行分配）。
            if ((def.primaryKey || def.primary === true) && !def.autoIncrement
                && data[field] === null) {
                throw createError('ER_BAD_NULL_ERROR', field);
            }

            // PRIMARY KEY 唯一性（复合主键交给 _checkCompositeUnique 按元组判定）
            if ((def.primaryKey || def.primary === true) && !(this._primaryKeys && this._primaryKeys.length > 1)
                && data[field] !== undefined && data[field] !== null) {
                // #245：主键同样按折叠口径判定（MySQL 主键按列排序规则比较）
                const key = uniqueCompareKey(data[field], def);
                let dup = false;
                if (uniqueTracker && uniqueTracker[field]) {
                    dup = uniqueTracker[field].has(key);
                } else if (key === data[field] && this._pkIndex) {
                    const idx = this._pkIndex.get(data[field]);
                    dup = idx !== undefined && idx !== null && idx !== excludeIndex;
                } else if (key === data[field]) {
                    const idx = this._rows.findIndex(r => !r._deleted && r[field] === data[field]);
                    dup = idx !== -1 && idx !== excludeIndex;
                } else {
                    // 折叠后与原值不同 → B-Tree / _pkIndex（存原值）查不到，按列扫描
                    for (let i = 0; i < this._rows.length; i++) {
                        if (i === excludeIndex) continue;
                        const row = this._rows[i];
                        if (!row || row._deleted) continue;
                        const rv = row[field];
                        if (rv === undefined || rv === null) continue;
                        if (uniqueCompareKey(rv, def) === key) { dup = true; break; }
                    }
                }
                if (dup) {
                    throw createError('ER_DUP_ENTRY', String(data[field]), field);
                }
            }

            // UNIQUE（B-Tree 优化 O(log n)）—— NULL 不参与唯一性
            if (def.unique && data[field] !== undefined && data[field] !== null) {
                // #245：唯一性判定必须与等值比较同一口径。
                // 等值比较走大小写折叠（ciEq / utf8mb4_general_ci），
                // 而这里此前用原始值的严格相等 —— 于是 'a' 与 'A' 能共存，
                // 而 `WHERE e='a'` 又同时命中两行，唯一约束形同虚设。
                // 现在统一用折叠键比较：MySQL 的 UNIQUE 索引按列排序规则比较，
                // utf8mb4_general_ci 下 'a' 与 'A' 是同一个键值。
                const key = uniqueCompareKey(data[field], def);
                if (uniqueTracker && uniqueTracker[field]) {
                    if (uniqueTracker[field].has(key)) {
                        throw createError('ER_DUP_ENTRY', String(data[field]), field);
                    }
                    uniqueTracker[field].add(key);
                } else if (this._btrees[field]) {
                    // B-Tree 存原值：先用原值走快路径，候选行按折叠键比对（#326）
                    let dup = false;
                    const found = this._btrees[field].search(data[field]);
                    for (const idx of found) {
                        if (idx !== excludeIndex && this._rows[idx] && !this._rows[idx]._deleted && this._rows[idx][field] !== undefined
                            && uniqueCompareKey(this._rows[idx][field], def) === key) { dup = true; break; }
                    }
                    // #326：ci 列存值可能是大小写变体（'Ada' / 'ada'），折叠键与原值相同，
                    // B-Tree 按原值查不到，必须再按折叠键做一次列扫描兜底。
                    if (!dup && uniqueCompareKey('A', def) !== 'A') {
                        for (let i = 0; i < this._rows.length; i++) {
                            if (i === excludeIndex) continue;
                            const row = this._rows[i];
                            if (row && !row._deleted && row[field] !== undefined && row[field] !== null
                                && uniqueCompareKey(row[field], def) === key) { dup = true; break; }
                        }
                    }
                    if (dup) throw createError('ER_DUP_ENTRY', String(data[field]), field);
                } else {
                    for (let i = 0; i < this._rows.length; i++) {
                        if (i === excludeIndex) continue;
                        const row = this._rows[i];
                        if (!row || row._deleted) continue;
                        const rv = row[field];
                        if (rv === undefined || rv === null) continue;
                        if (uniqueCompareKey(rv, def) === key) {
                            throw createError('ER_DUP_ENTRY', String(data[field]), field);
                        }
                    }
                }
            }

            // 长度限制（DECIMAL(p,s) 按位数/整数位口径在 _coerceField 校验，不按字符长度判超长）
            const _isDecimal = def.type === 'decimal' || def.numericType === 'numeric';
            if (def.length && !_isDecimal && typeof data[field] === 'string' && [...data[field]].length > def.length) {
                throw createError('ER_DATA_TOO_LONG', field);
            }
            if (_isDecimal && data[field] !== undefined && data[field] !== null && !decimalWithinRange(data[field], def)) {
                throw createError('ER_OUT_OF_RANGE', field);
            }

            // 数值范围
            if ((def.type === 'integer' || def.type === 'int' || def.type === 'bigint')
                && data[field] !== undefined && data[field] !== null) {
                const raw = data[field];
                const v = typeof raw === 'bigint' ? raw : Number(raw);
                const min = typeof raw === 'bigint' && Number.isInteger(def.min) ? BigInt(def.min) : def.min;
                const max = typeof raw === 'bigint' && Number.isInteger(def.max) ? BigInt(def.max) : def.max;
                if (def.min !== undefined && v < min) throw createError('ER_OUT_OF_RANGE', field);
                if (def.max !== undefined && v > max) throw createError('ER_OUT_OF_RANGE', field);
                // audit21 S1-05：UNSIGNED 列下界为 0。
                if (def.unsigned) {
                    const neg = typeof v === 'bigint' ? v < 0n : Number.isFinite(Number(v)) && Number(v) < 0;
                    if (neg) throw createError('ER_OUT_OF_RANGE', field);
                }
            }
        }

        // 复合唯一索引校验（NULL 不参与唯一性）
        this._checkCompositeUnique(data, excludeIndex);
        // FOREIGN KEY 校验
        // skipForeignKeys：父表主键 CASCADE 传播时，子表的新值尚未在父表生效，
        // 此时跳过本表 FK 复查（否则合法的 CASCADE 会被自己拦住）。
        if (!opts.skipForeignKeys) this._validateForeignKeys(data);
    }

    /**
     * 查找与给定唯一键冲突的行（排除 excludeRow 自身）。
     *
     * #245：唯一性判定与等值比较必须同一口径 —— 默认 utf8mb4_general_ci
     * 大小写不敏感，所以 'a' 与 'A' 是同一个唯一键。Database.updateById
     * 此前用严格 === 判定，与 WHERE 的折叠比较互相拆台。
     *
     * @param {string} field 唯一列名
     * @param {*} value 新值
     * @param {object} [excludeRow] 排除的行（更新自身时跳过）
     * @returns {object|null} 冲突行，无冲突返回 null
     */
    _uniqueConflictRow(field, value, excludeRow) {
        if (value === undefined || value === null) return null;
        const def = this._schema ? this._schema[field] : null;
        const key = uniqueCompareKey(value, def);
        for (let i = 0; i < this._rows.length; i++) {
            const row = this._rows[i];
            if (!row || row === excludeRow || row._deleted) continue;
            const rv = row[field];
            if (rv === undefined || rv === null) continue;
            if (uniqueCompareKey(rv, def) === key) return row;
        }
        return null;
    }

    /** 仅校验外键引用是否存在（供插入/更新路径复用） */
    _validateForeignKeys(data) {
        for (const fk of this._foreignKeys) {
            if (data[fk.field] !== undefined && data[fk.field] !== null) {
                const refTable = this._resolveTable(fk.table);
                // #246：父表解析不到时必须报错 —— 静默跳过等于「当作没有外键」，
                // 坏引用会被写进表且删除父行时不再级联。
                if (!refTable) throw createError('ER_NO_REFERENCED_ROW');
                const exists = refTable.findOne({ [fk.refField]: data[fk.field] });
                if (!exists) {
                    throw createError('ER_NO_REFERENCED_ROW');
                }
            }
        }
    }

    _resolveTable(tableRef) {
        if (typeof tableRef === 'string') {
            return this._db._tables[tableRef] || this._db._attached[tableRef]?._tables[tableRef];
        }
        return tableRef;
    }

    /**
     * 前置 RESTRICT/NO ACTION 校验：扫描所有引用本表的子表外键，
     * 若有 RESTRICT/NO ACTION 子行仍引用待删父行，直接抛 1451（S1-04）。
     * 必须在任何 CASCADE/SET NULL 改写之前完成，否则失败语句会留下部分改动。
     */
    _checkRestrictReferences(row) {
        if (!this._db || this._db._tables == null) return;
        for (const [, table] of Object.entries(this._db._tables)) {
            for (const fk of table._foreignKeys) {
                const refTable = table._resolveTable(fk.table);
                if (!refTable || refTable._name !== this._name) continue;
                const refVal = row[fk.refField];
                if (refVal === undefined || refVal === null) continue;
                const action = String(fk.onDelete || 'restrict').toLowerCase();
                if (action === 'cascade' || action === 'set null') continue;
                const refs = table._applyFilterOptimized(table._getVisibleRows(), { [fk.field]: refVal });
                if (refs.length > 0) throw createError('ER_ROW_IS_REFERENCED');
            }
        }
    }

    /**
     * 级联外键操作：当删除当前表的行时，查找所有引用此表的子表
     * 并执行 CASCADE / SET NULL。RESTRICT/NO ACTION 已由 _checkRestrictReferences
     * 在改写前统一拦截，这里不再抛错（S1-04：校验先于任何引用动作）。
     */
    _cascadeForeignKeys(row, opts = {}) {
        // S10-12：独立构造（无 db）的表没有引擎级外键可级联，直接跳过。
        if (!this._db || this._db._tables == null) return;
        for (const [, table] of Object.entries(this._db._tables)) {
            // audit14 D-02：不能按表名相等排除本表 —— 自引用外键（parent REFERENCES org(id)）
            // 的子表就是本表，排除后 RESTRICT 不拦截、CASCADE 不下传、SET NULL 不置空，子行悬空。
            for (const fk of table._foreignKeys) {
                const refTable = table._resolveTable(fk.table);
                if (!refTable || refTable._name !== this._name) continue;

                // 被引用列值为 NULL 时不构成引用（SQL 语义），不参与约束
                const refVal = row[fk.refField];
                if (refVal === undefined || refVal === null) continue;

                // 检查子表行是否引用当前行（软删除模式下行已不可见则不阻断）
                const refs = table._applyFilterOptimized(table._getVisibleRows(), { [fk.field]: refVal });
                if (refs.length === 0) continue;

                if (fk.onDelete === 'cascade') {
                    table.remove({ [fk.field]: row[fk.refField] });
                } else if (fk.onDelete === 'set null') {
                    table.update({ [fk.field]: row[fk.refField] }, { [fk.field]: null });
                }
                // RESTRICT / NO ACTION：前置校验已拦截，此处不再重复抛错。
            }
        }
    }

    /**
     * P1-3：父表主键被更新时，传播到引用它的子表。
     * CASCADE → 同步新值；SET NULL → 置空；RESTRICT → 拒绝更新。
     */
    _propagatePKUpdate(oldVal, newVal) {
        // S10-12：独立构造（无 db）的表没有引擎级外键可传播，直接跳过。
        if (!this._db || this._db._tables == null) return;
        for (const [, table] of Object.entries(this._db._tables)) {
            // audit14 D-02：同表不跳过，自引用外键的父键更新同样需要传播/拦截。
            for (const fk of table._foreignKeys) {
                const refTable = table._resolveTable(fk.table);
                if (!refTable || refTable._name !== this._name) continue;
                const refs = table._applyFilterOptimized(table._getVisibleRows(), { [fk.field]: oldVal });
                if (refs.length === 0) continue;
                const action = (fk.onUpdate || 'restrict').toLowerCase();
                if (action === 'cascade') {
                    // 父行此时还没写入新值，跳过子表 FK 复查
                    table.update({ [fk.field]: oldVal }, { [fk.field]: newVal }, { skipForeignKeys: true });
                } else if (action === 'set null') {
                    table.update({ [fk.field]: oldVal }, { [fk.field]: null }, { skipForeignKeys: true });
                } else {
                    throw createError('ER_ROW_IS_REFERENCED');
                }
            }
        }
    }

    /**
     * A23-S12-08：更新负载按 schema 白名单裁剪，未声明字段不并入行。
     * 与 WASM/NATIVE 核心（丢弃未声明列）口径一致，避免读回行形状跨引擎分叉。
     * Mongo 托管的 schemaless 集合不裁剪，保留动态文档字段。
     */
    _pruneUpdatesToSchema(updates) {
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return updates;
        if (this._mongoManaged) return updates;
        const schemaKeys = Object.keys(this._schema || {});
        // 空 schema 表为 schemaless（与 _pruneRowToSchema 口径一致），不裁剪动态字段。
        if (schemaKeys.length === 0) return updates;
        const allowed = new Set([...schemaKeys, '_id', '_softDelete', '_deleted', '_deletedAt']);
        const out = {};
        for (const k of Object.keys(updates)) {
            if (allowed.has(k)) out[k] = updates[k];
        }
        return out;
    }

    _validateDataTypes(data, partial = false, plan = null) {
        // 批量路径传入 plan：复用预计算的列清单，且允许就地归一（调用方已持有独立副本），
        // 避免每行复制对象 + 每行 Object.entries/toLowerCase。
        const result = plan && plan.inPlace ? data : { ...data };
        const dateFields = plan ? plan.dateEntries : Object.entries(this._dateFields);
        for (let i = 0; i < dateFields.length; i++) {
            const field = dateFields[i][0], type = dateFields[i][1];
            if (partial && data[field] === undefined) continue;
            if (data[field] !== undefined && data[field] !== null) {
                const fsp = this._schema[field] && this._schema[field].fsp;
                result[field] = validateDateType(data[field], type, field, { fsp });
            }
        }
        const schemaEntries = plan ? plan.schemaEntries : null;
        const total = schemaEntries ? schemaEntries.length : 0;
        if (schemaEntries) {
            for (let i = 0; i < total; i++) {
                const field = schemaEntries[i][0], t = schemaEntries[i][1], def = schemaEntries[i][2];
                if (partial && data[field] === undefined) continue;
                this._coerceField(result, field, t, def, data);
            }
            return result;
        }
        for (const [field, def] of Object.entries(this._schema)) {
            if (field === '_softDelete') continue;
            if (partial && data[field] === undefined) continue;
            this._coerceField(result, field, String(def.type || '').toLowerCase(), def, data);
        }
        return result;
    }

    /** 单列类型归一（insert/update 共用），结果写入 result[field]。 */
    _coerceField(result, field, t, def, data) {
        {
            const v = data[field];
            if (v === undefined || v === null) return;
            // A20-S6-06：Mongo 托管集合是 schemaless 文档模型，同字段可跨文档存
            // 标量/数组/对象；不按首篇文档推断的 SQL 标量列类型强归一或抛 1292。
            // 数组/对象/嵌套文档原样落库；标量与列类型不符时在各标量分支兜底原样保留。
            if (this._mongoManaged) {
                const isStructured = Array.isArray(v) || (v && typeof v === 'object'
                    && !(v instanceof Date) && !(v instanceof ObjectId) && !Buffer.isBuffer(v));
                if (isStructured) { result[field] = v; return; }
            }
            if (t === 'integer' || t === 'int' || t === 'bigint') {
                // MySQL 口径：TRUE/FALSE ≡ 1/0，TINYINT(1) 是 BOOLEAN 别名；
                // 布尔写整型列归一为 1/0，与预处理二进制路径（TINY 解码为 number）一致。
                // bigint 列沿用既有严格口径：布尔不隐式归一，抛 1292（#38）。
                if (typeof v === 'boolean') {
                    if (t === 'bigint') throw integerError(t, v);
                    result[field] = v ? 1 : 0;
                }
                else if (typeof v === 'bigint') {
                    // 显式 BigInt：>2^53 也能精确保存（Issue #38）。
                    result[field] = normalizeInteger(v, t);
                } else if (typeof v === 'number') {
                    // #270：向整数列写带小数部分的值，MySQL 按四舍五入取整
                    // （1.9 → 2、1.4 → 1；负数 -1.5 → -2，半远离零），
                    // 不报错。此前直接抛 1292，导致任何来自 JSON/CSV/ORM 的
                    // 小数写整型列都会失败。
                    let iv = v;
                    if (!Number.isInteger(iv)) {
                        iv = iv < 0 ? -Math.round(-iv) : Math.round(iv);
                    }
                    // 超过 2^53-1 的 number 在调用方就已经丢失精度，不能再假装
                    // 存进去了：明确报错，要求传 BigInt 或十进制字符串。
                    if (!Number.isSafeInteger(iv)) throw integerError(t, v);
                    result[field] = iv;
                } else if (typeof v === 'string' && DECIMAL_INT_RE.test(v.trim())) {
                    result[field] = normalizeInteger(v.trim(), t);
                } else if (this._mongoManaged) {
                    result[field] = v; // A20-S6-06：schemaless 标量类型不符原样保留
                } else {
                    throw integerError(t, v);
                }
            } else if (t === 'float' || t === 'double' || t === 'number' || t === 'real' || t === 'decimal') {
                if (typeof v === 'boolean') throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
                if (def.numericType === 'numeric' && v && v.__decimalRaw) result[field] = v.__decimalRaw;
                else if (typeof v === 'number') {
                    // audit9 A9-H#5：NaN / ±Infinity 经 JSON 快照往返会静默变 null，
                    // 写入侧即按非有限数值拒绝（与整数列 Number.isSafeInteger 同口径）。
                    if (!Number.isFinite(v)) throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
                    result[field] = v;
                }
                else if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) && Number.isFinite(Number(v))) {
                    result[field] = (def.numericType === 'numeric') ? v : Number(v);
                }
                else if (v && v.__decimalRaw) result[field] = Number(v.__decimalRaw);
                else if (this._mongoManaged) result[field] = v; // A20-S6-06：schemaless 原样保留
                else throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
                // DECIMAL(p,s) 按总位数/整数位校验口径判断越界（1264），不能再按字符长度误判超长。
                if (def.numericType === 'numeric' && !decimalWithinRange(v, def)) {
                    throw createError('ER_OUT_OF_RANGE', field);
                }
                // #266：DECIMAL(p,s) 的列必须按标度 s 舍入。
                // 此前 def.precision 全库没有消费者，列级 DECIMAL(10,2) 形同虚设 ——
                // 1.005 原样存成 1.005，SUM() 还会累积 IEEE754 误差。
                // 用定点十进制字符串做舍入，避免 Math.round(v * 100) 的二进制误差。
                const scale = def.decimalScale !== undefined ? def.decimalScale
                    : (def.scale !== undefined ? def.scale : null);
                if (scale !== null && scale >= 0 && typeof result[field] === 'number') {
                    result[field] = roundDecimalToScale(result[field], scale);
                }
            } else if (t === 'boolean' || t === 'bool') {
                if (typeof v === 'boolean') result[field] = v;
                else if (v === 0 || v === 1) result[field] = !!v;
                else if (typeof v === 'string' && ['true', 'false', '1', '0'].includes(v.toLowerCase())) {
                    result[field] = v.toLowerCase() === 'true' || v === '1';
                } else if (this._mongoManaged) {
                    result[field] = v; // A20-S6-06：schemaless 原样保留
                } else {
                    throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
                }
            } else if (t === 'string' || t === 'text' || t === 'varchar' || t === 'char') {
                // A21-S5-11：bytea 列写入 PG hex 字面量 `'\xdeadbeef'` 必须解码为原始字节，
                // 不能把反斜杠/hex 文本按 ASCII 落库（回读会变成 10 字节 `5c78...`）。
                if (def && def.rawType === 'bytea' && typeof v === 'string') {
                    const hm = /^\\x([0-9a-fA-F]+)$/.exec(v.trim());
                    if (hm && hm[1].length % 2 === 0) {
                        result[field] = Buffer.from(hm[1], 'hex').toString('latin1');
                        return;
                    }
                }
                if (typeof v === 'string') result[field] = v;
                else if (typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) result[field] = String(v);
                else if (Buffer.isBuffer(v)) result[field] = v.toString('utf8');
                else if (v && typeof v === 'object' && Buffer.isBuffer(v.bytes)) result[field] = v.toString();
                else if (this._mongoManaged) result[field] = v; // A20-S6-06：schemaless 原样保留
                else throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
                // ENUM 严格语义：不在成员集内的值拒绝（1265），不原样落任意字符串。
                if (Array.isArray(def.enumValues) && def.enumValues.length
                    && !def.enumValues.includes(result[field])) {
                    throw createError('ER_WARN_DATA_TRUNCATED', field);
                }
            } else if (t === 'vector') {
                // VECTOR(n)：既接受 JSON 数组字符串 '[0.1,0.2]'，也接受 JS 数组 / TypedArray；
                // 统一校验元素为有限数值、维度与列声明一致，并以紧凑 JSON 字符串落库。
                if (typeof v === 'string' || Array.isArray(v) || ArrayBuffer.isView(v)) {
                    const dim = resolveVectorDim(def);
                    result[field] = normalizeVectorString(v, { dim, label: field });
                } else if (this._mongoManaged) {
                    result[field] = v; // schemaless 文档原样保留
                } else {
                    throw createError('ER_TRUNCATED_WRONG_VALUE', 'vector', v);
                }
            } else if (t === 'object' || t === 'array' || t === 'json' || t === 'jsonb') {
                // JSON / JSONB 列：字符串形式必须是合法 JSON（{bad json 这类会被 JSON.parse 拒绝），
                // 且解析后的对象/数组必须回写列值 —— 否则 SQL 字面量文本以字符串落库，
                // 同列与局部 JSON 函数更新产出的结构化对象混存两种形状。
                if ((t === 'json' || t === 'jsonb' || def.jsonType) && typeof v === 'string') {
                    try { result[field] = JSON.parse(v); } catch (e) { throw createError('ER_TRUNCATED_WRONG_VALUE', t, v); }
                } else if (t === 'array' && typeof v !== 'string') {
                    // array 列必须存数组：普通对象/标量错配在写入侧拒绝，不能原样落库。
                    if (!Array.isArray(v) && !this._mongoManaged) throw createError('ER_TRUNCATED_WRONG_VALUE', t, v);
                }
                // audit14 B-06：结构化列入库前做可序列化校验。循环引用对象在插入当次
                // 拒绝（与 WASM/NATIVE 绑定层 safeStringify 对齐），不能把成环对象留在行内，
                // 否则导出/快照/跨协议编码时才在远离插入语句的位置崩。
                if (v !== null && typeof v === 'object' && !(v instanceof Date) &&
                    !(v instanceof ObjectId) && !Buffer.isBuffer(v)) {
                    try { bigintJson.stringify(v); } catch (e) {
                        const msg = (e && e.message) ? e.message : String(e);
                        throw new Error(`Cannot serialize column '${field}' of table '${this._name}': ${msg}`);
                    }
                }
                // object 列在 Mongo 兼容层作为松散混合容器（数组/标量可共存，见 mongo-arrays
                // 用例的既有约定），沿用宽松语义，不强制普通对象形状。
            }
        }
        return result;
    }

    // ============================================================
    // 内部: 辅助
    // ============================================================

    _applyDefaults(data) {
        const result = { ...data };
        for (const [field, defaultValue] of Object.entries(this._defaults)) {
            if (result[field] === undefined) {
                result[field] = resolveDefaultValue(defaultValue, field);
            }
        }
        return result;
    }

    _applyComputed(data) {
        for (const [field, fn] of Object.entries(this._computedFields)) {
            data[field] = fn(data);
        }
        return data;
    }

    _getVisibleRows() {
        if (this._softDelete) return this._rows.filter(r => !r._deleted);
        return this._rows;
    }

    _addToIndexes(rowIndex, data) {
        if (this._pkIndex && this._primaryKey) {
            const pkVal = data[this._primaryKey];
            if (pkVal !== undefined && pkVal !== null) this._pkIndex.set(pkVal, rowIndex);
        }
        for (const field of Object.keys(this._indexes)) {
            const value = data[field];
            if (value !== undefined) {
                const k = this._idxKey(value);
                if (!this._indexes[field].has(k)) {
                    this._indexes[field].set(k, []);
                }
                this._indexes[field].get(k).push(rowIndex);
            }
        }
        for (const [field, tree] of Object.entries(this._btrees)) {
            const value = data[field];
            if (value !== undefined && value !== null) {
                tree.insert(value, rowIndex);
            }
        }
    }

    _removeFromIndexes(rowIndex, data) {
        if (this._pkIndex && this._primaryKey) {
            this._pkIndex.delete(data[this._primaryKey]);
        }
        for (const field of Object.keys(this._indexes)) {
            const value = data[field];
            const k = this._idxKey(value);
            if (value !== undefined && this._indexes[field].has(k)) {
                const positions = this._indexes[field].get(k).filter(p => p !== rowIndex);
                if (positions.length === 0) {
                    this._indexes[field].delete(k);
                } else {
                    this._indexes[field].set(k, positions);
                }
            }
        }
        for (const [field, tree] of Object.entries(this._btrees)) {
            const value = data[field];
            if (value !== undefined && value !== null) {
                tree.remove(value, rowIndex);
            }
        }
    }

    _rebuildPKIndex() {
        if (!this._pkIndex || !this._primaryKey) return;
        this._pkIndex.clear();
        for (let i = 0; i < this._rows.length; i++) {
            const pkVal = this._rows[i][this._primaryKey];
            if (pkVal !== undefined && pkVal !== null) this._pkIndex.set(pkVal, i);
        }
    }

    _adjustBTreeAfterRemove(removedIndex) {
        this._rebuildPKIndex();
        for (const field of Object.keys(this._btrees)) {
            this._rebuildBTree(field);
        }
    }

    // ---- 行级脏标记（hybrid/disk 目录模式） ----

    /** 记录一行待刷盘。oldPk 用于主键变更时删除旧索引项。 */
    _markRowDirty(row, oldPk) {
        const db = this._db;
        if (!db || !db._dirMode) return;
        if (!this._primaryKey) { this._dirtyAll = true; return; }
        const pk = row[this._primaryKey];
        if (pk === undefined || pk === null) { this._dirtyAll = true; return; }
        if (oldPk !== undefined && oldPk !== pk) this._dirtyDeletes.add(oldPk);
        // S10-01：删后用相同主键重插，必须摘掉残留的脏删除标记；否则刷盘时
        // 新索引条目先写后被 delete 清单删掉，旧物理块成孤儿，重开撞 1062。
        this._dirtyDeletes.delete(pk);
        this._dirtyUpserts.add(row);
    }

    _markRowDeleted(pkValue) {
        const db = this._db;
        if (!db || !db._dirMode) return;
        if (!this._primaryKey || pkValue === undefined || pkValue === null) {
            this._dirtyAll = true;
            return;
        }
        this._dirtyDeletes.add(pkValue);
        for (const r of this._dirtyUpserts) {
            if (r[this._primaryKey] === pkValue) this._dirtyUpserts.delete(r);
        }
    }

    /** 整表脏（无主键表、truncate、回滚/恢复快照等），下次刷盘走全量重写。 */
    _markAllRowsDirty() {
        const db = this._db;
        if (!db || !db._dirMode) return;
        this._dirtyAll = true;
        this._dirtyUpserts.clear();
        this._dirtyDeletes.clear();
    }

    _peekDirtyRows() {
        const all = this._dirtyAll || !this._primaryKey
            || this._dirtyUpserts.size > this._rows.length; // 批量改写过多时全量更划算
        return {
            all,
            upserts: all ? [] : [...this._dirtyUpserts],
            deletes: all ? [] : [...this._dirtyDeletes]
        };
    }

    _clearDirtyRows() {
        this._dirtyAll = false;
        this._dirtyUpserts.clear();
        this._dirtyDeletes.clear();
    }

    /** 取该自增列的下一个序列值（每个自增列独立计数；同步推进旧 _autoIncrement 元数据） */
    _allocAutoInc(field) {
        const next = (this._autoIncrementCounters[field] || 0) + 1;
        this._autoIncrementCounters[field] = next;
        if (next > this._autoIncrement) this._autoIncrement = next;
        return next;
    }

    /** 观察到一个显式提供的自增值：把该列计数器推进到不小于它 */
    _observeAutoInc(field, value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return;
        if (n > (this._autoIncrementCounters[field] || 0)) {
            this._autoIncrementCounters[field] = n;
            if (n > this._autoIncrement) this._autoIncrement = n;
        }
    }

    _loadRows(rows) {
        this._rows = rows;
        if (this._autoIncrementFields && this._autoIncrementFields.length) {
            for (const row of rows) {
                for (const field of this._autoIncrementFields) {
                    this._observeAutoInc(field, row[field]);
                }
            }
        }
        this._rebuildPKIndex();
        this._rebuildAllBTrees();
        for (const field of Object.keys(this._indexes)) {
            this.createIndex(field);
        }
    }

    toJSON() {
        return this._rows;
    }
}

/**
 * 把数值按小数位 scale 四舍五入（半远离零），返回 number。
 *
 * #266：DECIMAL(p,s) 列的标度必须生效。直接用
 * `Math.round(v * 10**scale) / 10**scale` 会有二进制浮点误差
 * （1.005 * 100 = 100.49999999999999 → Math.round 得 100 → 1.00，
 * 而 MySQL 的 DECIMAL(10,2) 是 1.01）。
 *
 * 这里把数字转成十进制字符串做定点运算：移位取整 → 依据被丢弃的
 * 第一位小数决定进位（>= 5 进位）→ 还原成 number。
 */
function roundDecimalToScale(value, scale) {
    if (!Number.isFinite(value)) return value;
    const s = String(value);
    const neg = s.startsWith('-');
    const body = neg ? s.slice(1) : s;
    const dot = body.indexOf('.');
    const intPart = dot >= 0 ? body.slice(0, dot) : body;
    const fracPart = dot >= 0 ? body.slice(dot + 1) : '';
    if (!/^\d*$/.test(intPart)) return value;    // 指数形式等不处理
    const keep = fracPart.slice(0, scale).padEnd(scale, '0');
    const nextDigit = fracPart.charCodeAt(scale);
    // 决定进位：被丢弃部分的第一个数字 >= '5' → 进位（半远离零）
    let roundedInt = BigInt(intPart || '0');
    const keepNum = BigInt(keep || '0');
    if (scale > 0 && (nextDigit >= 53 /* '5' */ )) {
        roundedInt = roundedInt * 10n ** BigInt(scale) + keepNum + 1n;
    } else {
        roundedInt = roundedInt * 10n ** BigInt(scale) + keepNum;
    }
    // 还原成定点字符串
    let out;
    if (scale === 0) {
        out = roundedInt.toString();
    } else {
        const digits = roundedInt.toString().padStart(scale + 1, '0');
        const ip = digits.slice(0, digits.length - scale);
        const fp = digits.slice(digits.length - scale);
        out = ip + '.' + fp;
    }
    const n = Number(out);
    return neg && n !== 0 ? -n : n;
}

/**
 * 判断一个插入错误是否可以被 INSERT IGNORE 降级为 warning（Issue #269）。
 *
 * MySQL 的 IGNORE 覆盖：CHECK 违反、重复键、数据超长、数值越界、NOT NULL 违反。
 * 其它错误（如外键引用不存在的表）不在 IGNORE 覆盖范围内，仍应抛出。
 */
function isIgnorableInsertError(err) {
    if (!err) return false;
    // JSQL_Error 的 code 就是数字 errno（如 3819）；字符串形态来自自定义错误。
    const code = err.code;
    if (typeof code === 'string') {
        if (code === 'ER_CHECK_CONSTRAINT' || code === 'ER_DUP_ENTRY'
            || code === 'ER_DATA_TOO_LONG' || code === 'ER_OUT_OF_RANGE'
            || code === 'ER_BAD_NULL_ERROR' || code === 'ER_TRUNCATED_WRONG_VALUE') {
            return true;
        }
    }
    // MySQL 数字 errno：3819 CHECK、1062 重复键、1406 超长、1264 越界、
    // 1048 NOT NULL、1292 截断
    const errno = (typeof code === 'number' ? code : null)
        || err.errno
        || (err.details && err.details.code);
    return errno === 3819 || errno === 1062 || errno === 1406
        || errno === 1264 || errno === 1048 || errno === 1292;
}

module.exports = Table;
// 供整表装载校验复用同一套唯一键折叠口径（CI 大小写折叠 / 二进制列原样）。
Table.uniqueCompareKey = uniqueCompareKey;