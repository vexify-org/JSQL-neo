'use strict';

// 从源码编译 Rust crate，产出 memex.<platform>-<arch>.node。
// 需要本机安装 Rust 工具链（cargo）。
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const target = path.join(root, 'memex.' + process.platform + '-' + process.arch + '.node');

execFileSync('cargo', ['build', '--release'], { cwd: root, stdio: 'inherit' });

const lib =
  process.platform === 'win32'
    ? 'memex.dll'
    : process.platform === 'darwin'
      ? 'libmemex.dylib'
      : 'libmemex.so';

fs.copyFileSync(path.join(root, 'target', 'release', lib), target);
console.log('built', target);
