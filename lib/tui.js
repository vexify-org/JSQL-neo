/*
 * jsql-neo TUI — zero-dependency interactive SQL terminal.
 *
 * Raw-mode keyboard handling, line editing with history & Tab completion,
 * statement continuation (quote/paren balance + trailing ";"), table
 * rendering with CJK-aware column widths, meta commands, and a status bar.
 *
 * When stdin is NOT a TTY it degrades to batch mode (execute each line).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('./database');
const { executeSQL } = require('./sql');

// #300：历史文件不再内嵌 pid，跨会话可读
const HISTORY_FILE = path.join(os.homedir(), '.jsql-history');
const MAX_HISTORY = 500;

/* ---------- ANSI helpers ---------- */

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const MAGENTA = '\x1b[35m';
const GRAY = '\x1b[90m';
const CLEAR_LINE = '\x1b[2K';
const CLEAR_SCREEN = '\x1b[2J';
const HOME = '\x1b[H';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';

/* ---------- display width (CJK-aware) ---------- */

function wswidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    // #298：emoji / 宽符号按 2 列，组合符/变体选择符按 0 列
    if (cp >= 0x1f000 && cp <= 0x1faff) { w += 2; continue; }
    if (cp >= 0x2600 && cp <= 0x27bf) { w += 2; continue; }
    if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200d) { continue; }
    if (cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x2fffd))) {
      w += 2;
    } else w += 1;
  }
  return w;
}

function pad(str, width) {
  const s = String(str);
  return s + ' '.repeat(Math.max(0, width - wswidth(s)));
}

