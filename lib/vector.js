// © Vexify 2026 All Rights Reserved.
'use strict';
/**
 * Built-in vector support (v6.12.0): VECTOR(n) column type + distance metrics.
 *
 * Vector values cross the SQL / JS boundaries as either:
 *   - a JSON array string: '[0.1,0.2,0.3]' (what SQL literals and stored rows carry), or
 *   - a JS array / TypedArray of finite numbers (JS API convenience).
 * Canonical stored form is the JSON string (see normalizeVectorString).
 */

function vectorError(message, code) {
  const err = new Error(message);
  err.code = code || 'ER_VECTOR_INVALID';
  return err;
}

/**
 * Parse any accepted vector representation into a plain array of finite numbers.
 * @param {*} value
 * @param {{dim?: number, label?: string}} [opts]
 * @returns {number[]}
 */
function parseVector(value, opts = {}) {
  const label = opts.label ? ` for '${opts.label}'` : '';
  let arr = value;
  if (typeof arr === 'string') {
    const s = arr.trim();
    if (!s.startsWith('[') || !s.endsWith(']')) {
      throw vectorError(`Invalid vector${label}: expected a JSON array of numbers (e.g. '[0.1,0.2,0.3]'), got '${s.slice(0, 40)}'`);
    }
    try {
      arr = JSON.parse(s);
    } catch (e) {
      throw vectorError(`Invalid vector${label}: malformed JSON array`);
    }
  } else if (arr instanceof Float32Array || arr instanceof Float64Array) {
    arr = Array.from(arr);
  }
  if (!Array.isArray(arr)) {
    throw vectorError(`Invalid vector${label}: expected an array of numbers, got ${arr === null ? 'null' : typeof arr}`);
  }
  if (arr.length === 0) {
    throw vectorError(`Invalid vector${label}: must have at least 1 dimension`);
  }
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const raw = arr[i];
    let n;
    if (typeof raw === 'number') n = raw;
    else if (typeof raw === 'bigint') n = Number(raw);
    else {
      throw vectorError(`Invalid vector${label}: element #${i} is not a number`);
    }
    if (!Number.isFinite(n)) {
      throw vectorError(`Invalid vector${label}: element #${i} is not a finite number`);
    }
    out[i] = n;
  }
  if (opts.dim !== undefined && opts.dim !== null) {
    const declared = Number(opts.dim);
    if (!Number.isInteger(declared) || declared < 1) {
      throw vectorError(
        `Invalid vector dimension${label}: expected a positive integer, got ${opts.dim}`,
        'ER_VECTOR_DIMENSION'
      );
    }
    if (out.length !== declared) {
      throw vectorError(
        `Vector dimension mismatch${label}: expected ${declared}, got ${out.length}`,
        'ER_VECTOR_DIMENSION'
      );
    }
  }
  return out;
}

/** Canonical stored representation: compact JSON array string, e.g. '[0.1,0.2]'. */
function normalizeVectorString(value, opts = {}) {
  return JSON.stringify(parseVector(value, opts));
}

function _pair(a, b) {
  const va = parseVector(a);
  const vb = parseVector(b);
  if (va.length !== vb.length) {
    throw vectorError(
      `Vector dimension mismatch: ${va.length} vs ${vb.length}`,
      'ER_VECTOR_DIMENSION'
    );
  }
  return [va, vb];
}

/** Squared Euclidean distance (internal helper, no sqrt). */
function l2DistanceSquared(a, b) {
  const [va, vb] = _pair(a, b);
  let sum = 0;
  for (let i = 0; i < va.length; i++) {
    const d = va[i] - vb[i];
    sum += d * d;
  }
  return sum;
}

/** Euclidean (L2) distance. */
function l2Distance(a, b) {
  return Math.sqrt(l2DistanceSquared(a, b));
}

/** Inner (dot) product. */
function innerProduct(a, b) {
  const [va, vb] = _pair(a, b);
  let dot = 0;
  for (let i = 0; i < va.length; i++) dot += va[i] * vb[i];
  return dot;
}

