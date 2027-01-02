'use strict';
/**
 * XQL — eXtend Query Language
 * 让 SQL 具有 NoSQL 的迅速。
 *
 * 用法：
 *   const { xql } = require('jsql-neo/lib/xql');
 *
 *   xql.load('users', rows);
 *   xql('FROM users |> WHERE age > 18 |> SELECT name, age |> ORDER BY name |> LIMIT 10');
 *   xql('SELECT name FROM users WHERE age > 18 ORDER BY name LIMIT 10');
 *   xql('FROM users |> WHERE age > 18', { users: rows });   // 也可以临时传集合
 *
 * 索引（让查询不用看全部行）：
 *   xql.index('users', 'id');             // 等值 → hash 索引
 *   xql.index('users', 'score', 'range'); // 范围 → 有序索引
 */

const { parse } = require('./src/parser');
const { compileQuery } = require('./src/compiler');
const { HashIndex, RangeIndex } = require('./src/index-store');
const { fromJSQL } = require('./src/jsql');

/** 编译缓存：同一条查询只编译一次。索引会改变生成码，所以键里要带上标记 */
const _cache = new Map();
const CACHE_MAX = 500;

/** #406：索引 Map 的身份标识。编译后的函数闭包绑定了传入的索引 Map，
 *  缓存键若只含查询串，同名集合重载 / 两个集合复用同一文本时会命中旧闭包，
 *  按旧索引的行下标取候选 → 新集合命中行被整行漏掉。键必须纳入索引身份。 */
const _ixIdentity = new WeakMap();
let _ixSeq = 0;
function indexesTag(indexes) {
  if (!indexes) return 0;
  let tag = _ixIdentity.get(indexes);
  if (tag === undefined) { tag = ++_ixSeq; _ixIdentity.set(indexes, tag); }
  return tag;
}

function compile(query, opts = {}) {
  const withIx = !!(opts.indexes && opts.indexes.size);
  const copy = !!opts.copy;
  // 索引身份与 copy 都会改变生成码，键里必须带上标记
  const key = (withIx ? `${query}\0ix${indexesTag(opts.indexes)}` : query) + (copy ? '\0cp' : '');
  let fn = _cache.get(key);
  if (fn) return fn;
  fn = compileQuery(parse(query), { indexes: withIx ? opts.indexes : null, copy });
  if (_cache.size >= CACHE_MAX) _cache.clear();   // 简单防呆，避免无界增长
  _cache.set(key, fn);
  return fn;
}

/** 文档集合 —— NoSQL 手感 */
class Collection {
  constructor(name, rows = []) {
    this.name = name;
    this.rows = Array.isArray(rows) ? rows : [];
    this._indexes = new Map();
    this._compiled = new Map();
  }

  /**
   * 建索引。
   * @param {string} field 字段名
   * @param {'hash'|'range'} [type] 不给就按首行该字段的类型猜：数字用 range，其余用 hash
   */
  index(field, type) {
    const t = type || (typeof (this.rows[0] && this.rows[0][field]) === 'number' ? 'range' : 'hash');
    const ix = t === 'range' ? new RangeIndex(field) : new HashIndex(field);
    ix.build(this.rows);
    this._indexes.set(field, ix);
    this._compiled.clear();          // 生成码绑定过旧索引，必须重编
    return this;
  }

  indexFields() { return [...this._indexes.keys()]; }
  dropIndexes() { this._indexes.clear(); this._compiled.clear(); return this; }

  /** 数据变动后重建索引 */
  reindex() {
    for (const ix of this._indexes.values()) ix.build(this.rows);
    this._compiled.clear();
    return this;
  }

