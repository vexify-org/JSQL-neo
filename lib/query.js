// © Vexify 2026 All Rights Reserved.
/**
 * JSQL Query — 链式查询构建器 v2.0
 * 哈希 JOIN 优化、B-Tree 加速、字符串表名、查询优化器
 */

const { createError } = require('./errors');

/**
 * 稳定序列化（#55）：把查询参数变成可比较的缓存键。
 * 普通对象的键排序，函数/RegExp/BigInt/Date 保留可辨识信息，循环引用截断。
 */
function stableKey(value, seen) {
    seen = seen || new Set();
    if (value === null) return 'null';
    const t = typeof value;
    if (t === 'bigint') return value.toString() + 'n';
    if (t === 'number') return Object.is(value, -0) ? '-0' : String(value);
    if (t === 'string') return JSON.stringify(value);
    if (t === 'boolean') return String(value);
    if (t === 'undefined') return 'undefined';
    if (t === 'function') return 'fn:' + String(value);
    if (t === 'symbol') return 'sym:' + String(value);
    if (value instanceof RegExp) return 're:' + value.source + '/' + value.flags;
    if (value instanceof Date) return 'date:' + value.getTime();
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    let out;
    if (Array.isArray(value)) {
        out = '[' + value.map(v => stableKey(v, seen)).join(',') + ']';
    } else {
        out = '{' + Object.keys(value).sort()
            .map(k => JSON.stringify(k) + ':' + stableKey(value[k], seen)).join(',') + '}';
    }
    seen.delete(value);
    return out;
}

/**
 * audit17 U1-11：把 Query 的 Mongo 风格 conditions 渲染为可读 SQL 谓词，
 * 替换此前 toSQL() 直接 JSON.stringify(conditions) 的伪 WHERE。
 * 支持等值、`$eq/$ne/$gt/$gte/$lt/$lte/$in/$nin/$between/$like/$regex/$exists/$isNull`、
 * 以及顶层 `$and/$or/$not`。
 */
function sqlLiteralForRender(v) {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number' || typeof v === 'bigint') return String(v);
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (v instanceof Date) return `'${v.toISOString().slice(0, 19).replace('T', ' ')}'`;
    if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
    return `'${String(v).replace(/'/g, "''")}'`;
}

function renderSqlConditions(conditions, tableName) {
    if (!conditions || typeof conditions !== 'object') return '';
    if (Array.isArray(conditions)) return conditions.map(c => '(' + renderSqlConditions(c, tableName) + ')').join(' AND ');
    const parts = [];
    for (const [field, cond] of Object.entries(conditions)) {
        const f = String(field);
        const lf = f.toLowerCase();
        if (lf === '$or' || lf === '$and') {
            const arr = Array.isArray(cond) ? cond : [cond];
            const joiner = lf === '$or' ? ' OR ' : ' AND ';
            parts.push('(' + arr.map(c => renderSqlConditions(c, tableName)).join(joiner) + ')');
            continue;
        }
        if (lf === '$not') {
            parts.push('NOT (' + renderSqlConditions(cond, tableName) + ')');
            continue;
        }
        if (cond === null) { parts.push(`${f} IS NULL`); continue; }
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
            const ops = Object.keys(cond);
            const looksLikeOps = ops.length > 0 && ops.every(k => k.startsWith('$'));
            if (looksLikeOps) {
                for (const op of ops) {
                    const val = cond[op];
                    switch (op) {
                        case '$eq': parts.push(val === null ? `${f} IS NULL` : `${f} = ${sqlLiteralForRender(val)}`); break;
                        case '$ne': parts.push(val === null ? `${f} IS NOT NULL` : `${f} <> ${sqlLiteralForRender(val)}`); break;
                        case '$gt': parts.push(`${f} > ${sqlLiteralForRender(val)}`); break;
                        case '$gte': parts.push(`${f} >= ${sqlLiteralForRender(val)}`); break;
                        case '$lt': parts.push(`${f} < ${sqlLiteralForRender(val)}`); break;
                        case '$lte': parts.push(`${f} <= ${sqlLiteralForRender(val)}`); break;
                        case '$in': parts.push(`${f} IN (${(Array.isArray(val) ? val : [val]).map(sqlLiteralForRender).join(', ')})`); break;
                        case '$nin': parts.push(`${f} NOT IN (${(Array.isArray(val) ? val : [val]).map(sqlLiteralForRender).join(', ')})`); break;
                        case '$between':
                            if (!Array.isArray(val) || val.length !== 2) {
                                throw createError('ER_PARSE_ERROR', `$between requires a two-element array for ${f}`);
                            }
                            parts.push(`${f} BETWEEN ${sqlLiteralForRender(val[0])} AND ${sqlLiteralForRender(val[1])}`);
                            break;
                        case '$like': parts.push(`${f} LIKE ${sqlLiteralForRender(val)}`); break;
                        case '$regex': {
                            if (val instanceof RegExp) {
                                const expr = `${f} REGEXP '${val.source.replace(/'/g, "''")}'`;
                                let suffix = '';
                                if (val.flags.includes('i')) suffix += ' COLLATE utf8mb4_general_ci';
                                if (val.flags) suffix += ` /* flags:${val.flags} */`;
                                parts.push(expr + suffix);
                            } else {
                                parts.push(`${f} REGEXP ${sqlLiteralForRender(val)}`);
                            }
                            break;
                        }
                        case '$exists': parts.push(val ? `${f} IS NOT NULL` : `${f} IS NULL`); break;
                        case '$isNull': parts.push(val ? `${f} IS NULL` : `${f} IS NOT NULL`); break;
                        default:
                            throw createError('ER_PARSE_ERROR', `Unknown condition operator: ${op}`);
                    }
                }
                continue;
            }
        }
        if (Array.isArray(cond)) {
            parts.push(`${f} IN (${cond.map(sqlLiteralForRender).join(', ')})`);
        } else {
            parts.push(`${f} = ${sqlLiteralForRender(cond)}`);
        }
    }
    return parts.join(' AND ');
}

