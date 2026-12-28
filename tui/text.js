// Styled text for the terminal. A styled string holds SGR codes; every function
// here counts columns on screen, not characters in the string.

const plain = 'NO_COLOR' in process.env && process.env.NO_COLOR !== '';
const sgr = (on, off, color) => s => (plain && color ? String(s) : `\x1b[${on}m${s}\x1b[${off}m`);
// The 16 standard colors, so the app follows the terminal's own theme.
export const bold = sgr(1, 22), dim = sgr(90, 39, true), under = sgr(4, 24);
export const red = sgr(31, 39, true), green = sgr(32, 39, true), yellow = sgr(33, 39, true), blue = sgr(34, 39, true);

// Program text may hold anything, including escape codes. Never pass those on.
export const clean = s => String(s).replace(/\t/g, '  ').replace(/[\x00-\x1f\x7f-\x9f]/g, '·');

const SGR = /\x1b\[[\d;]*m/y;
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}|[\u{20000}-\u{3fffd}]/u;
const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;
export const charWidth = ch => (ch < '\u0300' ? 1 : ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1);

function* cells(s) {
  for (let i = 0; i < s.length;) {
    SGR.lastIndex = i;
    const code = SGR.exec(s)?.[0];
    if (code) { yield [code, -1]; i += code.length; continue; }
    const ch = String.fromCodePoint(s.codePointAt(i));
    yield [ch, charWidth(ch)];
    i += ch.length;
  }
}
export const width = s => { let n = 0; for (const [, w] of cells(s)) if (w > 0) n += w; return n; };

// Exactly `cols` columns, starting `from` columns into the text.
export function fit(s, cols, from = 0) {
  let out = '', at = 0, used = 0, styled = false;
  for (const [ch, w] of cells(s)) {
    if (w < 0) { out += ch; styled = true; continue; }
    if (at + w > from + cols) break;
    if (at >= from) { out += ch; used += w; } else if (at + w > from) { out += ' '; used++; }
    at += w;
  }
  return out + (styled ? '\x1b[0m' : '') + ' '.repeat(Math.max(0, cols - used));
}
// Breaks at spaces. Style single words only: a style does not carry over a break.
export function wrap(s, cols, indent = '') {
  const lines = [];
  let line = '';
  for (const word of s.split(' ')) {
    if (line && width(line) + 1 + width(word) > cols) { lines.push(line); line = indent + word; } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}
