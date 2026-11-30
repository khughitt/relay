// @ts-check
import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';

/** @typedef {{rgb: string, xterm: number, aliases: string[]}} HarnessStyle */
/** @type {Map<string, HarnessStyle> | undefined} */
let colors;

function palette() {
  if (colors) return colors;
  const data = parse(readFileSync(new URL('../../tools/palette.toml', import.meta.url), 'utf8'));
  if (data.version !== 1) throw new Error(`unsupported HQ palette version ${data.version}`);
  colors = new Map();
  for (const [name, entry] of Object.entries(/** @type {Record<string, HarnessStyle>} */ (data.harness))) {
    for (const alias of [name, ...entry.aliases]) colors.set(alias, entry);
  }
  return colors;
}

/** @param {string} text @param {string} harness @param {boolean} color */
export function paintHarness(text, harness, color) {
  if (!color) return text;
  const entry = palette().get(harness);
  if (!entry) return text;
  const direct = ['24bit', 'truecolor'].includes(process.env.COLORTERM ?? '');
  const escape = direct ? '38;2;' + entry.rgb.slice(1).match(/../g)?.map(n => parseInt(n, 16)).join(';')
    : `38;5;${entry.xterm}`;
  return `\x1b[${escape}m${text}\x1b[0m`;
}

/** @param {string} text */
function cells(text) {
  let total = 0;
  for (const char of text) {
    if (/\p{Mark}|\p{Cf}/u.test(char)) continue;
    total += /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\uFF01-\uFF60]|\p{Extended_Pictographic}/u.test(char) ? 2 : 1;
  }
  return total;
}

/** @param {string} text @param {number} width */
function continuation(text, width) {
  const rows = [];
  let line = '    ';
  for (const word of text.split(/\s+/)) {
    if (line.trim() && cells(line + ' ' + word) > width) {
      rows.push(line);
      line = '    ';
    }
    line += line.trim() ? ' ' + word : word;
  }
  rows.push(line.trimEnd());
  return rows;
}

/**
 * @param {{text: string, label: string, harness?: string}[][]} records
 * @param {{width?: number, color?: boolean}} options
 */
export function presentRows(records, { width = 100, color = false } = {}) {
  if (!records.length) return '';
  const sizes = records[0].map((_, i) => Math.max(...records.map(row => cells(row[i].text))));
  const wide = sizes.reduce((sum, size) => sum + size, sizes.length - 1) <= width;
  /** @param {{text: string, harness?: string}} cell */
  const paint = cell => cell.harness ? paintHarness(cell.text, cell.harness, color) : cell.text;
  const lines = [];
  for (const row of records) {
    if (wide) {
      lines.push(row.map((cell, i) => paint(cell) + ' '.repeat(i < row.length - 1 ? sizes[i] - cells(cell.text) : 0))
        .join(' ').trimEnd());
      continue;
    }
    lines.push(paint(row[0]));
    for (const cell of row.slice(1)) {
      if (!cell.text) continue;
      const label = `  ${cell.label}:`;
      if (cells(label) + 1 + cells(cell.text) <= width) lines.push(`${label} ${paint(cell)}`);
      else lines.push(label, ...(cell.harness ? ['    ' + paint(cell)] : continuation(cell.text, width)));
    }
  }
  return lines.join('\n') + '\n';
}
