'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// #489: mysql-only / ui / redis 三个常驻分支都要注册 SIGINT/SIGTERM 优雅关闭，
// 与多协议 serve 分支的关闭路径一致。用源码结构断言避免起子进程的 flakiness。
const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'jsql'), 'utf8');

assert.strictEqual((src.match(/process\.once\('SIGINT'/g) || []).length, 4,
  '应有 4 处 SIGINT 注册（multi-serve / mysql-only / ui / redis）');
assert.strictEqual((src.match(/process\.once\('SIGTERM'/g) || []).length, 4,
  '应有 4 处 SIGTERM 注册');

console.log('issue-489: PASS');
