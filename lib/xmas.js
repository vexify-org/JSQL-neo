'use strict';

// 🎄 圣诞彩蛋（2026-12-25）：CLI / TUI / SQL / Web UI 共用，故意不写进 --help。

const MESSAGE = '🎄 Merry Christmas & Happy Holidays! 圣诞快乐';

const TREE_LINES = [
  '          ★          ',
  '         /_\\         ',
  '        /_*_\\        ',
  '       /_*_*_\\       ',
  '      /_*_*_*_\\      ',
  '     /_*_*_*_*_\\     ',
  '         | |         ',
  '        _|_|_        ',
];

const G = '\x1b[32m';      // 树冠绿
const Y = '\x1b[33m';      // 星星黄
const R = '\x1b[31m';      // 彩灯红
const B = '\x1b[38;5;130m'; // 树干棕
const RESET = '\x1b[0m';

// color=true 时给树冠/星星/彩灯/树干上色；非 TTY 传 false，避免管道里混入转义序列。
function tree(color) {
  if (!color) return TREE_LINES.join('\n');
  return TREE_LINES.map((line, i) => {
    if (i === 0) return Y + line + RESET;
    if (i >= TREE_LINES.length - 2) return B + line + RESET;
    return G + line.replace(/\*/g, R + '*' + G) + RESET;
  }).join('\n');
}

function banner(color) {
  return [
    '',
    tree(color),
    '',
    '  ' + MESSAGE,
    '  from JSQL-NEO with ❤   ·   psst: 试试 SELECT xmas();',
    '',
  ].join('\n');
}

module.exports = { MESSAGE, TREE_LINES, tree, banner };