class Query {
    constructor(table, conditions = {}) {
        // S10-15：与 where() 同一口径：null/undefined 归一为空条件；数组/标量结构化拒绝。
        const cond = conditions || {};
        if (Array.isArray(cond) || typeof cond !== 'object') {
            throw createError('ER_PARSE_ERROR', 'where conditions must be an object');
        }
        this._table = table;
        // A23-S16-15：内部持有调用方条件对象的副本，链式 where() 并入时不得改写外部对象。
        this._conditions = Object.assign({}, cond);
        this._orderBy = [];
        this._limitCount = null;
        this._offsetCount = 0;
        this._selectFields = null;
        this._groupBy = null;
        this._having = null;
        this._distinct = false;
        this._distinctField = null;
        this._joins = [];
        this._union = null;
        this._explain = false;
        this._window = null;
        this._cache = null;        // { ttl, result, timestamp }
        this._caseExpr = null;     // [{ when, then }, ...] + else
        this._optimizerHints = {}; // { useHashJoin: true }
        this._forUpdate = false;
    }

    // ============================================================
    // 条件
    // ============================================================

    where(conditions) {
        // S10-15：null/undefined 归一为空条件；数组/标量等非对象条件结构化拒绝，
        // 避免 Object.assign 抛裸 TypeError，或把数组下标/标量键静默当成过滤键误匹配。
        const conds = conditions || {};
        if (Array.isArray(conds) || typeof conds !== 'object') {
            throw createError('ER_PARSE_ERROR', 'where conditions must be an object');
        }
        for (const [key, cond] of Object.entries(conds)) {
            const prev = this._conditions[key];
            // 同一字段上的多个操作符条件合并为 AND 合取（如 {age:{$gt:5}} 后接
            // {age:{$lt:10}}），避免后一次 Object.assign 静默丢掉前一次约束。
            const prevOp = prev !== null && typeof prev === 'object' && !Array.isArray(prev)
                && !(prev instanceof Date) && !(prev instanceof RegExp)
                && Object.keys(prev).some(k => k[0] === '$');
            const condOp = cond !== null && typeof cond === 'object' && !Array.isArray(cond)
                && !(cond instanceof Date) && !(cond instanceof RegExp)
                && Object.keys(cond).some(k => k[0] === '$');
            if (prevOp && condOp) {
                this._conditions[key] = { ...prev, ...cond };
            } else {
                this._conditions[key] = cond;
            }
        }
        return this;
    }

    // ============================================================
    // 排序
    // ============================================================

    orderBy(field, dir = 'asc') {
        const d = String(dir).toLowerCase();
        if (d !== 'asc' && d !== 'desc') {
            throw createError('ER_PARSE_ERROR',
                `Invalid ORDER BY direction '${dir}' (expected asc/desc)`);
        }
        this._orderBy.push({ field, dir: d });
        return this;
    }

    orderByDesc(field) {
        return this.orderBy(field, 'desc');
    }

    // ============================================================
    // 分页
    // ============================================================

    limit(n) {
        if (typeof n === 'number' && !Number.isNaN(n) && n < 0) {
            throw createError('ER_PARSE_ERROR', `LIMIT must be non-negative, got ${n}`);
        }
        this._limitCount = n;
        return this;
    }

    offset(n) {
        if (typeof n === 'number' && !Number.isNaN(n) && n < 0) {
            throw createError('ER_PARSE_ERROR', `OFFSET must be non-negative, got ${n}`);
        }
        this._offsetCount = n;
        return this;
    }