/** Euclidean norm of a vector. */
function vectorNorm(a) {
  const v = parseVector(a);
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  return Math.sqrt(sum);
}

/** Cosine similarity in [-1, 1]; 0 when either vector has zero norm. */
function cosineSimilarity(a, b) {
  const [va, vb] = _pair(a, b);
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < va.length; i++) {
    dot += va[i] * vb[i];
    na += va[i] * va[i];
    nb += vb[i] * vb[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Cosine distance = 1 - cosine similarity (0 = identical direction, lower is closer). */
function cosineDistance(a, b) {
  return 1 - cosineSimilarity(a, b);
}

/** Number of dimensions. */
function vectorDims(a) {
  return parseVector(a).length;
}

const METRICS = {
  cosine: cosineDistance,
  cos: cosineDistance,
  l2: l2Distance,
  euclidean: l2Distance,
  // pgvector's <#> convention: negative inner product, lower is closer.
  inner: (a, b) => -innerProduct(a, b),
  dot: (a, b) => -innerProduct(a, b),
  ip: (a, b) => -innerProduct(a, b),
};

/**
 * Resolve a metric name to a distance function (always "lower = closer").
 * @param {string} [name] default 'cosine'
 */
function resolveMetric(name) {
  // 仅「省略参数」(undefined) 回退默认 cosine；显式 null/其它类型不做静默归一。
  const key = name === undefined ? 'cosine' : String(name).trim().toLowerCase();
  const fn = METRICS[key];
  if (!fn) {
    throw vectorError(`Unknown vector metric '${name}': expected one of ${Object.keys(METRICS).join(', ')}`, 'ER_VECTOR_METRIC');
  }
  return fn;
}

/** VECTOR_DISTANCE(a, b[, metric]) — lower is closer; metric defaults to cosine. */
function vectorDistance(a, b, metric) {
  return resolveMetric(metric)(a, b);
}

/**
 * Rank rows by vector distance to `query`.
 * @param {Array<object>} rows
 * @param {string} column
 * @param {*} query
 * @param {{k?: number, metric?: string, dim?: number}} [opts]
 * @returns {Array<{row: object, distance: number}>}
 */
function rankVectorRows(rows, column, query, opts = {}) {
  const q = parseVector(query);
  const metricFn = resolveMetric(opts.metric);
  let k = opts.k === undefined || opts.k === null ? 10 : opts.k;
  if (typeof k !== 'number' || !Number.isInteger(k) || k <= 0) {
    throw vectorError(`vectorSearch: k must be a positive integer, got '${opts.k}'`, 'ER_VECTOR_K');
  }
  // 声明级维度校验：查询向量长度必须与列声明的 vectorDim 一致（与表内是否有命中行无关）。
  const declaredDim = opts.dim;
  if (declaredDim !== undefined && declaredDim !== null && q.length !== declaredDim) {
    throw vectorError(
      `Vector dimension mismatch for column '${column}': declared ${declaredDim}, query ${q.length}`,
      'ER_VECTOR_DIMENSION'
    );
  }
  const hits = [];
  for (const row of rows) {
    if (!row || row[column] === undefined || row[column] === null) continue;
    let v;
    try {
      v = parseVector(row[column]);
    } catch (e) {
      continue; // skip malformed stored value rather than failing the whole search
    }
    if (v.length !== q.length) {
      throw vectorError(
        `Vector dimension mismatch for column '${column}': stored ${v.length}, query ${q.length}`,
        'ER_VECTOR_DIMENSION'
      );
    }
    hits.push({ row, distance: metricFn(v, q) });
  }
  hits.sort((x, y) => x.distance - y.distance);
  return hits.slice(0, k);
}

module.exports = {
  parseVector,
  normalizeVectorString,
  l2Distance,
  l2DistanceSquared,
  innerProduct,
  vectorNorm,
  cosineSimilarity,
  cosineDistance,
  vectorDims,
  vectorDistance,
  resolveMetric,
  rankVectorRows,
};
