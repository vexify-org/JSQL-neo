'use strict';

// Helper process for the cross-process test.
const { open } = require('..');

const [file, mode] = process.argv.slice(2);
const m = open(file);

if (mode === 'read') {
  const v = new Float64Array(m.get('a'))[0];
  m.close();
  console.log(v);
  process.exit(v === 42 ? 0 : 1);
}

if (mode === 'write') {
  const n = 1 << 16;
  const view = new Float64Array(m.alloc('b', n * 8));
  for (let i = 0; i < n; i++) view[i] = i;
  m.close();
  process.exit(0);
}

console.error('unknown mode: ' + mode);
process.exit(2);