    paginate(page = 1, perPage = 20) {
        // perPage 必须是正整数：0 / 负数 / NaN / 非数字会产生 Infinity / 负数 / NaN 的
        // totalPages，并让负 slice 反常截断行数，入口先归一为业务错误。
        if (!Number.isInteger(perPage) || perPage <= 0) {
            throw createError('ER_PARSE_ERROR', `Invalid perPage: ${String(perPage)}`);
        }
        if (!Number.isInteger(page) || page <= 0) {
            throw createError('ER_PARSE_ERROR', `Invalid page: ${String(page)}`);
        }
        this._limitCount = perPage;
        this._offsetCount = (page - 1) * perPage;
        const total = this._countRaw();
        const rows = this.get();
        return { rows, total, page, perPage, totalPages: Math.max(0, Math.ceil(total / perPage)) };
    }

    // ============================================================
    // 字段选择
    // ============================================================

    select(fields) {
        this._selectFields = Array.isArray(fields) ? fields : [fields];
        return this;
    }

    distinct(field) {
        this._distinct = true;
        this._distinctField = field;
        return this;
    }

    // ============================================================
    // CASE WHEN
    // ============================================================

    /**
     * CASE WHEN 表达式
     * @example
     * db.users.where({}).case([
     *   { when: { age: { $lt: 18 } }, then: 'minor' },
     *   { when: { age: { $lt: 60 } }, then: 'adult' }
     * ], 'senior').as('ageGroup').get()
     */
    case(whenClauses, elseExpr) {
        // 入口校验：whenClauses 必须是数组，且每个子句的 when 为普通对象条件；
        // 否则 _matchRow 对 undefined 取 Object.entries 会抛裸 TypeError。
        if (!Array.isArray(whenClauses)) {
            throw createError('ER_PARSE_ERROR', 'CASE WHEN requires an array of clauses');
        }
        whenClauses.forEach((clause, idx) => {
            if (!clause || typeof clause !== 'object' || typeof clause.when !== 'object' ||
                clause.when === null || Array.isArray(clause.when)) {
                throw createError('ER_PARSE_ERROR', `Invalid WHEN clause at position ${idx}`);
            }
        });
        this._caseExpr = { clauses: whenClauses, else: elseExpr };
        return this;
    }

    /**
     * 给 CASE WHEN 结果命名
     */
    as(fieldName) {
        this._caseAs = fieldName;
        return this;
    }

    // ============================================================
    // 分组 & 聚合后过滤
    // ============================================================

    groupBy(field) {
        this._groupBy = field;
        return this;
    }

    having(conditions) {
        this._having = conditions;
        return this;
    }

    // ============================================================
    // 窗口函数
    // ============================================================

    /**
     * 窗口函数
     * @param {string} fn - 'rowNumber' | 'rank' | 'denseRank'
     * @param {string} field - 排序字段
     * @param {string} partitionBy - 分区字段
     * @param {string} dir - 'asc' | 'desc'
     */
    window(fn, field, partitionBy, dir = 'asc') {
        const allowed = ['rowNumber', 'rank', 'denseRank'];
        if (!allowed.includes(fn)) {
            throw createError('ER_NOT_SUPPORTED', `window function '${fn}'`);
        }
        const d = String(dir).toLowerCase();
        if (d !== 'asc' && d !== 'desc') {
            throw createError('ER_PARSE_ERROR',
                `Invalid window ORDER BY direction '${dir}' (expected asc/desc)`);
        }
        this._window = { fn, field, partitionBy, dir: d };
        return this;
    }

    // ============================================================
    // 查询优化器提示
    // ============================================================

    /**
     * 强制使用哈希 JOIN
     */
    useHashJoin() {
        this._optimizerHints.useHashJoin = true;
        return this;
    }

    /**
     * 强制使用嵌套循环 JOIN
     */
    useNestedLoop() {
        this._optimizerHints.useHashJoin = false;
        return this;
    }

    // ============================================================
    // JOIN（支持字符串表名 + 哈希 JOIN 优化）
    // ============================================================

    /**
     * INNER JOIN
     * @param {string|Table} otherTable - 表名或 Table 对象
     * @param {string} localField - 本地字段
     * @param {string} foreignField - 外键字段
     * @param {string} as - 别名前缀
     */
    join(otherTable, localField, foreignField, as) {
        this._joins.push({ type: 'inner', table: otherTable, localField, foreignField, as });
        return this;
    }

    leftJoin(otherTable, localField, foreignField, as) {
        this._joins.push({ type: 'left', table: otherTable, localField, foreignField, as });
        return this;
    }

    rightJoin(otherTable, localField, foreignField, as) {
        this._joins.push({ type: 'right', table: otherTable, localField, foreignField, as });
        return this;
    }

    // ============================================================
    // UNION
    // ============================================================

    union(query) {
        this._union = query;
        return this;
    }

    // ============================================================
    // EXPLAIN
    // ============================================================

    explain() {
        this._explain = true;
        return this;
    }

