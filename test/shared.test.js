'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('..');

const child = path.join(__dirname, '..', 'fixtures', 'child.js');

function tmpfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memex-'));
  return path.join(dir, 'space.mem');
}

test('mmap: data survives close and reopen', () => {
  const file = tmpfile();
  const m = open(file, 1 << 20);
  const ab = m.alloc('greeting', 5);
  new Uint8Array(ab).set([104, 101, 108, 108, 111]);
  const big = new Float64Array(m.alloc('nums', 3 * 8));
  big.set([1.25, 2.5, 3.75]);
  m.close();

  const r = open(file);
  assert.deepEqual(r.keys(), ['greeting', 'nums']);
  assert.equal(Buffer.from(r.get('greeting')).toString(), 'hello');
  assert.deepEqual(Array.from(new Float64Array(r.get('nums'))), [1.25, 2.5, 3.75]);
  r.close();
});

test('mmap: opening a missing file without size is an error', () => {
  const file = tmpfile();
  assert.throws(() => open(file), /pass a size/);
});

test('mmap: two processes share the same memory', () => {
  const file = tmpfile();
  const m = open(file, 4 << 20);
  new Float64Array(m.alloc('a', 8))[0] = 42;

  // child reads what the parent wrote
  const read = spawnSync(process.execPath, [child, file, 'read'], { encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr || read.stdout);
  assert.equal(read.stdout.trim(), '42');

  // child writes a large region; parent sees it without reopening
  const write = spawnSync(process.execPath, [child, file, 'write'], { encoding: 'utf8' });
  assert.equal(write.status, 0, write.stderr || write.stdout);

  const n = 1 << 16;
  const view = new Float64Array(m.get('b'));
  assert.equal(view.length, n);
  assert.equal(view[0], 0);
  assert.equal(view[n - 1], n - 1);
  assert.equal(view[12345], 12345);

  m.close();
});
