'use strict';
/**
 * ELF 字节码引擎的 JS 入口。
 *
 * `.elf` 文件由 `PT_LOAD` 覆盖整段载荷，加载时 mmap 后把代码切片直接交给
 * 原生引擎：`run()` 走 Cranelift JIT（快，用于可信字节码），`runInterp()`
 * 走逐条解释器（全程边界检查，用于不可信输入或交叉验证）。
 *
 * 返回值为 BigInt（i64 精确）。
 *
 * @example
 * const { elfvm } = require('jsql-neo');
 * elfvm.run('./fib.elf');      // 832040n
 * elfvm.run('./fib.elf', 20);  // 入口声明形参时传实参
 * elfvm.runInterp('./fib.elf');
 */

const path = require('path');

const NATIVE_PATH = path.join(__dirname, '..', 'native', 'jsql-neo-native.node');

let native = null;
let loadError = null;
try {
  native = require(NATIVE_PATH);
} catch (e) {
  loadError = e;
}

function available() {
  return !!native && typeof native.elfvmRun === 'function';
}

function binding() {
  if (!native) {
    const err = new Error(
      `jsql-neo/elfvm: native module unavailable (${(loadError && (loadError.code || loadError.message)) || 'unknown'})`
    );
    err.code = 'NATIVE_UNAVAILABLE';
    throw err;
  }
  if (typeof native.elfvmRun !== 'function') {
    const err = new Error(
      'jsql-neo/elfvm: 当前原生二进制不含 ELF 引擎，请升级到 >=6.11.1-beta.1 或重新 npm run build:native'
    );
    err.code = 'ELFVM_UNAVAILABLE';
    throw err;
  }
  return native;
}

/**
 * 用 JIT 执行 ELF 文件，返回栈顶 i64（BigInt）。
 * @param {string} file .elf 路径
 * @param {number} [arg] 入口声明了一个形参时传入的实参（必须是安全整数）
 * @returns {BigInt}
 */
function run(file, arg) {
  return binding().elfvmRun(String(file), arg);
}

/**
 * 用解释器执行 ELF 文件（无 JIT 编译，适合不可信字节码）。
 * @param {string} file .elf 路径
 * @returns {BigInt}
 */
function runInterp(file) {
  return binding().elfvmRunInterp(String(file));
}

module.exports = { run, runInterp, available };