    // ============================================================
    // 缓存
    // ============================================================

    /**
     * 缓存键（#55）：必须覆盖所有影响结果的参数。
     * 旧实现只按 TTL 判断，同一 Query 实例换 where/orderBy/limit/offset 后
     * 仍命中旧缓存，返回过期结果。
     */
    _cacheKey(depth = 0) {
        if (depth > 5) return '[deep]';
        const joins = this._joins.map(j => ({
            type: j.type,
            table: j.table && (j.table._name || j.table.name) || j.table,
            localField: j.localField,
            foreignField: j.foreignField,
            as: j.as,
        }));
        return stableKey({
            table: this._table && this._table._name,
            conditions: this._conditions,
            orderBy: this._orderBy,
            limit: this._limitCount,
            offset: this._offsetCount,
            select: this._selectFields,
            groupBy: this._groupBy,
            having: this._having,
            distinct: this._distinct,
            distinctField: this._distinctField,
            joins,
            union: this._union ? this._union._cacheKey(depth + 1) : null,
            caseExpr: this._caseExpr,
            caseAs: this._caseAs,
            window: this._window,
            forUpdate: this._forUpdate,
        });
    }

    /**
     * 缓存查询结果
     * @param {number} ttlMs - 缓存有效期（毫秒），默认 60000
     */
    cache(ttlMs = 60000) {
        this._cache = { ttl: ttlMs, result: null, timestamp: 0, key: null };
        return this;
    }

    // ============================================================
    // 执行
    // ============================================================

