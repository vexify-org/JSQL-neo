/*
 * JSQL-NEO built-in web UI: zero-dependency HTTP management console.
 *
 *   const { WebUI } = require('jsql-neo');
 *   const ui = new WebUI({ port: 8080, dataDir: './data' });
 *   await ui.start();
 *
 * Routes:
 *   GET  /                       management console (HTML, no external deps)
 *   GET  /api/databases          [{name, tables, rows}]
 *   GET  /api/tables?db=name     {tables: [{name, count}]}
 *   POST /api/query  {db, sql}   {columns, rows, rowCount, ok, error?}
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('./database');
const { executeSQL } = require('./sql');

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>JSQL-NEO</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #0d1117; color: #e6edf3; display: flex; height: 100vh; }
.side { width: 260px; border-right: 1px solid #21262d; padding: 12px; overflow: auto; }
.main { flex: 1; display: flex; flex-direction: column; }
h1 { font-size: 15px; margin: 4px 0 12px; }
h2 { font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: 1px; margin: 14px 0 6px; }
.db { cursor: pointer; padding: 3px 6px; border-radius: 6px; }
.db:hover, .db.active { background: #1f6feb33; }
.db .rows { color: #8b949e; font-size: 12px; }
.tbl { cursor: pointer; padding: 2px 6px 2px 18px; color: #79c0ff; border-radius: 4px; }
.tbl:hover { background: #21262d; }
textarea { flex: 1; margin: 12px; padding: 10px; background: #010409; color: #e6edf3; border: 1px solid #21262d; border-radius: 8px; resize: none; font: inherit; }
.actions { padding: 0 12px; }
button { background: #238636; border: 0; color: #fff; padding: 6px 16px; border-radius: 6px; cursor: pointer; font: inherit; }
button:hover { background: #2ea043; }
button:disabled { background: #21262d; cursor: wait; }
.status { padding: 0 12px 10px; color: #8b949e; min-height: 20px; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { border: 1px solid #21262d; padding: 4px 8px; text-align: left; white-space: pre; }
th { background: #161b22; position: sticky; top: 0; }
tr:nth-child(even) td { background: #0d1117; }
.result { flex: 1.4; overflow: auto; margin: 0 12px 12px; border: 1px solid #21262d; border-radius: 8px; background: #010409; }
.err { color: #f85149; padding: 10px; }
.ok { color: #3fb950; }
</style>
</head>
<body>
<!-- 🎄 Merry Christmas from JSQL-NEO — psst: try SELECT xmas(); -->
<div id="authbar" style="display:none;position:fixed;top:0;left:0;right:0;z-index:10;background:#161b22;border-bottom:1px solid #30363d;padding:8px 12px;">
  需要访问令牌（服务端以 --auth-token 启动）：<input id="token" type="password" placeholder="Bearer token" style="background:#010409;color:#e6edf3;border:1px solid #30363d;border-radius:4px;padding:3px 6px;">
  <button onclick="saveToken()">保存并连接</button>
  <span id="authmsg" style="color:#8b949e;font-size:12px;margin-left:8px;"></span>
</div>
<div class="side">
  <h1>JSQL-NEO</h1>
  <h2>Databases</h2>
  <div id="dbs"></div>
  <h2>Tables</h2>
  <div id="tbls"></div>
</div>
<div class="main">
  <textarea id="sql" spellcheck="false" placeholder="SELECT * FROM t LIMIT 100">SELECT 1</textarea>
  <div class="actions">
    <button id="run" onclick="run()">Run (Ctrl+Enter)</button>
  </div>
  <div class="status" id="status"></div>
  <div class="result" id="res"></div>
</div>
<script>
// 🎄 只在 DevTools 控制台露面的圣诞彩蛋
console.log('%c🎄 Merry Christmas & Happy Holidays! — psst: SELECT xmas();', 'font-size:14px;color:#3fb950');
let dbs = [], cur = null;
// audit17 U7-08：服务端配了 --auth-token 时，控制台会在收到 401 后显示令牌输入条；
// 令牌只保存在本机 localStorage，并在每次 /api/* 请求附加 Authorization: Bearer。
let authToken = '';
try { authToken = localStorage.getItem('jsql_auth_token') || ''; } catch (_) { authToken = ''; }
function withAuth(h) {
  const out = Object.assign({}, h || {});
  if (authToken) out['Authorization'] = 'Bearer ' + authToken;
  return out;
}
function showAuth(msg) {
  const bar = document.getElementById('authbar');
  if (bar) bar.style.display = 'block';
  const m = document.getElementById('authmsg');
  if (m && msg) m.textContent = msg;
  const inp = document.getElementById('token');
  if (inp && !inp.value) inp.value = authToken;
}
function saveToken() {
  const inp = document.getElementById('token');
  const v = inp ? inp.value.trim() : '';
  authToken = v;
  try { if (v) localStorage.setItem('jsql_auth_token', v); else localStorage.removeItem('jsql_auth_token'); } catch (_) {}
  const bar = document.getElementById('authbar');
  if (bar) bar.style.display = 'none';
  load();
}
// LOCAL-ONLY: 浏览器同源请求（/api/*），不访问任何外部网络。
const q = async (u, o) => {
  const opts = Object.assign({}, o || {});
  opts.headers = withAuth(opts.headers);
  const r = await fetch(u, opts);
  if (r.status === 401) {
    showAuth('令牌缺失或无效，请输入服务端 --auth-token 的值。');
    try { return await r.json(); } catch (_) { return { ok: false, error: 'unauthorized' }; }
  }
  return r.json();
};
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
async function load() {
  dbs = await q('/api/databases');
  if (!Array.isArray(dbs)) { dbs = []; return; }
  const el = document.getElementById('dbs');
  el.innerHTML = dbs.map(d => '<div class="db" onclick="openDb(' + esc(d.name) + ')">' + esc(d.name) + ' <span class="rows">(' + d.tables + ' tbl)</span></div>').join('');
  if (!cur && dbs.length) openDb(dbs[0].name);
}
async function openDb(n) {
  cur = n;
  document.querySelectorAll('.db').forEach(e => e.classList.toggle('active', e.textContent.indexOf(n) === 0));
  const r = await q('/api/tables?db=' + encodeURIComponent(n));
  document.getElementById('tbls').innerHTML = r.tables.map(t =>
    '<div class="tbl" onclick="sel(' + esc(t.name) + ')">' + esc(t.name) + ' (' + t.count + ')</div>').join('');
}
function sel(n) { document.getElementById('sql').value = 'SELECT * FROM ' + n + ' LIMIT 100'; run(); }
async function run() {
  const sql = document.getElementById('sql').value;
  if (!cur || !sql.trim()) return;
  const btn = document.getElementById('run'); btn.disabled = true;
  const st = document.getElementById('status'); st.innerHTML = 'running...';
  try {
    const r = await q('/api/query', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ db: cur, sql }) });
    st.innerHTML = r.ok ? '<span class="ok">ok</span> ' + r.rowCount + ' row(s), ' + r.ms + 'ms' : '<span class="err">' + esc(r.error) + '</span>';
    if (r.columns && r.columns.length) {
      let h = '<table><tr>' + r.columns.map(c => '<th>' + esc(c) + '</th>').join('') + '</tr>';
      h += r.rows.map(row => '<tr>' + row.map(c => '<td>' + (c === null ? '<i>NULL</i>' : esc(c)) + '</td>').join('') + '</tr>').join('');
      document.getElementById('res').innerHTML = h + '</table>';
    } else if (r.affected !== undefined) {
      document.getElementById('res').innerHTML = '<p class="ok">' + r.affected + ' row(s) affected</p>';
    }
  } catch (e) { st.innerHTML = '<span class="err">' + esc(e.message) + '</span>'; }
  btn.disabled = false;
}
document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') run(); });
load();
</script>
</body>
</html>
`;

// #488：写接口请求体上限（默认 2MB），可按部署需要调小
const MAX_QUERY_BODY = 2 * 1024 * 1024;

function readQueryBody(req, maxBytes) {
  return new Promise((resolve) => {
    let size = 0, settled = false;
    const chunks = [];
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) return finish({ tooLarge: true });
      chunks.push(chunk);
    });
    req.on('end', () => finish({ body: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => finish({ error: true }));
    req.on('aborted', () => finish({ error: true }));
  });
}

class WebUI {
  constructor(opts = {}) {
    this.port = opts.port !== undefined ? opts.port : 8080;
    this.dataDir = opts.dataDir || '.';
    this.readonly = !!opts.readonly;
    this.host = opts.host || '127.0.0.1';
    // A20-S8-02：解析器缺值可能把令牌置成布尔 true；非字符串令牌按未配置处理，
    // 避免 Buffer.from(true) 在鉴权比较时抛 TypeError 被外层兜底成 500。
    let token = opts.authToken || process.env.JSQL_AUTH_TOKEN || null;
    if (token != null && typeof token !== 'string') token = null;
    this.authToken = token;
    this.noAuth = !!opts.noAuth;   // 显式免认证（仅本地开发/测试用）
    this.allowOrigin = opts.allowOrigin || null;
    this.echoOrigin = !opts.allowOrigin && !!this.authToken;
    this.maxBody = opts.maxBody || MAX_QUERY_BODY; // #488
    this.cache = new Map();
  }

  // #T1 冷启动：仅当监听回环地址、未显式配置 CORS、且请求来自同源页面时，
  // 未配置 token 的本地开发请求才免认证；跨源（带非同源 Origin）仍拒绝。
  _isLoopbackHost(h) {
    return ['127.0.0.1', 'localhost', '::1'].includes(String(h || '').toLowerCase());
  }

  _isLoopbackSameOrigin(origin) {
    if (this.allowOrigin) return false;
    if (!this._isLoopbackHost(this.host)) return false;
    if (!origin) return true; // 浏览器同源 GET / 导航通常不带 Origin；无 Origin 按同源处理
    let o;
    try { o = new URL(origin); } catch (_) { return false; }
    if (!this._isLoopbackHost(o.hostname)) return false;
    const addr = this.server && this.server.address && this.server.address();
    if (o.port && addr && typeof addr.port === 'number' && Number(o.port) !== addr.port) return false;
    return true;
  }

  // audit14 F07：目录模式库（hybrid/disk，`<name>/meta.json`）与旧版单文件 `<name>.json`
  // 都要能枚举并打开；此前只扫顶层 `*.json`，目录库在控制台不可见、打开即 404。
  _dbEntry(name) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error('invalid database name');
    const dir = path.join(this.dataDir, name);
    let dirStat = null;
    try { dirStat = fs.statSync(dir); } catch (_) { /* 目录尚未落盘 */ }
    if (dirStat && dirStat.isDirectory()) return { kind: 'dir', path: dir };
    // data.rdb.json 是 Redis 快照（jsql redis / serve 写入），不是 SQL 数据库；
    // 直接请求 db=data.rdb 也不能把它当引擎打开（否则会新建 .lock 并可能覆写快照）。
    if (name === 'data.rdb') throw new Error('database not found: ' + name);
    const file = path.join(this.dataDir, name + '.json');
    if (fs.existsSync(file)) return { kind: 'file', path: file };
    throw new Error('database not found: ' + name);
  }

  dbPath(name) {
    return this._dbEntry(name).path;
  }

  async db(name) {
    if (this.cache.has(name)) return this.cache.get(name);
    const entry = this._dbEntry(name);
    // 目录库按 hybrid 目录存储打开（与 multiserver/mysql_server 同一口径），单文件库维持旧文件模式。
    const db = entry.kind === 'dir'
      ? new Database(entry.path, { mode: 'hybrid', autoSave: !this.readonly })
      : new Database(entry.path, { autoSave: !this.readonly });
    if (db.loadDatabase) await db.loadDatabase();
    this.cache.set(name, db);
    return db;
  }

  listDatabases() {
    if (!fs.existsSync(this.dataDir)) return [];
    const out = [];
    for (const f of fs.readdirSync(this.dataDir)) {
      if (f.endsWith('.lock')) continue;
      // 排除 Redis 快照与内部临时文件；它们不是 SQL 库，不应出现在库清单里。
      if (f === 'data.rdb.json') continue;
      const p = path.join(this.dataDir, f);
      let st;
      try { st = fs.statSync(p); } catch (_) { continue; }
      if (st.isFile() && f.endsWith('.json')) {
        try {
          // #365：旧实现只看前 4KB 并用引号数估算表数，schema 头不在前 4KB 或
          // 有嵌套定义时结果完全失真（实测单表被报成 5 张）。改为完整解析并取 __schema__ 的键数。
          const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
          const schema = parsed && parsed.__schema__ && typeof parsed.__schema__ === 'object' ? parsed.__schema__ : {};
          out.push({ name: f.slice(0, -5), tables: Object.keys(schema).length });
        } catch (_) { out.push({ name: f.slice(0, -5), tables: 0 }); }
      } else if (st.isDirectory()) {
        // 目录库：表计数取 meta.json 的 tables 键；meta 缺失/损坏时仍登记为可打开的目录库。
        let tables = 0;
        try {
          const metaPath = path.join(p, 'meta.json');
          if (fs.existsSync(metaPath)) {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            tables = meta && meta.tables && typeof meta.tables === 'object' ? Object.keys(meta.tables).length : 0;
          }
        } catch (_) { tables = 0; }
        out.push({ name: f, tables });
      }
    }
    return out;
  }

  tableList(db) {
    // audit14 F07：目录模式（hybrid/disk）表是懒加载，_tables 未物化；走 getTables() 统一
    // 触发 _ensureTable，与 SHOW TABLES / information_schema 同一清单口径。
    const names = typeof db.getTables === 'function'
      ? db.getTables()
      : Object.keys(db._tables || {});
    return names
      .filter(n => n !== '__meta__')  // audit13 C/01：内部迁移记账表不进用户表清单
      .map(name => {
        const t = db._tables[name] || db[name];
        return {
          name,
          count: (t && (t._rows || t.rows) || []).length,
        };
      });
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const reqOrigin = req.headers.origin;
    let corsOrigin = null;
    if (this.allowOrigin) corsOrigin = this.allowOrigin;
    else if (this.echoOrigin && reqOrigin) corsOrigin = reqOrigin;
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      const headers = { 'Content-Type': 'application/json' };
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(code, headers);
      res.end(body);
    };

    try {
      if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(PAGE);
      }
      if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
        const h = {};
        if (corsOrigin) {
          h['Access-Control-Allow-Origin'] = corsOrigin;
          h['Access-Control-Allow-Methods'] = 'GET,POST,OPTIONS';
          h['Access-Control-Allow-Headers'] = 'Authorization,Content-Type';
          h['Vary'] = 'Origin';
        }
        res.writeHead(204, h);
        return res.end();
      }
      // 探活端点：容器/进程编排与内置客户端轮询 GET /health，必须无需认证返回 200 + 明确 JSON。
      if (url.pathname === '/health' && req.method === 'GET') {
        return send(200, { ok: true, status: 'up', service: 'jsql-neo', uptime: Math.round(process.uptime()) });
      }
      // API 认证：必须设置 authToken（从环境变量或构造选项）。
      // 仅当显式 noAuth: true 时允许无认证访问（仅本地开发用）；
      // 未配置 token 时，监听回环地址的同源页面请求同样放行（本地开发默认体验）。
      if (url.pathname.startsWith('/api/')) {
        const deny = (msg) => {
          // 显式配置了 CORS（allowOrigin / echoOrigin）时，401 也要带 ACAO，
          // 否则浏览器会把认证失败误判为 CORS 拦截，无法区分两者。
          const headers = { 'Content-Type': 'application/json' };
          if (corsOrigin) {
            headers['Access-Control-Allow-Origin'] = corsOrigin;
            headers['Vary'] = 'Origin';
          }
          res.writeHead(401, headers);
          res.end(JSON.stringify({ ok: false, error: msg }));
        };
        if (!this.noAuth && !this.authToken && !this._isLoopbackSameOrigin(reqOrigin)) {
          return deny('API auth not configured');
        }
        if (this.authToken && typeof this.authToken === 'string') {
          const provided = req.headers.authorization || '';
          const token = provided.startsWith('Bearer ') ? provided.slice(7) : '';
          // B3: 时序安全比较，避免因字符串前缀逐字符比较产生的侧信道
          const a = Buffer.from(token);
          const b = Buffer.from(this.authToken);
          if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return deny('unauthorized');
        }
      }
      if (url.pathname === '/api/databases' && req.method === 'GET') {
        return send(200, this.listDatabases());
      }
      if (url.pathname === '/api/tables' && req.method === 'GET') {
        // #366：缺参/非法库名此前一路抛到外层变 500，客户端分不清「请求错了」和「服务坏了」。
        const dbName = url.searchParams.get('db');
        if (!dbName) return send(400, { ok: false, error: 'db is required' });
        let db;
        try { db = await this.db(dbName); } catch (e) { return send(404, { ok: false, error: String(e.message || e) }); }
        return send(200, { tables: this.tableList(db) });
      }
      if (url.pathname === '/api/query' && req.method === 'POST') {
        // #488：先按 Content-Length 预检，超限直接 413，不让整包进内存
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > this.maxBody) {
          req.resume(); // 丢弃剩余请求体，不做整包缓存
          return send(413, { ok: false, error: 'payload too large' });
        }
        const read = await readQueryBody(req, this.maxBody);
        if (read.tooLarge || read.error) {
          req.resume(); // 丢弃剩余请求体，不做整包缓存
          return send(413, { ok: false, error: 'payload too large' });
        }
        const body = read.body || '';
        let parsed;
        // #364：请求体不是合法 JSON 属于客户端错误，必须是 400 而不是落到外层 catch 的 500。
        try { parsed = JSON.parse(body || '{}'); } catch (e) { return send(400, { ok: false, error: 'invalid JSON body' }); }
        const { db: dbName, sql } = parsed || {};
        if (!dbName || !sql) return send(400, { ok: false, error: 'db and sql are required' });
        // 未知/非法库名属于客户端请求错误：与 /api/tables 一致返回 404，不能落到外层 500。
        let db;
        try { db = await this.db(dbName); }
        catch (e) { return send(404, { ok: false, error: String(e.message || e) }); }
        const t0 = Date.now();
        try {
          const res2 = await executeSQL(db, sql);
          const ms = Date.now() - t0;
          const out = { ok: true, ms };
          if (res2 && res2.rows) {
            out.columns = res2.columns;
            out.rows = res2.rows;
            out.rowCount = res2.rows.length;
          } else if (res2 && res2.affectedRows !== undefined) {
            out.affected = res2.affectedRows;
          } else {
            out.rowCount = 0;
          }
          return send(200, out);
        } catch (e) {
          // #363：SQL 执行失败是服务端语义错误，回 200 会让 SDK/监控把失败当成功。
          return send(500, { ok: false, error: String(e.message || e) });
        }
      }
      return send(404, { ok: false, error: 'not found' });
    } catch (e) {
      return send(500, { ok: false, error: String(e.message || e) });
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handle(req, res).catch(e => {
        try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); } catch (_) {}
      }));
      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => resolve(this.server.address().port));
    });
  }

  stop() {
    return new Promise(async resolve => {
      // audit17 U7-06：db.stop() 是异步的（内部保存并 _releaseLock），必须全部 await，
      // 否则 CLI 随后的 process.exit(0) 会抢跑，数据目录残留 *.lock。
      const stops = [];
      for (const db of this.cache.values()) {
        try { stops.push(Promise.resolve(db.stop())); } catch (_) { /* ignore */ }
      }
      this.cache.clear();
      await Promise.allSettled(stops);
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
  }
}

module.exports = { WebUI };
