'use strict';

// 🎆 元旦彩蛋（2026-12-30）：CLI / TUI / SQL 共用，故意不写进 --help。

const MESSAGE = '🎆 Happy New Year 2027! 元旦快乐';

const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const MAGENTA = '\x1b[35m';
const RESET = '\x1b[0m';

const INNER = 46;
const TITLE = 'HAPPY NEW YEAR 2027';
const SQL_LINES = [
  'DELETE FROM calendar WHERE year = 2026;',
  'INSERT INTO calendar (year) VALUES (2027);',
  'COMMIT;',
];

function center(s) {
  const left = Math.max(0, Math.floor((INNER - s.length) / 2));
  return ' '.repeat(left) + s;
}

// color=true 时给框线/标题/SQL 上色；非 TTY 传 false，避免管道里混入转义序列。
function banner(color) {
  const top = '╔' + '═'.repeat(INNER + 2) + '╗';
  const bot = '╚' + '═'.repeat(INNER + 2) + '╝';
  const lines = [''];
  if (!color) {
    lines.push('   ' + top);
    lines.push('   ║ ' + center(TITLE).padEnd(INNER) + ' ║');
    lines.push('   ║ ' + ' '.repeat(INNER) + ' ║');
    for (const s of SQL_LINES) lines.push('   ║ ' + s.padEnd(INNER) + ' ║');
    lines.push('   ║ ' + ' '.repeat(INNER) + ' ║');
    lines.push('   ' + bot);
    lines.push('');
    lines.push('   ' + MESSAGE);
    lines.push('   from JSQL-NEO with ❤   ·   psst: 试试 SELECT new_year();');
    lines.push('');
    return lines.join('\n');
  }
  lines.push('   ' + CYAN + top + RESET);
  lines.push('   ' + CYAN + '║ ' + RESET + YELLOW + center(TITLE).padEnd(INNER) + RESET + CYAN + ' ║' + RESET);
  lines.push('   ' + CYAN + '║ ' + ' '.repeat(INNER) + ' ║' + RESET);
  for (const s of SQL_LINES) {
    lines.push('   ' + CYAN + '║ ' + RESET + GREEN + s.padEnd(INNER) + RESET + CYAN + ' ║' + RESET);
  }
  lines.push('   ' + CYAN + '║ ' + ' '.repeat(INNER) + ' ║' + RESET);
  lines.push('   ' + CYAN + bot + RESET);
  lines.push('');
  lines.push('   ' + MAGENTA + MESSAGE + RESET);
  lines.push('   from JSQL-NEO with ❤   ·   psst: 试试 SELECT new_year();');
  lines.push('');
  return lines.join('\n');
}

module.exports = { MESSAGE, SQL_LINES, banner };
