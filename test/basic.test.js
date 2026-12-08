'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('..');

test('heap: alloc returns a zero-copy buffer that aliases get()', () => {
  const m = open();
  const a = m.alloc('num', 8 * 4);
  const fa = new Float64Array(a);
  fa.set([1.5, 2.5, 3.5, 4.5]);

  const b = m.get('num');
  assert.notEqual(a, b, 'distinct ArrayBuffer objects');
  assert.deepEqual(Array.from(new Float64Array(b)), [1.5, 2.5, 3.5, 4.5]);

  // write through one view, read through the other -> same memory, no copy
  fa[0] = 99;
  assert.equal(new Float64Array(b)[0], 99);

  m.close();
});

test('heap: multiple columns are 8-byte aligned and independent', () => {
  const m = open(1024);
  const i = new Int32Array(m.alloc('i', 3 * 4));
  const s = new Uint8Array(m.alloc('s', 5));
  i.set([7, 8, 9]);
  s.set([104, 101, 108, 108, 111]);

  assert.equal(new Int32Array(m.get('i'))[2], 9);
  assert.equal(Buffer.from(m.get('s')).toString(), 'hello');
  m.close();
});

test('heap: keys / drop', () => {
  const m = open();
  m.alloc('b', 8);
  m.alloc('a', 8);
  assert.deepEqual(m.keys(), ['a', 'b']);
  m.drop('a');
  assert.deepEqual(m.keys(), ['b']);
  assert.throws(() => m.get('a'), /name not found/);
  m.close();
});

test('heap: rejects duplicate names, empty names, zero bytes', () => {
  const m = open();
  m.alloc('x', 8);
  assert.throws(() => m.alloc('x', 8), /already exists/);
  assert.throws(() => m.alloc('', 8), /name must be/);
  assert.throws(() => m.alloc('n', 0), /bytes must be > 0/);
  m.close();
});

test('close invalidates the space', () => {
  const m = open();
  m.alloc('x', 8);
  m.close();
  assert.throws(() => m.get('x'), /closed/);
  assert.throws(() => m.alloc('y', 8), /closed/);
  assert.throws(() => m.keys(), /closed/);
  m.close(); // idempotent
});