    get() {
        const startTime = Date.now();
        if (this._explain) return this._getExplain();

        // 缓存键要包含 where/orderBy/limit/offset 等全部参数（#55）
        const cacheKey = this._cache ? this._cacheKey() : null;
        // 缓存命中: 返回每行的浅拷贝，与未命中路径一致，避免调用方修改污染缓存
        if (this._cache && this._cache.result && this._cache.key === cacheKey &&
            (Date.now() - this._cache.timestamp < this._cache.ttl)) {
            // #37：命中返回副本，而不是内部数组引用——调用方对返回值做变更
            // （push/splice/改字段）会污染缓存；未命中路径返回的是新数组，行为应一致。
            return this._cache.result.map(row => (row && typeof row === 'object' ? { ...row } : row));
        }

        // P1-4: 软删除模式下 QueryBuilder 也不得泄露已删除行
        let rows = this._table._applyFilterOptimized(this._table._getVisibleRows(), this._conditions);

        // JOIN
        for (const join of this._joins) {
            rows = this._applyJoinOptimized(rows, join);
        }

        // UNION（去重，标准 SQL 语义）
        if (this._union) {
            const unionRows = this._union.get();
            const seen = new Set(rows.map(r => JSON.stringify(r)));
            for (const r of unionRows) {
                const key = JSON.stringify(r);
                if (!seen.has(key)) {
                    seen.add(key);
                    rows.push(r);
                }
            }
        }

        // GROUP BY
        if (this._groupBy) {
            rows = this._applyGroupBy(rows);
        }

        // HAVING
        if (this._having) {
            rows = this._table._applyFilter(rows, this._having);
        }

        // 窗口函数
        if (this._window) {
            rows = this._applyWindow(rows);
        }

        // DISTINCT
        if (this._distinct) {
            const fields = this._distinctField
                ? [this._distinctField]
                : (this._selectFields && this._selectFields.length ? this._selectFields : null);
            const seen = new Set();
            rows = rows.filter(r => {
                if (this._distinctField && r[this._distinctField] === undefined) return false;
                let key;
                if (this._distinctField) {
                    // DISTINCT 按值与类型区分：去重键同时携带类型，避免 number 1 / string '1' /
                    // boolean true / string 'true' 被 String() 塌缩成同一组（对齐 SQL 语义）。
                    const val = r[this._distinctField];
                    if (val === null) key = 'null:null';
                    else if (typeof val === 'object') key = 'object:' + JSON.stringify(val);
                    else key = typeof val + ':' + String(val);
                } else {
                    key = fields ? JSON.stringify(fields.map(f => r[f])) : JSON.stringify(r);
                }
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        }

        // 排序
        if (this._orderBy.length > 0) {
            rows = this._applyOrderBy(rows);
        }

        // 分页
        if (this._offsetCount > 0) {
            rows = rows.slice(this._offsetCount);
        }
        if (this._limitCount !== null) {
            rows = rows.slice(0, this._limitCount);
        }

        // CASE WHEN
        if (this._caseExpr) {
            rows = rows.map(r => {
                const row = { ...r };
                let val = this._caseExpr.else;
                for (const clause of this._caseExpr.clauses) {
                    if (this._table._matchRow(row, clause.when)) {
                        val = clause.then;
                        break;
                    }
                }
                const asField = this._caseAs || '_case';
                row[asField] = val;
                return row;
            });
        }

        if (this._selectFields) {
            rows = rows.map(r => {
                const obj = {};
                for (const f of this._selectFields) {
                    obj[f] = r[f];
                }
                return obj;
            });
        } else if (this._caseExpr) {
            // CASE already cloned
        } else {
            const copy = new Array(rows.length);
            for (let i = 0; i < rows.length; i++) copy[i] = { ...rows[i] };
            rows = copy;
        }

        // 缓存存储：#37 存副本，未命中路径返回的 rows 直接给调用方随意变更，
        // 不能把同一个数组塞进缓存（否则调用方 push/改字段会污染后续命中）。
        if (this._cache) {
            this._cache.result = rows.map(row => (row && typeof row === 'object' ? { ...row } : row));
            this._cache.timestamp = Date.now();
            this._cache.key = cacheKey;
        }

        this._table._db._logSlowQuery(`get ${this._table._name}`, Date.now() - startTime, rows.length);
        return rows;
    }

    first() {
        // audit17 U1-11：临时限制为 1 行取首行后恢复原 limit，不能把查询实例永久改写为 LIMIT 1。
        const prev = this._limitCount;
        this._limitCount = 1;
        let rows;
        try {
            rows = this.get();
        } finally {
            this._limitCount = prev;
        }
        return rows.length > 0 ? rows[0] : null;
    }

    exists() {
        const prev = this._limitCount;
        this._limitCount = 1;
        let rows;
        try {
            rows = this.get();
        } finally {
            this._limitCount = prev;
        }
        return rows.length > 0;
    }

    count() {
        // GROUP BY 语义下 count() 返回分组数量，而非过滤后的原始行数。
        if (this._groupBy) {
            const groups = new Set();
            for (const row of this._getFilteredRows()) {
                groups.add(String(row[this._groupBy] ?? '__null__'));
            }
            return groups.size;
        }
        return this._countRaw();
    }

    // #436：SQL 聚合忽略 NULL；空集的 SUM/AVG/MIN/MAX 返回 NULL
    _nonNullRows(field) {
        return this._getFilteredRows().filter(r => r[field] !== null && r[field] !== undefined);
    }

    sum(field) {
        const rows = this._nonNullRows(field);
        if (rows.length === 0) return null;
        return rows.reduce((acc, r) => acc + (Number(r[field]) || 0), 0);
    }

    avg(field) {
        const rows = this._nonNullRows(field);
        if (rows.length === 0) return null;
        return rows.reduce((acc, r) => acc + (Number(r[field]) || 0), 0) / rows.length;
    }

    min(field) {
        const rows = this._nonNullRows(field);
        if (rows.length === 0) return null;
        return rows.reduce((min, r) => {
            const v = Number(r[field]);
            return (min === null || v < min) ? v : min;
        }, null);
    }

    max(field) {
        const rows = this._nonNullRows(field);
        if (rows.length === 0) return null;
        return rows.reduce((max, r) => {
            const v = Number(r[field]);
            return (max === null || v > max) ? v : max;
        }, null);
    }

    groupStats(field) {
        if (!this._groupBy) throw createError('ER_PARSE_ERROR', 'groupStats() requires groupBy()');
        const rows = this._table._applyFilterOptimized(this._table._rows, this._conditions);
        const groups = {};

        for (const row of rows) {
            const key = String(row[this._groupBy] ?? '__null__');
            if (!groups[key]) {
                groups[key] = { _group: row[this._groupBy], _count: 0, _sum: 0, _min: null, _max: null, _rows: [] };
            }
            const g = groups[key];
            g._count++;
            const v = Number(row[field]) || 0;
            g._sum += v;
            g._min = g._min === null ? v : Math.min(g._min, v);
            g._max = g._max === null ? v : Math.max(g._max, v);
            g._rows.push(row);
        }

        const result = Object.values(groups);
        result.forEach(g => {
            g._avg = g._count > 0 ? g._sum / g._count : 0;
            delete g._rows;
        });
        return result;
    }

    update(updates) {
        return this._table.update(this._conditions, updates);
    }

    remove() {
        return this._table.remove(this._conditions);
    }

    /**
     * 无效缓存
     */
    invalidateCache() {
        if (this._cache) {
            this._cache.result = null;
            this._cache.timestamp = 0;
            this._cache.key = null;
        }
        return this;
    }

    // ============================================================
    // toSQL
    // ============================================================

    /**
     * 导出为类 SQL 字符串（调试用）
     */
    toSQL() {
        const parts = ['SELECT'];
        if (this._distinct) parts.push('DISTINCT');
        const projection = this._selectFields ? this._selectFields.slice() : [];
        if (!this._selectFields) {
            // 无显式投影时，CASE 表达式别名与窗口列也要进入 SELECT 列表，
            // 避免调试 SQL 一律退化为 SELECT *，与 builder 状态不一致。
            if (this._caseExpr) {
                const alias = this._caseAs || '_case';
                projection.push(`CASE WHEN ... END AS ${alias}`);
            }
            if (this._window) {
                projection.push(this._windowColName());
            }
        }
        parts.push(projection.length > 0 ? projection.join(', ') : '*');
        parts.push('FROM', this._table._name);

        if (Object.keys(this._conditions).length > 0) {
            parts.push('WHERE', renderSqlConditions(this._conditions, this._table._name));
        }

        for (const join of this._joins) {
            const tableName = typeof join.table === 'string' ? join.table : join.table._name;
            parts.push(join.type.toUpperCase() + ' JOIN', tableName,
                'ON', `${this._table._name}.${join.localField} = ${tableName}.${join.foreignField}`);
        }

        if (this._groupBy) {
            parts.push('GROUP BY', this._groupBy);
            if (this._having) parts.push('HAVING', JSON.stringify(this._having));
        }

        if (this._orderBy.length > 0) {
            parts.push('ORDER BY', this._orderBy.map(o => `${o.field} ${o.dir}`).join(', '));
        }

        if (this._limitCount !== null) {
            parts.push('LIMIT', String(this._limitCount));
        }

        if (this._offsetCount > 0) {
            parts.push('OFFSET', String(this._offsetCount));
        }

        // UNION 分支：渲染第二支查询，不得丢弃集合运算。
        if (this._union) {
            parts.push('UNION', this._union.toSQL());
        }

        return parts.join(' ');
    }

    // ============================================================
    // 内部
    // ============================================================

    _getFilteredRows() {
        return this._table._applyFilterOptimized(this._table._rows, this._conditions);
    }

    _countRaw() {
        return this._table._applyFilterOptimized(this._table._rows, this._conditions).length;
    }

    // ============================================================
    // 内部: JOIN 优化
    // ============================================================

    /**
     * 解析 JOIN 表引用（支持字符串表名和 Table 对象）
     */
    _resolveJoinTable(tableRef) {
        if (typeof tableRef === 'string') {
            const resolved = this._table._db._tables[tableRef];
            if (!resolved) {
                throw createError('ER_NO_SUCH_TABLE', tableRef);
            }
            return resolved;
        }
        return tableRef;
    }

    /**
     * 优化的 JOIN 执行
     * 自动选择哈希 JOIN 或嵌套循环
     */
    _applyJoinOptimized(localRows, join) {
        const foreignTable = this._resolveJoinTable(join.table);

        // 如果强制或自动选择哈希 JOIN
        const useHash = this._optimizerHints.useHashJoin !== false
            && (this._optimizerHints.useHashJoin === true
                || localRows.length > 100
                || foreignTable._rows.length > 100);

        if (useHash) {
            return this._applyHashJoin(localRows, foreignTable, join);
        }
        return this._applyNestedLoopJoin(localRows, foreignTable, join);
    }

    /**
     * 哈希 JOIN — O(n + m) 时间复杂度
     * 构建外键表的哈希映射，然后一次遍历本地行完成 JOIN
     */
    _applyHashJoin(localRows, foreignTable, join) {
        // 构建哈希表：foreignField -> [foreignRows]
        const hashMap = new Map();
        for (const fr of foreignTable._rows) {
            const key = fr[join.foreignField];
            if (key === undefined || key === null) continue;
            if (!hashMap.has(key)) {
                hashMap.set(key, []);
            }
            hashMap.get(key).push(fr);
        }

        const result = [];

        if (join.type === 'left') {
            for (const lr of localRows) {
                const matches = hashMap.get(lr[join.localField]) || [];
                if (matches.length === 0) {
                    result.push(this._mergeLeftNullRow(lr, foreignTable, join));
                } else {
                    for (const fr of matches) {
                        result.push(this._mergeJoinRow(lr, fr, join, foreignTable));
                    }
                }
            }
        } else if (join.type === 'right') {
            const localMap = new Map();
            for (const lr of localRows) {
                const key = lr[join.localField];
                if (key === undefined || key === null) continue;
                if (!localMap.has(key)) localMap.set(key, []);
                localMap.get(key).push(lr);
            }
            for (const fr of foreignTable._rows) {
                const matches = localMap.get(fr[join.foreignField]);
                if (!matches || matches.length === 0) {
                    result.push(this._rightNullRow(localRows, fr, join, foreignTable));
                } else {
                    for (const lr of matches) {
                        result.push(this._mergeJoinRow(lr, fr, join, foreignTable));
                    }
                }
            }
        } else {
            // INNER JOIN
            for (const lr of localRows) {
                const matches = hashMap.get(lr[join.localField]);
                if (matches) {
                    for (const fr of matches) {
                        result.push(this._mergeJoinRow(lr, fr, join, foreignTable));
                    }
                }
            }
        }

        return result;
    }

    /**
     * 嵌套循环 JOIN — O(n * m) 时间复杂度
     * 用于小数据量场景
     */
    _applyNestedLoopJoin(localRows, foreignTable, join) {
        const result = [];
        const foreignRows = foreignTable._rows;

        if (join.type === 'left') {
            for (const lr of localRows) {
                const matches = foreignRows.filter(fr => fr[join.foreignField] === lr[join.localField]);
                if (matches.length === 0) {
                    result.push(this._mergeLeftNullRow(lr, foreignTable, join));
                } else {
                    for (const fr of matches) {
                        result.push(this._mergeJoinRow(lr, fr, join, foreignTable));
                    }
                }
            }
        } else if (join.type === 'right') {
            for (const fr of foreignRows) {
                const matches = localRows.filter(lr => lr[join.localField] === fr[join.foreignField]);
                if (matches.length === 0) {
                    result.push(this._rightNullRow(localRows, fr, join, foreignTable));
                } else {
                    for (const lr of matches) {
                        result.push(this._mergeJoinRow(lr, fr, join, foreignTable));
                    }
                }
            }
        } else {
            // INNER JOIN
            for (const lr of localRows) {
                for (const fr of foreignRows) {
                    if (fr[join.foreignField] === lr[join.localField]) {
                        result.push(this._mergeJoinRow(lr, fr, join, foreignTable));
                    }
                }
            }
        }
        return result;
    }

    _foreignPrefix(join, foreignTable) {
        if (join.as) return join.as + '_';
        const tn = foreignTable && (foreignTable._name || foreignTable.name);
        return tn ? tn + '_' : '';
    }

    _mergeJoinRow(lr, fr, join, foreignTable) {
        const merged = { ...lr };
        const prefix = this._foreignPrefix(join, foreignTable);
        for (const [key, value] of Object.entries(fr)) {
            // 本地列优先：同名列冲突时外键列加表名/别名前缀，不覆盖本地列。
            if (Object.prototype.hasOwnProperty.call(merged, key)) {
                merged[prefix + key] = value;
            } else {
                merged[key] = value;
            }
        }
        return merged;
    }

    /**
     * LEFT JOIN 未匹配行：本地行原样保留，外键侧字段填 null；本地已有的同名列
     * 不被外键 null 覆盖，冲突的外键 null 列同样走前缀键。
     */
    _mergeLeftNullRow(lr, foreignTable, join) {
        const nulls = this._nullRow(foreignTable);
        const merged = { ...lr };
        const prefix = this._foreignPrefix(join, foreignTable);
        for (const [key, value] of Object.entries(nulls)) {
            if (Object.prototype.hasOwnProperty.call(merged, key)) {
                merged[prefix + key] = value;
            } else {
                merged[key] = value;
            }
        }
        return merged;
    }

    _nullRow(tableRef) {
        // tableRef 可能是 join 对象（用于 right join 的本地表）或 Table 对象
        const schema = tableRef._schema || tableRef.table?._schema || {};
        const nulls = {};
        for (const field of Object.keys(schema)) {
            if (field !== '_softDelete') nulls[field] = null;
        }
        return nulls;
    }

    /**
     * RIGHT JOIN 未匹配右表行：保留右表数据，本地表字段填 null。
     * 返回 { localNulls, merged }，其中 merged = { ...nulls, ...fr }
     */
    _rightNullRow(localRows, foreignRow, join, foreignTable) {
        const localSchema = this._table._schema || {};
        const localNulls = {};
        for (const field of Object.keys(localSchema)) {
            if (field !== '_softDelete') localNulls[field] = null;
        }
        const prefix = this._foreignPrefix(join, foreignTable);
        const foreignPrefixed = {};
        for (const [key, value] of Object.entries(foreignRow)) {
            foreignPrefixed[prefix + key] = value;
        }
        return { ...localNulls, ...foreignPrefixed };
    }

    // ============================================================
    // 内部: 排序
    // ============================================================

    _applyOrderBy(rows) {
        return [...rows].sort((a, b) => {
            for (const { field, dir } of this._orderBy) {
                const va = a[field];
                const vb = b[field];
                // MySQL 语义：NULL 在 ASC 时排在最前，DESC 时排在最后
                const aNull = va === null || va === undefined;
                const bNull = vb === null || vb === undefined;
                if (aNull && bNull) continue;
                if (aNull) return dir === 'asc' ? -1 : 1;
                if (bNull) return dir === 'asc' ? 1 : -1;
                if (va < vb) return dir === 'asc' ? -1 : 1;
                if (va > vb) return dir === 'asc' ? 1 : -1;
            }
            return 0;
        });
    }

    // ============================================================
    // 内部: 窗口函数
    // ============================================================

    _applyWindow(rows) {
        // 窗口列只挂在本次查询的结果行上：先浅拷贝，避免把 _row_number/_rank/
        // _dense_rank 回写到 Table 内部存储行引用（污染持久化行）。
        rows = rows.map(r => (r && typeof r === 'object' && !Array.isArray(r) ? { ...r } : r));
        const { fn, field, partitionBy, dir } = this._window;

        if (partitionBy) {
            const groups = {};
            for (const row of rows) {
                const key = String(row[partitionBy] ?? '__null__');
                if (!groups[key]) groups[key] = [];
                groups[key].push(row);
            }

            const result = [];
            for (const group of Object.values(groups)) {
                this._applyWindowToGroup(group, fn, field, dir);
                for (const __e of group) result.push(__e);
            }
            return result;
        }

        this._applyWindowToGroup(rows, fn, field, dir);
        return rows;
    }

    _windowColName() {
        const fn = this._window && this._window.fn;
        return fn === 'rowNumber' ? '_row_number' : fn === 'rank' ? '_rank' : '_dense_rank';
    }

    _applyWindowToGroup(rows, fn, field, dir) {
        if (field) {
            rows.sort((a, b) => {
                const va = a[field];
                const vb = b[field];
                if (va < vb) return dir === 'asc' ? -1 : 1;
                if (va > vb) return dir === 'asc' ? 1 : -1;
                return 0;
            });
        }

        const colName = this._windowColName();
        let rank = 1;
        let denseRank = 1;
        let prevVal = null;

        for (let i = 0; i < rows.length; i++) {
            const curVal = field ? rows[i][field] : null;

            if (fn === 'rowNumber') {
                rows[i][colName] = i + 1;
            } else if (fn === 'rank') {
                if (i > 0 && curVal !== prevVal) {
                    rank = i + 1;
                }
                rows[i][colName] = rank;
            } else if (fn === 'denseRank') {
                if (i > 0 && curVal !== prevVal) {
                    denseRank++;
                }
                rows[i][colName] = denseRank;
            }

            prevVal = curVal;
        }
    }

    // ============================================================
    // 内部: GROUP BY
    // ============================================================

    _applyGroupBy(rows) {
        const groups = {};
        for (const row of rows) {
            const key = String(row[this._groupBy] ?? '__null__');
            if (!groups[key]) {
                groups[key] = { _group: row[this._groupBy], _rows: [], _count: 0 };
            }
            groups[key]._rows.push(row);
            groups[key]._count++;
        }

        const result = [];
        for (const g of Object.values(groups)) {
            const base = { ...g._rows[0] };
            base._group = g._group;
            base._count = g._count;
            result.push(base);
        }
        return result;
    }

    // ============================================================
    // 内部: EXPLAIN（增强版）
    // ============================================================

    _getExplain() {
        const totalRows = this._table._rows.length;
        const filtered = this._table._applyFilterOptimized(this._table._rows, this._conditions);
        const plan = {
            table: this._table._name,
            totalRows,
            conditions: this._conditions,
            filteredRows: filtered.length,
            selectivity: totalRows > 0 ? (filtered.length / totalRows * 100).toFixed(1) + '%' : '0%',
            hasBTree: false,
            hasHashIndex: false,
            indexUsed: null,
            btreeIndexes: Object.keys(this._table._btrees),
            hashIndexes: Object.keys(this._table._indexes),
            joins: [],
            groupBy: this._groupBy,
            having: this._having,
            window: this._window ? this._window.fn : null,
            orderBy: this._orderBy.map(o => `${o.field} ${o.dir}`),
            limit: this._limitCount,
            offset: this._offsetCount,
            estimatedCost: filtered.length * (1 + this._joins.length),
            optimizerHints: this._optimizerHints
        };

        // 检查 B-Tree 使用
        for (const [field] of Object.entries(this._conditions)) {
            if (this._table._btrees[field]) {
                plan.hasBTree = true;
                plan.indexUsed = field;
                plan.estimatedCost = Math.floor(plan.estimatedCost * 0.05);
                break;
            }
            if (this._table._indexes[field]) {
                plan.hasHashIndex = true;
                plan.indexUsed = field;
                plan.estimatedCost = Math.floor(plan.estimatedCost * 0.1);
                break;
            }
        }

        // JOIN 分析
        for (const join of this._joins) {
            const foreignTable = this._resolveJoinTable(join.table);
            const joinInfo = {
                type: join.type,
                table: foreignTable._name,
                localField: join.localField,
                foreignField: join.foreignField,
                foreignRows: foreignTable._rows.length,
                strategy: (this._optimizerHints.useHashJoin !== false
                    && (filtered.length > 100 || foreignTable._rows.length > 100))
                    ? 'hash' : 'nested_loop'
            };
            // 检查外键表是否有索引
            if (foreignTable._btrees[join.foreignField]) {
                joinInfo.hasBTree = true;
            }
            plan.joins.push(joinInfo);
        }

        return plan;
    }
}

module.exports = Query;