  /**
   * 直接吃 XQL 语句，集合自身作为数据源。
   * @param {string} sql
   * @param {{copy?: boolean}} [opts] copy=true 时无投影的结果逐行浅拷贝
   */
  query(sql, opts = {}) {
    this._autoReindex();
    const copy = !!opts.copy;
    const key = (this._indexes.size > 0 ? sql + '\0ix' : sql) + (copy ? '\0cp' : '');
    let fn = this._compiled.get(key);
    if (!fn) {
      fn = compileQuery(parse(sql), { indexes: this._indexes.size > 0 ? this._indexes : null, copy });
      if (fn.__source !== this.name) {
        throw new Error(`XQL: 查询的数据源是 '${fn.__source}'，但这是集合 '${this.name}'`);
      }
      this._compiled.set(key, fn);
    }
    return fn(this.rows, this._indexes);
  }
  /** rows 长度与建索引时不一致 → 索引陈旧，重建。
   * 索引是快照：绕过 insert() 直接改 rows 会让索引变陈旧，
   * 而陈旧索引给出的是**候选**，新行不在候选里就会被整个漏掉。
   * （原地改已有行的字段值不改变长度，那种情况仍需手动 reindex()）
   */
  _autoReindex() {
    if (this._indexes.size === 0) return;
    for (const ix of this._indexes.values()) {
      if (ix._builtLen !== this.rows.length) { this.reindex(); return; }
    }
  }

  insert(...docs) {
    for (const d of docs) {
      if (d === null || typeof d !== 'object' || Array.isArray(d)) {
        throw new TypeError('XQL: document must be a plain object');
      }
    }
    this.rows.push(...docs);
    if (this._indexes.size) this.reindex();
    return this;
  }
  clear() { this.rows.length = 0; this.dropIndexes(); return this; }
  get size() { return this.rows.length; }
}

/** 全局注册表 */
const _collections = new Map();

function load(name, rows) {
  const c = new Collection(name, rows);
  _collections.set(name, c);
  return c;
}

function collection(name) {
  const c = _collections.get(name);
  if (!c) throw new Error(`XQL: 集合 '${name}' 未加载（先 xql.load('${name}', rows)）`);
  return c;
}

/** 给集合建索引：xql.index('users', 'id') 或 xql.index(collection, 'id') */
function index(nameOrColl, field, type) {
  const c = (nameOrColl instanceof Collection) ? nameOrColl : collection(nameOrColl);
  c.index(field, type);
  return c;
}

/**
 * 主入口。
 * @param {string} query
 * @param {object|Array|Collection} [scope] 数据源；也可以只传 `{ copy: true }` 这类选项
 * @param {{copy?: boolean}} [opts]
 */
function xql(query, scope, opts) {
  if (typeof query !== 'string') throw new Error('XQL: 第一个参数必须是查询字符串');

  const probe = compile(query);          // 先拿数据源名
  const src = probe.__source;

  let options = opts || {};
  // 第二参数里的 copy 也算选项；若它同时不是数据源（没有 src 这个键），
  // 就整体当作选项对象，回退到全局集合。
  if (scope !== null && typeof scope === 'object' && !Array.isArray(scope) && !(scope instanceof Collection)
    && typeof scope.copy === 'boolean') {
    options = { copy: scope.copy, ...(opts || {}) };
    if (scope[src] === undefined) scope = undefined;
  }

  let rows = null, indexes = null;
  if (scope !== undefined && scope !== null) {
    if (Array.isArray(scope)) rows = scope;
    else if (scope instanceof Collection) { rows = scope.rows; indexes = scope._indexes; }
    else rows = scope[src];
  } else {
    const c = _collections.get(src);
    if (c) { rows = c.rows; indexes = c._indexes; }
  }

  if (!Array.isArray(rows)) {
    throw new Error(scope !== undefined && scope !== null
      ? `XQL: scope 里没有集合 '${src}'`
      : `XQL: 集合 '${src}' 未加载 —— 先 xql.load('${src}', rows)，或把集合作为第二参数传入`);
  }

  const fn = (indexes && indexes.size > 0) || options.copy
    ? compile(query, { indexes, copy: !!options.copy })
    : probe;
  return fn(rows, indexes || undefined);
}

xql.compile = compile;
xql.parse = parse;
xql.load = load;
xql.collection = collection;
xql.index = index;
xql.Collection = Collection;
xql.clearCache = () => { const n = _cache.size; _cache.clear(); return n; };
xql.cacheSize = () => _cache.size;
xql.version = '0.3.1';
xql.fromJSQL = fromJSQL;

module.exports = { xql, Collection, compile, parse, load, collection, index, fromJSQL };