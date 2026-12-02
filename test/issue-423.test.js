'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSQLFormat = require('../lib/jsql_format.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-423-'));

function makeValid(file) {
  const fmt = new JSQLFormat(file);
  fmt.writeTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } },
    [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], 'id');
  fmt._close();
}

function codeOf(fn) {
  try { fn(); } catch (e) { return e.code; }
  return undefined;
}

try {
  const f1 = path.join(dir, 'trunc.jsql');
  makeValid(f1);
  const buf = fs.readFileSync(f1);
  fs.writeFileSync(f1, buf.subarray(0, 60)); // 截断
  const c1 = codeOf(() => new JSQLFormat(f1).readTableSync('users'));
  assert(c1 && String(c1).startsWith('JSQL_'), `截断文件应有稳定存储错误码，实际 ${c1}`);

  const f2 = path.join(dir, 'magic.jsql');
  makeValid(f2);
  const b2 = fs.readFileSync(f2);
  b2.write('XXXX', 0, 'utf8'); // 破坏魔数
  fs.writeFileSync(f2, b2);
  const c2 = codeOf(() => new JSQLFormat(f2).readTableSync('users'));
  assert(c2 && String(c2).startsWith('JSQL_'), `魔数不符应有稳定存储错误码，实际 ${c2}`);

  const f3 = path.join(dir, 'corrupt.jsql');
  makeValid(f3);
  const b3 = fs.readFileSync(f3);
  // 翻转一个数据块字节，触发 sha256 完整性校验失败
  b3[4096 + 100] ^= 0xff;
  fs.writeFileSync(f3, b3);
  const c3 = codeOf(() => new JSQLFormat(f3).readTableSync('users'));
  assert(c3 && String(c3).startsWith('JSQL_'), `块损坏应有稳定存储错误码，实际 ${c3}`);

  console.log('issue-423: PASS', { c1, c2, c3 });
} catch (e) {
  console.error('issue-423: FAIL', e.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
