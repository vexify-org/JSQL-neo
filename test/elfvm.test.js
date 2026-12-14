'use strict';
/**
 * ELF 字节码引擎（Cranelift JIT）回归测试。
 *
 * 测试自带一个最小 ELF64 生成器：容器格式与 nativesrc/jsql-neo-native/src/elfvm/elf.rs
 * 一致，所以这里同时验证了「自描述容器 → mmap → 原生执行」整条链路。
 * 没有原生二进制时（纯 JS 环境）整组跳过，与 readelf 类测试同策略。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const elfvm = require('../lib/elfvm');

const AVAILABLE = elfvm.available();

const CODE_OFFSET = 0x88;

function buildElf(code, entry = 0) {
  const buf = Buffer.alloc(CODE_OFFSET + code.length);
  buf.write('\x7fELF', 0, 'binary');
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // little-endian
  buf[6] = 1; // EV_CURRENT
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(0xe1f0, 18); // 自定义 machine
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(0n, 24);
  buf.writeBigUInt64LE(64n, 32); // e_phoff
  buf.writeUInt16LE(64, 52); // e_ehsize
  buf.writeUInt16LE(56, 54); // e_phentsize
  buf.writeUInt16LE(1, 56); // e_phnum
  // Phdr：PT_LOAD 覆盖整个文件
  buf.writeUInt32LE(1, 64);
  buf.writeUInt32LE(5, 68); // R|X
  buf.writeBigUInt64LE(0n, 72);
  buf.writeBigUInt64LE(0x400000n, 80);
  buf.writeBigUInt64LE(0x400000n, 88);
  buf.writeBigUInt64LE(BigInt(buf.length), 96);
  buf.writeBigUInt64LE(BigInt(buf.length), 104);
  buf.writeBigUInt64LE(0x1000n, 112);
  // 载荷头
  buf.write('ELFV', 0x78, 'binary');
  buf.writeUInt16LE(1, 0x7c);
  buf.writeUInt16LE(0, 0x7e);
  buf.writeUInt32LE(code.length, 0x80);
  buf.writeUInt32LE(entry, 0x84);
  code.copy(buf, CODE_OFFSET);
  return buf;
}

/** 极简汇编器：只需要固定长度的指令 + 标签回填。 */
class Asm {
  constructor() {
    this.bytes = [];
    this.labels = new Map();
    this.fixups = [];
  }
  label(name) { this.labels.set(name, this.bytes.length); return this; }
  op(code) { this.bytes.push(code); return this; }
  push(v) {
    this.bytes.push(0x01);
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(BigInt(v));
    for (const x of b) this.bytes.push(x);
    return this;
  }
  load(i) { this.bytes.push(0x20, i & 0xff, (i >>> 8) & 0xff); return this; }
  store(i) { this.bytes.push(0x21, i & 0xff, (i >>> 8) & 0xff); return this; }
  jmp(l) { this.bytes.push(0x10); this._fix(l); return this; }
  jz(l) { this.bytes.push(0x11); this._fix(l); return this; }
  jnz(l) { this.bytes.push(0x12); this._fix(l); return this; }
  call(l, argc) { this.bytes.push(0x13); this._fix(l); this.bytes.push(argc); return this; }
  _fix(l) {
    this.fixups.push({ at: this.bytes.length, label: l });
    this.bytes.push(0, 0, 0, 0);
  }
  finish() {
    const buf = Buffer.from(this.bytes);
    for (const f of this.fixups) {
      const target = this.labels.get(f.label);
      if (target === undefined) throw new Error(`unknown label ${f.label}`);
      buf.writeUInt32LE(target, f.at);
    }
    return buf;
  }
}

function tmpElf(tag, code, entry = 0) {
  const n = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const file = path.join(os.tmpdir(), `elfvm-${tag}-${n}.elf`);
  fs.writeFileSync(file, buildElf(code, entry));
  return file;
}

function fibCode(n) {
  const a = new Asm();
  a.jmp('main');
  a.label('fib');
  a.load(0).push(2).op(0x0b).jz('rec');
  a.load(0).op(0x14);
  a.label('rec');
  a.load(0).push(1).op(0x05).call('fib', 1);
  a.load(0).push(2).op(0x05).call('fib', 1);
  a.op(0x04).op(0x14);
  a.label('main');
  a.push(n).call('fib', 1).op(0x00);
  return a.finish();
}

function sumLoop(iters) {
  const a = new Asm();
  a.push(0).store(0);
  a.push(0).store(1);
  a.label('loop');
  a.load(1).push(iters).op(0x0b).jz('end');
  a.load(0).load(1).op(0x04).store(0);
  a.load(1).push(1).op(0x04).store(1);
  a.jmp('loop');
  a.label('end');
  a.load(0).op(0x00);
  return a.finish();
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('JIT 执行算术', () => {
  const a = new Asm();
  a.push(2).push(3).push(4).op(0x06).op(0x04).op(0x00);
  const file = tmpElf('arith', a.finish());
  try {
    assert.strictEqual(elfvm.run(file), 14n);
  } finally { fs.unlinkSync(file); }
});

test('JIT 递归 fib(15) = 610', () => {
  const file = tmpElf('fib', fibCode(15));
  try {
    assert.strictEqual(elfvm.run(file), 610n);
    assert.strictEqual(elfvm.runInterp(file), 610n);
  } finally { fs.unlinkSync(file); }
});

test('JIT 与解释器在循环上一致', () => {
  const file = tmpElf('loop', sumLoop(1000));
  try {
    assert.strictEqual(elfvm.run(file), 499500n);
    assert.strictEqual(elfvm.runInterp(file), 499500n);
  } finally { fs.unlinkSync(file); }
});

test('除零：JIT 抛错而不是让进程崩', () => {
  const a = new Asm();
  a.push(1).push(0).op(0x07).op(0x00);
  const file = tmpElf('div0', a.finish());
  try {
    assert.throws(() => elfvm.run(file), /divide by zero/);
    assert.throws(() => elfvm.runInterp(file), /divide by zero/);
  } finally { fs.unlinkSync(file); }
});

test('拒绝损坏的 ELF 与越界字节码', () => {
  const a = new Asm();
  a.push(1).op(0x00);
  const bad = buildElf(a.finish());
  bad[0] = 0;
  const file = path.join(os.tmpdir(), `elfvm-bad-${process.pid}.elf`);
  fs.writeFileSync(file, bad);
  try {
    assert.throws(() => elfvm.run(file), /ELF/);
  } finally { fs.unlinkSync(file); }

  const a2 = new Asm();
  a2.op(0xff).op(0x00);
  const f2 = tmpElf('op', a2.finish());
  try {
    assert.throws(() => elfvm.run(f2), /unknown opcode/);
  } finally { fs.unlinkSync(f2); }

  const f3 = tmpElf('entry', fibCode(3), 9999);
  try {
    assert.throws(() => elfvm.run(f3), /entry/);
  } finally { fs.unlinkSync(f3); }
});

if (!AVAILABLE) {
  console.log('elfvm: 原生二进制不含 ELF 引擎，跳过 JIT 测试');
  process.exit(0);
}

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`ok - ${t.name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${t.name}`);
    console.error(e && e.stack ? e.stack : e);
  }
}
console.log(`elfvm: ${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