// #422：按显示宽度截断（预留 1 列给省略号），按码点切分以免劈开代理对
function truncateToWidth(str, width) {
  const s = String(str);
  if (wswidth(s) <= width) return s;
  if (width <= 1) return '…';
  const budget = width - 1;
  let out = '', used = 0;
  for (const ch of s) {
    const w = wswidth(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return out + '…';
}

/* ---------- table rendering ---------- */

function renderTable(headers, rows, maxWidth) {
  if (!headers || headers.length === 0) return '(no columns)';
  // A23-S8-11：单元格内嵌换行折叠为空格，保证每个物理行都有对齐的左右边框，
  // 多行值不会裸插进表格导致第二物理行缺左侧边框、竖线错位。
  const normalizeCell = (v) => String(v).replace(/\r?\n/g, ' ').replace(/\r/g, ' ');
  const widths = headers.map((h) => wswidth(normalizeCell(h)));
  const lines = [];
  for (const row of rows) {
    headers.forEach((_, i) => {
      const v = row[i] == null ? 'NULL' : normalizeCell(row[i]);
      if (wswidth(v) > widths[i]) widths[i] = wswidth(v);
    });
  }
  const maxCol = maxWidth || 200;
  let total = 1;
  for (const w of widths) total += w + 3;
  if (total > maxCol && widths.length > 1) {
    let overshoot = total - maxCol;
    // #421：每轮重新选当前最宽的列，依次裁剪，直到预算足够或所有列触底
    while (overshoot > 0) {
      let i = -1, maxW = 3;
      for (let j = 0; j < widths.length; j++) {
        if (widths[j] > maxW) { maxW = widths[j]; i = j; }
      }
      if (i === -1) break;
      const cut = Math.min(widths[i] - 3, overshoot);
      widths[i] -= cut;
      overshoot -= cut;
    }
  }
  const border = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  lines.push(border);
  lines.push('| ' + headers.map((h, i) => pad(truncateToWidth(normalizeCell(h), widths[i]), widths[i])).join(' | ') + ' |');
  lines.push(border);
  for (const row of rows) {
    const cells = headers.map((_, i) => {
      const v = row[i] == null ? 'NULL' : normalizeCell(row[i]);
      return truncateToWidth(v, widths[i]);
    });
    lines.push('| ' + cells.map((c, i) => pad(c, widths[i])).join(' | ') + ' |');
  }
  lines.push(border);
  return lines.join('\n');
}

/* ---------- meta commands ---------- */

const META_HELP = [
  ['\\q, \\quit, exit', '退出'],
  ['\\c', '清屏'],
  ['\\db', '显示当前数据库'],
  ['\\use <name>', '切换数据库'],
  ['\\tables', '列出所有表'],
  ['\\desc <table>', '查看表结构'],
  ['\\help', '显示帮助'],
  ['Ctrl+L 清屏 · Ctrl+C 取消当前行(再按退出) · Ctrl+D 退出', '快捷键'],
  ['Tab', '自动补全关键字'],
];

/* ---------- TUI shell ---------- */

class TUIShell {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || null;
    this.dbName = opts.db || 'default';
    this.engine = this._openEngine(this.dbName);
    this._engines = new Map();
    this._engines.set(this.dbName, this.engine);
    this.history = [];
    this._loadHistory();
    this.line = '';
    this.cursor = 0;
    this.histIdx = -1;
    this.pending = ''; // 续行 buffer
    this.dialect = opts.dialect || 'mysql';
    this.batch = !process.stdin.isTTY;
    this._exiting = false;
    this._batchFailed = false; // 批处理模式任一语句失败后汇总为非 0 退出码
  }

  // S14-14：库名只能作为 dataDir 下的纯文件名/目录名，拒绝路径分隔符、`..` 与绝对路径，
  // 避免 `\use ../xxx` 把引擎落到 dataDir 之外。
  _safeDbName(name) {
    if (typeof name !== 'string' || name.length === 0 || name.length > 64) return false;
    if (/[\\/]/.test(name)) return false;
    if (name === '.' || name === '..' || name.includes('..')) return false;
    if (/^[A-Za-z]:/.test(name)) return false;
    return true;
  }

  _openEngine(name) {
    if (this.dataDir && this.dataDir !== ':memory:') {
      if (!this._safeDbName(name)) {
        const err = new Error(`Invalid database name '${name}'`);
        err.code = 'EINVAL';
        throw err;
      }
      return new Database(path.join(this.dataDir, name), { autoSave: true });
    }
    return new Database(':memory:', { autoSave: false });
  }

  // 关闭引擎：停自动保存/监控定时器、释放 WAL 句柄与 .lock 文件，并登记已关闭标记。
  // 切换数据库或退出 TUI 时调用，避免旧实例随 \use 无限累积、句柄与文件锁残留。
  _closeEngine(engine) {
    if (!engine) return;
    try {
      if (typeof engine.close === 'function') engine.close();
      else if (typeof engine.stop === 'function') Promise.resolve(engine.stop()).catch(() => { /* 收尾失败不影响切换 */ });
      engine._closed = true;
    } catch (_) { /* 关闭失败不阻断切换/退出流程 */ }
  }

  _loadHistory() {
    try {
      // A23-S8-13：按 \r?\n 切分并剥掉行尾残留回车，CRLF 历史文件每条记录不得带进 \r。
      const raw = fs.readFileSync(HISTORY_FILE, 'utf8')
        .split(/\r?\n/).map((s) => s.replace(/\r$/, '')).filter(Boolean);
      this.history = raw.slice(-MAX_HISTORY);
    } catch (e) { this.history = []; }
  }

  _saveHistory() {
    try {
      const head = this.history.slice(-MAX_HISTORY);
      // #485：历史可能含口令/敏感字面量，按私有凭据处理，落盘即 0600
      fs.writeFileSync(HISTORY_FILE, head.join('\n') + '\n', { mode: 0o600 });
      // 已存在的文件权限过宽时收敛（对齐 lib/mod.js 对 mod.config 的做法）
      try { fs.chmodSync(HISTORY_FILE, 0o600); } catch (_) { /* ignore */ }
    } catch (e) { /* ignore */ }
  }

  listen() { /* compat no-op (TUI owns the process) */ }

  async run() {
    if (this.batch) {
      return this._runBatch();
    }
    this._statusBar();
    console.log(`${CYAN}Welcome to jsql-neo ${BOLD}v${require('../package.json').version}${RESET} ${GRAY}(type \\help for commands)${RESET}\n`);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => this._onKeys(chunk));
    process.stdout.write(HIDE_CURSOR);
    this._redrawPrompt();
    this._term = process.stdin;
    this._term.on('end', () => { this._saveHistory(); });
    return new Promise(() => {});
  }

  /* ---------- batch mode ---------- */

  async _runBatch() {
    let data = '';
    try { data = fs.readFileSync(0, 'utf8'); } catch (e) {}
    const lines = data.split('\n');
    let combined = '';
    let results = 0;
    let metaResults = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (combined === '' && (trimmed.startsWith('\\q') || trimmed.startsWith('exit') || trimmed.startsWith('quit'))) break;
      if (combined === '' && trimmed.startsWith('\\')) {
        const r = this._meta(trimmed, true);
        metaResults++;
        if (r === 'quit') break;
        continue;
      }
      if (trimmed === '') {
        if (combined !== '') { await this._exec(combined); results++; combined = ''; }
        continue;
      }
      combined += (combined ? '\n' : '') + line;
      if (this._statementComplete(combined)) { await this._exec(combined); results++; combined = ''; }
    }
    if (combined) { await this._exec(combined); results++; }
    if (results === 0 && metaResults === 0) {
      this._err('(no SQL statements — use interactive mode for the TUI, e.g. `jsql tui`)');
      process.exitCode = 1;
    } else if (this._batchFailed) {
      // 批处理模式已有语句解析/执行失败：脚本与 CI 必须能通过退出码感知。
      process.exitCode = 1;
    }
    // 批处理结束：统一关闭注册表内引擎，释放句柄与文件锁。
    for (const engine of this._engines.values()) this._closeEngine(engine);
    this._engines.clear();
  }

  /* ---------- keyboard ---------- */

  _onKeys(chunk) {
    const seq = Buffer.from(chunk, 'utf8');
    let i = 0;
    while (i < seq.length) {
      const b = seq[i];
      if (b === 0x1b) {
        if (seq[i + 1] === 0x5b) {
          const c = seq[i + 2];
          if (c === 0x41) this._histPrev();
          else if (c === 0x42) this._histNext();
          else if (c === 0x43) this._moveRight();
          else if (c === 0x44) this._moveLeft();
          else if (c === 0x48 || c === 0x31) this.cursor = 0, this._redrawPrompt();
          else if (c === 0x46 || c === 0x34) this.cursor = this.line.length, this._redrawPrompt();
          else if (c === 0x33 && seq[i + 3] === 0x7e) { this._deleteAt(); i += 4; continue; }
          i += 3;
          continue;
        }
        if (seq[i + 1] === 0x4f) { // ESC O x
          const c = seq[i + 2];
          if (c === 0x48) this.cursor = 0;
          else if (c === 0x46) this.cursor = this.line.length;
          this._redrawPrompt();
          i += 3;
          continue;
        }
        i += 1; // lone ESC: ignore
        continue;
      }
      if (b === 0x0d || b === 0x0a) { this._enter(); i++; continue; }
      if (b === 0x7f || b === 0x08) { this._backspace(); i++; continue; }
      if (b === 0x01) { this.cursor = 0; this._redrawPrompt(); i++; continue; }      // Ctrl+A
      if (b === 0x05) { this.cursor = this.line.length; this._redrawPrompt(); i++; continue; } // Ctrl+E
      if (b === 0x0c) { this._clearScreen(); i++; continue; }                        // Ctrl+L
      if (b === 0x03) { if (this.line || this.pending) this._cancelLine(); else this._quit(); i++; continue; } // Ctrl+C
      if (b === 0x04) { if (!this.line && !this.pending) this._quit(); i++; continue; } // Ctrl+D
      if (b === 0x09) { this._complete(); i++; continue; }                            // Tab
      if (b === 0x15) { this.line = ''; this.cursor = 0; this._redrawPrompt(); i++; continue; } // Ctrl+U
      if (b >= 0x20) {
        let ch, step;
        if (b < 0x80) { ch = String.fromCharCode(b); step = 1; }
        else {
          let n = 1;
          if (b >= 0xf0) n = 4;
          else if (b >= 0xe0) n = 3;
          else if (b >= 0xc0) n = 2;
          ch = seq.toString('utf8', i, i + n);
          // #34：step 必须是 UTF-8 字节数 n，不能是 ch.length（UTF-16 码元数）。
          // 3 字节 CJK 字符 ch.length=1 而 n=3，若按 1 字节推进 i，剩下的 2 个
          // 续字节会被当成新字符重新解析，产生乱码并破坏后续输入。
          step = n;
        }
        this.line = this.line.slice(0, this.cursor) + ch + this.line.slice(this.cursor);
        this.cursor += ch.length;
        this._redrawPrompt();
        i += step;
        continue;
      }
      i++;
    }
  }

  _isMultibyte(seq, i) {
    const b = seq[i];
    let n = 1;
    if (b >= 0xf0) n = 4;
    else if (b >= 0xe0) n = 3;
    else if (b >= 0xc0) n = 2;
    return n > 1 && i + n <= seq.length;
  }

  _enter() {
    this._pushHistory(this.line);
    const text = this.line;
    this.line = '';
    this.cursor = 0;
    this.histIdx = -1;
    if (this.pending === '' && text.trim() === '') { this._redrawPrompt(); return; }
    this.pending += (this.pending ? '\n' : '') + text;
    if (this._statementComplete(this.pending)) {
      const stmt = this.pending;
      this.pending = '';
      this._exec(stmt);
    } else {
      this._redrawPrompt();
    }
  }

  _statementComplete(sql) {
    let inSQ = false, inDQ = false, parens = 0;
    // A23-S8-10：跳过 -- 行注释与 /* */ 块注释区间，注释里的引号/括号不参与字符串与配平跟踪。
    let inLineComment = false, inBlockComment = false;
    for (let i = 0; i < sql.length; i++) {
      const c = sql[i];
      if (inLineComment) { if (c === '\n') inLineComment = false; continue; }
      if (inBlockComment) {
        if (c === '*' && sql[i + 1] === '/') { inBlockComment = false; i++; }
        continue;
      }
      // #299：反斜杠转义下一个字符（\' / \"），不能当成引号翻转
      if (c === '\\' && (inSQ || inDQ)) { i++; continue; }
      if (!inSQ && !inDQ) {
        if (c === '-' && sql[i + 1] === '-') { inLineComment = true; i++; continue; }
        if (c === '/' && sql[i + 1] === '*') { inBlockComment = true; i++; continue; }
      }
      if (c === "'" && !inDQ) inSQ = !inSQ;
      else if (c === '"' && !inSQ) inDQ = !inDQ;
      else if (!inSQ && !inDQ) {
        if (c === '(') parens++;
        else if (c === ')') parens--;
      }
    }
    const trimmed = sql.trimEnd();
    // A23-S8-14：括号配平必须 parens === 0；多余右括号使 parens 为负属未配平，不能判为完整。
    return !inSQ && !inDQ && !inBlockComment && parens === 0 &&
      (trimmed.endsWith(';') || trimmed.endsWith('\\g'));
  }

  // 返回 cursor 左侧最近的 UTF-16 字符边界（跳过代理对，不把一个码元拆开）
  _prevChar(c) {
    if (c <= 0) return 0;
    const code = this.line.charCodeAt(c - 1);
    // 低代理（0xDC00-0xDFFF）前面一定是高代理 → 一起回退一个码点
    if (code >= 0xdc00 && code <= 0xdfff) return c - 2;
    return c - 1;
  }
  // 返回 cursor 右侧最近的 UTF-16 字符边界
  _nextChar(c) {
    if (c >= this.line.length) return this.line.length;
    const code = this.line.charCodeAt(c);
    // 高代理（0xD800-0xDBFF）后面一定是低代理 → 一起前进一个码点
    if (code >= 0xd800 && code <= 0xdbff) return c + 2;
    return c + 1;
  }

  _backspace() {
    if (this.cursor <= 0) return;
    const nc = this._prevChar(this.cursor);
    this.line = this.line.slice(0, nc) + this.line.slice(this.cursor);
    this.cursor = nc;
    this._redrawPrompt();
  }

  _deleteAt() {
    if (this.cursor >= this.line.length) return;
    const nc = this._nextChar(this.cursor);
    this.line = this.line.slice(0, this.cursor) + this.line.slice(nc);
    this._redrawPrompt();
  }

  _moveLeft() { if (this.cursor > 0) { this.cursor = this._prevChar(this.cursor); this._redrawPrompt(); } }
  _moveRight() { if (this.cursor < this.line.length) { this.cursor = this._nextChar(this.cursor); this._redrawPrompt(); } }

  _histPrev() {
    if (this.history.length === 0) return;
    if (this.histIdx === -1) this.histIdx = this.history.length - 1;
    else if (this.histIdx > 0) this.histIdx--;
    this.line = this.history[this.histIdx];
    this.cursor = this.line.length;
    this._redrawPrompt();
  }

  _histNext() {
    if (this.histIdx === -1) return;
    this.histIdx++;
    if (this.histIdx >= this.history.length) { this.histIdx = -1; this.line = ''; }
    else this.line = this.history[this.histIdx];
    this.cursor = this.line.length;
    this._redrawPrompt();
  }

  _pushHistory(line) {
    const t = line.trim();
    if (!t || t.startsWith('\\')) return;
    if (this.history[this.history.length - 1] === t) return;
    this.history.push(t);
    if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);
    this._saveHistory();
  }

  _cancelLine() {
    this.line = '';
    this.cursor = 0;
    if (this.pending) {
      this.pending = '';
      process.stdout.write('\r' + CLEAR_LINE + (this.pending ? '' : ''));
    }
    this._redrawPrompt();
  }

  _quit() {
    this._exiting = true;
    // 退出时统一关闭注册表内全部引擎，释放句柄与文件锁（dataDir 模式）。
    for (const engine of this._engines.values()) this._closeEngine(engine);
    this._engines.clear();
    process.stdout.write('\r' + CLEAR_LINE + SHOW_CURSOR + '\n');
    this._saveHistory();
    try { process.stdin.setRawMode(false); } catch (e) {}
    process.stdin.pause();
    process.exit(0);
  }

  _redrawPrompt() {
    // 批处理（非 TTY）模式下不重绘提示符：避免向被管道/日志消费的 stdout 泄漏
    // 清行序列、彩色提示符与光标回退等 ANSI 控制序列。
    if (this.batch) return;
    const prompt = this.pending ? `${GREEN}  ->${RESET} ` : `${GREEN}jsql>${RESET} `;
    const display = this.line.slice(0, this.cursor) + this.line.slice(this.cursor);
    process.stdout.write('\r' + CLEAR_LINE + prompt + display);
    const left = wswidth(prompt + this.line.slice(0, this.cursor));
    if (left > 0) process.stdout.write(`\x1b[${left}D`);
  }

  _clearScreen() {
    process.stdout.write(CLEAR_SCREEN + HOME);
    this._statusBar();
    process.stdout.write('\n');
    this._redrawPrompt();
  }

  _statusBar() {
    const mode = this.dataDir ? `data: ${this.dataDir}` : 'in-memory';
    const bar = `${BOLD}${GREEN} jsql-neo ${RESET}${GRAY}v${require('../package.json').version}${RESET}  |  db: ${CYAN}${this.dbName}${RESET}  |  ${GRAY}${mode}${RESET}  |  dialect: ${this.dialect}`;
    process.stdout.write('\x1b[7m' + bar + RESET + '\n');
  }

  /* ---------- completion ---------- */

  _complete() {
    const keywords = ['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
      'CREATE', 'TABLE', 'DROP', 'ALTER', 'ADD', 'COLUMN', 'PRIMARY', 'KEY', 'INDEX', 'AND', 'OR', 'NOT',
      'NULL', 'LIKE', 'ILIKE', 'IN', 'BETWEEN', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET',
      'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MIN',
      'MAX', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SHOW', 'USE', 'EXPLAIN', 'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END'];
    const lastWord = this.line.slice(0, this.cursor).match(/[A-Za-z_][A-Za-z0-9_]*$/);
    if (!lastWord) { process.stdout.write('\a'); return; }
    const w = lastWord[0];
    const rest = this.line.slice(this.cursor);
    const match = keywords.find((k) => k.startsWith(w.toUpperCase()));
    if (!match) { process.stdout.write('\a'); return; }
    this.line = this.line.slice(0, this.cursor - w.length) + match + rest;
    this.cursor += match.length - w.length;
    this._redrawPrompt();
  }

  /* ---------- execution ---------- */

  async _exec(sql) {
    const start = Date.now();
    try {
      const result = await executeSQL(this.engine, sql, { dialect: this.dialect, safety: false });
      const elapsed = Date.now() - start;
      this._showResult(result, elapsed);
    } catch (e) {
      this._batchFailed = true;
      this._err(e.message || String(e));
    }
  }

  _showResult(result, elapsed) {
    if (result == null) { this._out(`(no result) ${GRAY}${elapsed} ms${RESET}`); return; }
    if (Array.isArray(result)) {
      result.forEach((r) => this._showResult(r, elapsed));
      this._redrawPrompt();
      return;
    }
    if (result.ok === true && result.columns && result.type === 'select') {
      const maxW = (process.stdout.columns || 120) - 4;
      this._out(renderTable(result.columns, result.rows, maxW));
      const n = result.rows.length;
      this._out(`${n} row${n === 1 ? '' : 's'} in set ${GRAY}(${elapsed} ms)${RESET}`);
    } else if (result.ok === true && (result.affectedRows !== undefined || result.rows !== undefined)) {
      const n = result.affectedRows !== undefined ? result.affectedRows : (Array.isArray(result.rows) ? result.rows.length : 0);
      this._out(`${GREEN}Query OK${RESET}, ${n} row${n === 1 ? '' : 's'} affected ${GRAY}(${elapsed} ms)${RESET}`);
    } else if (result.ok === true && result.message) {
      this._out(GREEN + result.message + RESET);
    } else if (result.ok === true && result.rows && Array.isArray(result.rows)) {
      this._out(renderTable(result.columns || Object.keys(result.rows[0] || {}), result.rows, (process.stdout.columns || 120) - 4));
    } else {
      this._out(JSON.stringify(result, null, 2));
    }
  }

  _out(text) {
    if (this.batch) { console.log(text.replace(/\x1b\[[0-9;]*m/g, '')); return; }
    process.stdout.write('\r' + CLEAR_LINE + text + '\n');
    this._redrawPrompt();
  }

  _err(msg) {
    if (this.batch) { console.error(msg.replace(/\x1b\[[0-9;]*m/g, '')); return; }
    process.stdout.write('\r' + CLEAR_LINE + `${RED}ERROR ${RESET}${msg}\n`);
    this._redrawPrompt();
  }

  /* ---------- meta ---------- */

  _meta(line, batch) {
    const out = (t) => (batch ? console.log(String(t).replace(/\x1b\[[0-9;]*m/g, '')) : this._out(t));
    const [head, ...rest] = line.trim().split(/\s+/);
    const arg = rest.join(' ');
    switch (head.toLowerCase()) {
      case '\\q': case '\\quit': case '\\exit': case 'exit': case 'quit':
        if (batch) return 'quit';
        this._quit(); break;
      case '\\c': case '\\clear':
        if (!batch) this._clearScreen(); break;
      case '\\db': return out(`current database: ${CYAN}${this.dbName}${RESET}`);
      case '\\use': {
          if (!arg) { this._batchFailed = true; return this._err('usage: \\use <name>'); }
          // S14-14：先做库名越界校验，拒绝 `..` / 分隔符 / 绝对路径，再惰性开引擎。
          if (!this._safeDbName(arg)) return out(`invalid database name: ${arg}`);
          if (arg === this.dbName) return out(`switched to database: ${CYAN}${arg}${RESET}`);
          // 切换前关闭被替换的旧引擎：停定时器、释放 WAL 句柄与 .lock，并从注册表摘除，
          // 避免 Map 随 \use 无限累积、dataDir 模式句柄与锁文件残留。
          const prev = this.engine;
          this._engines.delete(this.dbName);
          this._closeEngine(prev);
        if (!this._engines.has(arg)) this._engines.set(arg, this._openEngine(arg));
        this.engine = this._engines.get(arg);
        this.dbName = arg;
        return out(`switched to database: ${CYAN}${arg}${RESET}`);
      }
      case '\\tables': {
        // audit16 J-02：复用 getTables() 的用户侧清单口径（已剔除内部迁移记账表 __meta__），
        // 不再把 _meta.tables / _tables 键名直接合并渲染给用户。
        let tables;
        if (typeof this.engine.getTables === 'function') {
          tables = this.engine.getTables();
        } else {
          const meta = this.engine._meta && this.engine._meta.tables ? Object.keys(this.engine._meta.tables) : [];
          const runtime = Object.keys(this.engine._tables || {});
          tables = [...new Set([...meta, ...runtime])].filter((t) => t !== '__meta__');
        }
        if (tables.length === 0) return out('(no tables)');
        return out(renderTable(['Table'], tables.map((t) => [t]), (process.stdout.columns || 120) - 4));
      }
      case '\\desc': {
        if (!arg) { this._batchFailed = true; return this._err('usage: \\desc <table>'); }
        const schema = this.engine.getTableSchema(arg);
        if (!schema) { this._batchFailed = true; return this._err(`table not found: ${arg}`); }
        return out(renderTable(['Field', 'Type'], Object.entries(schema || {}).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]), (process.stdout.columns || 120) - 4));
      }
      // 🎄 隐藏彩蛋：\noel / \xmas（不进 \help）
      case '\\noel': case '\\xmas': case '\\christmas':
        return out(require('./xmas').banner(!batch && !!process.stdout.isTTY));
      // 🎆 隐藏彩蛋：\new-year / \newyear（不进 \help）
      case '\\new-year': case '\\new_year': case '\\newyear':
        return out(require('./newyear').banner(!batch && !!process.stdout.isTTY));
      case '\\help': case '\\?':
        return out(renderTable(['Command', 'Description'], META_HELP, (process.stdout.columns || 120) - 4));
      default:
        this._batchFailed = true;
        // A23-S8-04：meta 解析失败与 SQL 执行失败同走错误流（批处理下 stderr），
        // 不再经 out() 进 stdout。
        return this._err(`unknown meta command: ${head} (try \\help)`);
    }
    return null;
  }
}

function createTUI(options) {
  return new TUIShell(options || {});
}

module.exports = { TUIShell, createTUI, renderTable, wswidth, pad };