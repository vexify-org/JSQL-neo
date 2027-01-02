const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

function binPath() {
    const dir = path.join(__dirname, '..', 'bin');
    const base = process.platform === 'win32' ? 'jsql-server.exe' : 'jsql-server';
    const preferred = path.join(dir, base);
    // 旧版本目录可能仍保留 jsql-neo-server 入口，做一次兜底兼容。
    if (fs.existsSync(preferred)) return preferred;
    const legacy = process.platform === 'win32' ? 'jsql-neo-server.exe' : 'jsql-neo-server';
    return path.join(dir, legacy);
}

function sqlLit(v) {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
    if (typeof v === 'bigint') return v.toString();
    return "'" + String(v).replace(/'/g, "''") + "'";
}

function sqlIdent(n) {
    return '`' + String(n).replace(/`/g, '``') + '`';
}

// A23-S9-14：非 2xx 错误体读取上限（4KB），避免上游大错误页/堆栈整体进内存并塞进 Error。
const ERROR_BODY_LIMIT = 4096;

/* LOCAL-ONLY: 这个客户端默认只连 127.0.0.1:3000 的本机 server
 * （下面的 http.get / http.request 都是同机回环，不是外部网络）。
 * 例外：调用方显式传 opts.host 指向别的机器时才会出网 —— 那是用户
 * 主动配置的远程模式，由调用方负责。
 *
 * A20-S9-14：客户端对接包内 WebUI 的 `/api/query` SQL 契约（`{db, sql}`），
 * 不再使用包内未提供后端的老式 `/db/<table>/...` REST 路由；配置
 * `authToken` 时自动携带 `Authorization: Bearer <token>` 头。
 */
class JSQL {
    constructor(opts = {}) {
        // A23-S9-13：host 非空校验；未配置才回环默认值，空串/纯空白不得透传。
        const host = opts.host === undefined || opts.host === null ? '' : String(opts.host).trim();
        if (opts.host !== undefined && host === '') {
            throw new Error('invalid host: expected a non-empty host name or IP address');
        }
        this.host = host || '127.0.0.1';
        // A23-S9-13：端口必须是 0–65535 的整数；0 保留为临时端口语义，非数字/越界在构造期报错。
        if (opts.port === undefined) {
            this.port = 3000;
        } else {
            const port = Number(opts.port);
            if (!Number.isInteger(port) || port < 0 || port > 65535) {
                throw new Error(`invalid port: ${opts.port} (expected an integer between 0 and 65535)`);
            }
            this.port = port;
        }
        this.dataDir = opts.dataDir || null;
        // WebUI 按数据目录内的库名区分数据库；调用方必须显式指定目标库。
        this.db = opts.db || opts.database || null;
        this.authToken = opts.authToken || opts.token || null;
        this._process = null;
        // #301：数据请求超时（默认 30s，可通过 timeoutMs 配置）。
        // 服务端挂起 / 网络半开时，请求必须失败而不是永久 pending。
        this.timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
            ? Math.trunc(opts.timeoutMs)
            : 30000;
    }

    async start() {
        if (this._process) return;
        const bp = binPath();
        if (!fs.existsSync(bp)) {
            throw new Error(`jsql-server binary not found at ${bp}. The HTTP client needs an external jsql-server; use NativeJSQL for the embedded engine.`);
        }
        const args = [];
        if (this.dataDir) {
            args.push('--data-dir', this.dataDir);
        }
        this._process = spawn(bp, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                JSQL_HOST: this.host,
                JSQL_PORT: String(this.port),
                ...(this.dataDir ? { JSQL_DATA_DIR: this.dataDir } : {}),
            }
        });
        this._process.stdout.on('data', d => process.stdout.write(d));
        this._process.stderr.on('data', d => process.stderr.write(d));
        this._process.on('exit', (code) => { this._process = null; });
        await this._waitForServer();
    }

    async stop() {
        if (!this._process) return;
        this._process.kill();
        // P3-6: 不再硬等 500ms，给进程一点时间退出即可
        await new Promise(r => setTimeout(r, 100));
        this._process = null;
    }

    _waitForServer(retries = 20) {
        return new Promise((resolve, reject) => {
            const tryConnect = (n) => {
                if (n <= 0) return reject(new Error('server did not start'));
                const req = http.get(`http://${this.host}:${this.port}/health`, (res) => {
                    if (res.statusCode === 200) resolve();
                    else setTimeout(() => tryConnect(n - 1), 200);
                });
                req.on('error', () => setTimeout(() => tryConnect(n - 1), 200));
                req.setTimeout(500, () => { req.destroy(); setTimeout(() => tryConnect(n - 1), 200); });
            };
            tryConnect(retries);
        });
    }

    _headers(body) {
        const h = {};
        if (body) h['Content-Type'] = 'application/json';
        if (this.authToken) h['Authorization'] = 'Bearer ' + this.authToken;
        return h;
    }

    async _request(method, path, body) {
        return new Promise((resolve, reject) => {
            const opts = {
                hostname: this.host,
                port: this.port,
                path,
                method,
                headers: this._headers(body),
            };
            let settled = false;
            const finish = (err, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) reject(err);
                else resolve(value);
            };
            const req = http.request(opts, (res) => {
                // A23-S9-07：响应流本身的 error（中途重置/中止/半开）必须 reject，
                // 否则 Promise 永久 pending；req.on('error') 不覆盖响应流错误。
                res.on('error', e => finish(e));
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    let errData = '';
                    let truncated = false;
                    res.on('data', c => {
                        if (!truncated) {
                            const remain = ERROR_BODY_LIMIT - errData.length;
                            if (c.length > remain) {
                                errData += c.slice(0, remain).toString('utf8');
                                truncated = true;
                            } else {
                                errData += c.toString('utf8');
                            }
                        }
                    });
                    res.on('end', () => {
                        const summary = errData + (truncated ? ' …(truncated)' : '');
                        finish(new Error(`HTTP ${res.statusCode}: ${summary}`));
                    });
                    return;
                }
                let data = '';
                res.on('data', c => { data += c; });
                res.on('end', () => {
                    // A23-S9-08：空 2xx 响应按空结果解析；非 JSON 体的错误信息带状态码与 Content-Type。
                    if (!data) return finish(null, {});
                    const ct = res.headers['content-type'] || 'unknown';
                    let parsed;
                    try { parsed = JSON.parse(data); }
                    catch (e) {
                        finish(new Error(`HTTP ${res.statusCode}: response body is not valid JSON (Content-Type: ${ct}, ${data.length} bytes)`));
                        return;
                    }
                    finish(null, parsed);
                });
            });
            req.on('error', e => finish(e));
            // #301：主请求必须设超时。
            // 此前只有健康检查有 500ms 超时，数据请求路径完全没有 ——
            // 服务端接受连接后不响应（挂死 / 网络半开）时，Promise 永久
            // pending，调用方 await 后再无后续，表现为「接口偶发卡死不返回」。
            const timeoutMs = this.timeoutMs;
            const timer = setTimeout(() => {
                // A23-S9-07：socket 销毁后定时器仍兜底 reject，不依赖 req 的 error 事件。
                finish(new Error(`请求超时（${timeoutMs}ms）：${method} ${path}`));
                req.destroy();
            }, timeoutMs);
            if (timer.unref) timer.unref();
            if (body) req.write(JSON.stringify(body));
            req.end();
        });
    }

    async _query(sql) {
        const out = await this._request('POST', '/api/query', { db: this.db, sql });
        if (out && out.ok === false) throw new Error(out.error || 'query failed');
        return out;
    }

    _rowsToObjects(envelope) {
        const cols = (envelope && envelope.columns) || [];
        const rows = (envelope && envelope.rows) || [];
        return rows.map(r => {
            const o = {};
            cols.forEach((c, i) => { o[c] = r[i]; });
            return o;
        });
    }

    _where(filter) {
        const keys = Object.keys(filter || {});
        if (!keys.length) return '';
        const cond = keys.map(k => {
            const v = filter[k];
            // A23-S9-06：裸数组过滤值按多值匹配生成 IN (...)，不再拼成 `col = '1,2,3'`。
            if (Array.isArray(v)) {
                if (!v.length) throw new Error(`filter value for column \`${k}\` is an empty array`);
                return `${sqlIdent(k)} IN (${v.map(sqlLit).join(', ')})`;
            }
            // A23-S9-09：null/undefined 生成 IS NULL（= NULL 在三值逻辑中恒不成立）。
            if (v === null || v === undefined) return `${sqlIdent(k)} IS NULL`;
            if (v && typeof v === 'object') {
                const op = Object.keys(v)[0];
                // A23-S9-10：Date/RegExp/Buffer 等非包裹对象不是操作符条件，给出含列名/类型的明确报错。
                if (!op || op.charAt(0) !== '$') {
                    const typeName = v instanceof Date ? 'Date'
                        : v instanceof RegExp ? 'RegExp'
                        : Buffer.isBuffer(v) ? 'Buffer'
                        : 'object';
                    throw new Error(`unsupported filter value for column \`${k}\` (${typeName}): expected a scalar or a { $op: value } condition`);
                }
                const val = v[op];
                switch (op) {
                    case '$gt': return `${sqlIdent(k)} > ${sqlLit(val)}`;
                    case '$gte': return `${sqlIdent(k)} >= ${sqlLit(val)}`;
                    case '$lt': return `${sqlIdent(k)} < ${sqlLit(val)}`;
                    case '$lte': return `${sqlIdent(k)} <= ${sqlLit(val)}`;
                    case '$ne': return val === null || val === undefined
                        ? `${sqlIdent(k)} IS NOT NULL`
                        : `${sqlIdent(k)} <> ${sqlLit(val)}`;
                    case '$in': return `${sqlIdent(k)} IN (${(Array.isArray(val) ? val : []).map(sqlLit).join(', ')})`;
                    default: throw new Error(`unsupported filter operator ${op} on column \`${k}\``);
                }
            }
            return `${sqlIdent(k)} = ${sqlLit(v)}`;
        }).join(' AND ');
        return ' WHERE ' + cond;
    }

    createTable(name, schema) {
        let cols;
        try {
            cols = Object.keys(schema || {}).map(k => {
                const v = schema[k];
                let def;
                if (typeof v === 'string') {
                    def = v;
                } else if (v && typeof v === 'object') {
                    // A23-S9-11：对象列定义取 type（缺省 TEXT 保留旧行为）；标量/null 不再静默归一为 TEXT。
                    def = v.type || 'TEXT';
                } else {
                    const kind = v === null ? 'null' : typeof v;
                    throw new Error(`invalid column definition for \`${k}\`: expected a type string or a {type} object, got ${kind}`);
                }
                if (v && typeof v === 'object') {
                    if (v.primaryKey) def += ' PRIMARY KEY';
                    if (v.unique) def += ' UNIQUE';
                    if (v.required || v.notNull) def += ' NOT NULL';
                }
                return `${sqlIdent(k)} ${def}`;
            });
        } catch (e) {
            return Promise.reject(e);
        }
        return this._query(`CREATE TABLE ${sqlIdent(name)} (${cols.join(', ')})`);
    }
    dropTable(name) {
        return this._query(`DROP TABLE ${sqlIdent(name)}`);
    }
    insert(table, data) {
        const rows = Array.isArray(data) ? data : [data];
        // A23-S9-12：空批量不再本地短路成 {affected:0}（无法区分「未发送」与「写入 0 行」）；
        // 显式抛校验错误，调用方明确知道请求未发出。
        if (!rows.length) {
            return Promise.reject(new Error(`insert('${String(table)}') requires a non-empty array of rows`));
        }
        const keys = [...new Set(rows.flatMap(r => Object.keys(r || {})))];
        const vals = rows.map(r => `(${keys.map(k => sqlLit(r[k])).join(', ')})`).join(', ');
        return this._query(`INSERT INTO ${sqlIdent(table)} (${keys.map(sqlIdent).join(', ')}) VALUES ${vals}`);
    }
    insertMany(table, data) {
        return this.insert(table, data);
    }
    async findById(table, id) {
        const out = await this._query(`SELECT * FROM ${sqlIdent(table)} WHERE \`id\` = ${sqlLit(id)} LIMIT 1`);
        const objs = this._rowsToObjects(out);
        return objs[0] || null;
    }
    async find(table, query = {}) {
        const out = await this._query(`SELECT * FROM ${sqlIdent(table)}${this._where(query)}`);
        return this._rowsToObjects(out);
    }
    async count(table, query = {}) {
        const out = await this._query(`SELECT COUNT(*) AS __n FROM ${sqlIdent(table)}${this._where(query)}`);
        const rows = (out && out.rows) || [];
        return rows.length ? rows[0][0] : 0;
    }
    updateById(table, id, data) {
        const sets = Object.keys(data || {}).map(k => `${sqlIdent(k)} = ${sqlLit(data[k])}`).join(', ');
        return this._query(`UPDATE ${sqlIdent(table)} SET ${sets} WHERE \`id\` = ${sqlLit(id)}`);
    }
    removeById(table, id) {
        return this._query(`DELETE FROM ${sqlIdent(table)} WHERE \`id\` = ${sqlLit(id)}`);
    }
    updateByFilter(table, filter, data) {
        const sets = Object.keys(data || {}).map(k => `${sqlIdent(k)} = ${sqlLit(data[k])}`).join(', ');
        return this._query(`UPDATE ${sqlIdent(table)} SET ${sets}${this._where(filter)}`);
    }
    removeByFilter(table, filter) {
        return this._query(`DELETE FROM ${sqlIdent(table)}${this._where(filter)}`);
    }
}

module.exports = { JSQL };
