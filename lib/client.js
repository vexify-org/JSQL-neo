const http = require('http');
const net = require('net');
const os = require('os');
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
    // A21-S9-07：非原始值不得 String(v) 得到 "[object Object]" 入库；Date 转 ISO，
    // 普通对象/数组 JSON 序列化后作为字符串字面量绑定，避免结构化值被污染成垃圾串。
    if (v instanceof Date) return "'" + v.toISOString() + "'";
    if (typeof v === 'object') return "'" + JSON.stringify(v).replace(/'/g, "''") + "'";
    return "'" + String(v).replace(/'/g, "''") + "'";
}

function sqlIdent(n) {
    return '`' + String(n).replace(/`/g, '``') + '`';
}

// A22-S9-06/07/08：入参形态校验用——只接受普通对象（不含数组、null、标量）。
function isPlainObject(v) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === null || proto === Object.prototype;
}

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
        this.host = opts.host || '127.0.0.1';
        // P3-5: 默认端口 6379 会与 Redis 冲突，改为 3000
        this.port = opts.port || 3000;
        this.dataDir = opts.dataDir || null;
        // WebUI 按数据目录内的库名区分数据库；调用方必须显式指定目标库。
        this.db = opts.db || opts.database || null;
        this.authToken = opts.authToken || opts.token || null;
        // A21-S9-14：按主键定位的方法可通过 idColumn 指定主键列名，默认沿用约定主键 `id`。
        this.idColumn = opts.idColumn || 'id';
        this._process = null;
        this._configFile = null;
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
        // A21-S9-05：外置 jsql-server 只认 --config JSON，既不读环境变量也不认 --data-dir；
        // 此前客户端把 host/port/dataDir 走 env 与 CLI 参数透传，服务端全部忽略，恒按默认
        // 3306/in-memory 启动。这里改为写入临时配置文件经 --config 传给二进制。
        const config = { host: this.host, port: this.port };
        if (this.dataDir) config.dataDir = this.dataDir;
        this._configFile = path.join(os.tmpdir(), `jsql-server-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
        fs.writeFileSync(this._configFile, JSON.stringify(config), 'utf8');
        const proc = spawn(bp, ['--config', this._configFile], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: process.env,
        });
        this._process = proc;
        proc.stdout.on('data', d => process.stdout.write(d));
        proc.stderr.on('data', d => process.stderr.write(d));
        proc.on('exit', () => { this._process = null; });
        try {
            await this._waitForServer();
        } catch (e) {
            // A22-S9-11：探活失败后必须清理子进程引用并回收进程，否则后续 start() 会被
            // `if (this._process)` 短路直接返回，重启被卡死。
            if (proc.pid && !proc.killed) { try { proc.kill(); } catch (_) { /* ignore */ } }
            this._process = null;
            throw e;
        }
    }

    async stop() {
        if (this._process) {
            const proc = this._process;
            this._process = null;
            proc.kill();
            // A22-S9-11：等待子进程真正 exit/close 后再回收引用，不再固定 sleep 100ms 就置空。
            await new Promise(resolve => {
                let settled = false;
                const done = () => { if (!settled) { settled = true; resolve(); } };
                proc.once('exit', done);
                setTimeout(done, 500).unref();
            });
        }
        if (this._configFile) {
            try { fs.rmSync(this._configFile); } catch (_) { /* ignore */ }
            this._configFile = null;
        }
    }

    _waitForServer(retries = 20) {
        return new Promise((resolve, reject) => {
            const tryConnect = (n) => {
                if (n <= 0) return reject(new Error('server did not start'));
                // A21-S9-05：外置二进制是多协议 TCP 服务，不提供 HTTP /health；探活按 TCP 握手
                // 判定监听就绪，不再打 HTTP GET /health（此前请求层即失败导致 start() 必然 reject）。
                const sock = net.connect(this.port, this.host);
                const done = (ok) => {
                    sock.destroy();
                    if (ok) resolve();
                    else setTimeout(() => tryConnect(n - 1), 200);
                };
                sock.setTimeout(500, () => done(false));
                sock.once('connect', () => done(true));
                sock.once('error', () => done(false));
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
            const req = http.request(opts, (res) => {
                // P3-7: 未处理 res 错误——非 2xx 状态码应 reject
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    let errData = '';
                    res.on('data', c => errData += c);
                    res.on('end', () => {
                        // A21-S9-09：状态码结构化挂到错误对象（statusCode/status），响应体作为 body，
                        // 便于调用方按 401/403/404/500 分支处理。
                        let parsed = null;
                        try { parsed = JSON.parse(errData); } catch (_) { parsed = null; }
                        const detail = parsed && parsed.error ? parsed.error : errData;
                        const err = new Error(`HTTP ${res.statusCode}: ${detail}`);
                        err.statusCode = res.statusCode;
                        err.status = res.statusCode;
                        err.body = parsed || errData;
                        reject(err);
                    });
                    return;
                }
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => {
                    try { resolve(JSON.parse(data)); }
                    catch (e) { reject(new Error(`invalid JSON: ${data}`)); }
                });
            });
            req.on('error', reject);
            // #301：主请求必须设超时。
            // 此前只有健康检查有 500ms 超时，数据请求路径完全没有 ——
            // 服务端接受连接后不响应（挂死 / 网络半开）时，Promise 永久
            // pending，调用方 await 后再无后续，表现为「接口偶发卡死不返回」。
            const timeoutMs = this.timeoutMs;
            req.setTimeout(timeoutMs, () => {
                req.destroy(new Error(`请求超时（${timeoutMs}ms）：${method} ${path}`));
            });
            if (body) req.write(JSON.stringify(body));
            req.end();
        });
    }

    async _query(sql) {
        // A22-S9-09：未配置数据库名时在发请求前置校验，避免以 db: null 打到服务端
        // 只拿到通用 400。
        if (!this.db) {
            throw new Error('db is required: configure the target database name via the "db" or "database" option');
        }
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
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                // A21-S9-08：同一字段上的多个操作符条件全部参与 AND 组合，不再只取首个键。
                const ops = Object.keys(v);
                if (!ops.length) throw new Error(`unsupported filter operator for ${k}`);
                return ops.map(op => {
                    const val = v[op];
                    switch (op) {
                        case '$gt': return `${sqlIdent(k)} > ${sqlLit(val)}`;
                        case '$gte': return `${sqlIdent(k)} >= ${sqlLit(val)}`;
                        case '$lt': return `${sqlIdent(k)} < ${sqlLit(val)}`;
                        case '$lte': return `${sqlIdent(k)} <= ${sqlLit(val)}`;
                        case '$ne': return `${sqlIdent(k)} <> ${sqlLit(val)}`;
                        case '$in':
                            // A21-S9-06：$in 必须是数组；非数组在客户端直接抛错，不拼空 IN () 下发。
                            if (!Array.isArray(val)) throw new Error('unsupported $in value: expected array');
                            return `${sqlIdent(k)} IN (${val.map(sqlLit).join(', ')})`;
                        default: throw new Error(`unsupported filter operator ${op}`);
                    }
                }).join(' AND ');
            }
            return `${sqlIdent(k)} = ${sqlLit(v)}`;
        }).join(' AND ');
        return ' WHERE ' + cond;
    }

    createTable(name, schema) {
        // A22-S9-07：schema 必须是非空普通对象；null/undefined/空对象在客户端前置拒绝，
        // 不拼出 `CREATE TABLE t ()` 直发引擎。
        if (!isPlainObject(schema) || Object.keys(schema).length === 0) {
            throw new Error('createTable schema must be a non-empty object mapping column names to definitions');
        }
        const cols = Object.keys(schema).map(k => {
            const v = schema[k];
            let def = typeof v === 'string' ? v : (v && v.type) || 'TEXT';
            if (v && typeof v === 'object') {
                if (v.primaryKey) def += ' PRIMARY KEY';
                if (v.unique) def += ' UNIQUE';
                if (v.required || v.notNull) def += ' NOT NULL';
            }
            return `${sqlIdent(k)} ${def}`;
        });
        return this._query(`CREATE TABLE ${sqlIdent(name)} (${cols.join(', ')})`);
    }
    dropTable(name) {
        // A22-S9-05：走受控删除端点，不经 /api/query 的语句文本守卫；服务端能力与
        // 客户端方法集对齐。
        if (!this.db) {
            throw new Error('db is required: configure the target database name via the "db" or "database" option');
        }
        return this._request('DELETE', `/api/tables?db=${encodeURIComponent(this.db)}&table=${encodeURIComponent(name)}`);
    }
    insert(table, data) {
    // A22-S9-06：入参必须是普通对象或普通对象数组；null/数字/布尔/字符串/标量数组
        // 在客户端前置拒绝，不拼出空列清单或取字符串下标的畸形 SQL。
        const rows = Array.isArray(data) ? data : [data];
        if (!rows.length) return Promise.resolve({ affected: 0 });
        for (const r of rows) {
            if (!isPlainObject(r)) {
                throw new Error('insert data must be a plain object or an array of plain objects');
            }
        }
        const keys = [...new Set(rows.flatMap(r => Object.keys(r)))];
        const vals = rows.map(r => `(${keys.map(k => sqlLit(r[k])).join(', ')})`).join(', ');
        return this._query(`INSERT INTO ${sqlIdent(table)} (${keys.map(sqlIdent).join(', ')}) VALUES ${vals}`);
    }
    insertMany(table, data) {
        return this.insert(table, data);
    }
    async findById(table, id) {
        const out = await this._query(`SELECT * FROM ${sqlIdent(table)} WHERE ${sqlIdent(this.idColumn)} = ${sqlLit(id)} LIMIT 1`);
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
        // A22-S9-08：更新载荷必须是非空普通对象，避免生成 `UPDATE t SET  WHERE ...`。
        if (!isPlainObject(data) || Object.keys(data).length === 0) {
            throw new Error('update data must be a non-empty plain object');
        }
        const sets = Object.keys(data).map(k => `${sqlIdent(k)} = ${sqlLit(data[k])}`).join(', ');
        return this._query(`UPDATE ${sqlIdent(table)} SET ${sets} WHERE ${sqlIdent(this.idColumn)} = ${sqlLit(id)}`);
    }
    removeById(table, id) {
        return this._query(`DELETE FROM ${sqlIdent(table)} WHERE ${sqlIdent(this.idColumn)} = ${sqlLit(id)}`);
    }
    updateByFilter(table, filter, data, opts = {}) {
        if (!isPlainObject(data) || Object.keys(data).length === 0) {
            throw new Error('update data must be a non-empty plain object');
        }
        const where = this._where(filter);
        // A22-S9-10：空过滤是无条件全表 UPDATE，必须显式 { multi: true } 才放行，
        // 不把无 WHERE 的 DML 拼进 SQL、把拦截完全交给服务端守卫。
        if (!where && opts.multi !== true) {
            throw new Error('refusing unconditional UPDATE: filter must be non-empty, or pass { multi: true } to update all rows');
        }
        const sets = Object.keys(data).map(k => `${sqlIdent(k)} = ${sqlLit(data[k])}`).join(', ');
        return this._query(`UPDATE ${sqlIdent(table)} SET ${sets}${where}`);
    }
    removeByFilter(table, filter, opts = {}) {
        const where = this._where(filter);
        // A22-S9-10：空过滤是无条件全表 DELETE，必须显式 { multi: true } 才放行。
        if (!where && opts.multi !== true) {
            throw new Error('refusing unconditional DELETE: filter must be non-empty, or pass { multi: true } to remove all rows');
        }
        return this._query(`DELETE FROM ${sqlIdent(table)}${where}`);
    }
    // A22-S9-14：库/表只读枚举封装，对应服务端 GET /api/databases、GET /api/tables。
    listDatabases() {
        return this._request('GET', '/api/databases');
    }
    listTables(db) {
        const target = db || this.db;
        if (!target) {
            throw new Error('db is required: configure the target database name via the "db" or "database" option');
        }
        return this._request('GET', `/api/tables?db=${encodeURIComponent(target)}`);
    }
    getTables(db) {
        return this.listTables(db);
    }
}

module.exports = { JSQL };
