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

/* LOCAL-ONLY: 这个客户端默认只连 127.0.0.1:3000 的本机 server
 * （下面的 http.get / http.request 都是同机回环，不是外部网络）。
 * 例外：调用方显式传 opts.host 指向别的机器时才会出网 —— 那是用户
 * 主动配置的远程模式，由调用方负责。 */
class JSQL {
    constructor(opts = {}) {
        this.host = opts.host || '127.0.0.1';
        // P3-5: 默认端口 6379 会与 Redis 冲突，改为 3000
        this.port = opts.port || 3000;
        this.dataDir = opts.dataDir || null;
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

    async _request(method, path, body) {
        return new Promise((resolve, reject) => {
            const opts = {
                hostname: this.host,
                port: this.port,
                path,
                method,
                headers: body ? { 'Content-Type': 'application/json' } : {},
            };
            let settled = false;
            const req = http.request(opts, (res) => {
                // P3-7: 未处理 res 错误——非 2xx 状态码应 reject
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    let errData = '';
                    res.on('data', c => errData += c);
                    res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${errData}`)));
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
            // 服务端接受连接后不响应（挂死 / 网络半开）时，Promise 永久 pending，
            // 调用方 await 后再无后续，表现为「接口偶发卡死不返回」。
            const timeoutMs = this.timeoutMs;
            req.setTimeout(timeoutMs, () => {
                req.destroy(new Error(`请求超时（${timeoutMs}ms）：${method} ${path}`));
            });
            if (body) req.write(JSON.stringify(body));
            req.end();
        });
    }

    async createTable(name, schema) {
        return this._request('POST', `/db/${name}`, schema);
    }
    async dropTable(name) {
        return this._request('DELETE', `/db/${name}`);
    }
    async insert(table, data) {
        return this._request('POST', `/db/${table}/insert`, { data: Array.isArray(data) ? data : [data] });
    }
    async insertMany(table, data) {
        return this._request('POST', `/db/${table}/insertMany`, { data });
    }
    async findById(table, id) {
        return this._request('GET', `/db/${table}/${id}`);
    }
    async find(table, query = {}) {
        return this._request('POST', `/db/${table}/find`, query);
    }
    async count(table) {
        return this._request('GET', `/db/${table}/count`);
    }
    async updateById(table, id, data) {
        return this._request('PUT', `/db/${table}/${id}`, { data });
    }
    async removeById(table, id) {
        return this._request('DELETE', `/db/${table}/${id}`);
    }
    async updateByFilter(table, filter, data) {
        return this._request('POST', `/db/${table}/update`, { filter, data });
    }
    async removeByFilter(table, filter) {
        return this._request('POST', `/db/${table}/remove`, { filter });
    }
}

module.exports = { JSQL };
