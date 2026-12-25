// Stage 1. Characters -> tokens.
// A hand-written maximal-munch scanner: each token carries its exact source span.

export const KEYWORDS = new Set([
  'fn', 'let', 'const', 'if', 'else', 'while', 'for', 'break', 'continue', 'return',
  'true', 'false', 'new', 'int', 'float', 'bool',
]);

// Longest first, so '<<=' wins over '<<' and '<'.
const OPERATORS = [
  '<<=', '>>=',
  '&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '++', '--',
  '+', '-', '*', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~',
  '(', ')', '{', '}', '[', ']', ',', ';', ':',
];

const ESCAPES = { n: '\n', t: '\t', r: '\r', 0: '\0', '\\': '\\', '"': '"', "'": "'" };
const isDigit = c => c >= '0' && c <= '9';
const isIdentStart = c => /[A-Za-z_]/.test(c);
const isIdent = c => /[A-Za-z0-9_]/.test(c);

export function lex(source, diags) {
  const tokens = [];
  let pos = 0, line = 1, lineStart = 0;
  const here = () => ({ start: pos, end: pos, line, col: pos - lineStart + 1 });
  const push = (type, span, value) => {
    span.end = pos;
    tokens.push({ type, text: source.slice(span.start, pos), value, span });
  };
  const newline = () => { pos++; line++; lineStart = pos; };

  // Reads one possibly-escaped character of a string or char literal.
  const readChar = () => {
    if (source[pos] !== '\\') return source[pos++];
    const at = here();
    pos++;
    const e = source[pos++];
    at.end = pos;
    if (e in ESCAPES) return ESCAPES[e];
    diags.error('lexer', `unknown escape sequence '\\${e ?? ''}'`, at, 'valid escapes are \\n \\t \\r \\0 \\\\ \\" \\\'');
    return '';
  };

  while (pos < source.length) {
    const c = source[pos];
    if (c === '\n') { newline(); continue; }
    if (c === ' ' || c === '\t' || c === '\r') { pos++; continue; }

    if (source.startsWith('//', pos)) {
      while (pos < source.length && source[pos] !== '\n') pos++;
      continue;
    }
    if (source.startsWith('/*', pos)) {
      const span = here();
      pos += 2;
      while (pos < source.length && !source.startsWith('*/', pos)) source[pos] === '\n' ? newline() : pos++;
      if (pos >= source.length) {
        span.end = span.start + 2;
        diags.error('lexer', 'block comment is never closed', span, "add '*/'");
      } else pos += 2;
      continue;
    }

    const span = here();
    if (isDigit(c)) { lexNumber(span); continue; }
    if (isIdentStart(c)) {
      while (pos < source.length && isIdent(source[pos])) pos++;
      const text = source.slice(span.start, pos);
      push(KEYWORDS.has(text) ? text : 'ident', span, text);
      continue;
    }
    if (c === '"') {
      pos++;
      let value = '';
      while (pos < source.length && source[pos] !== '"' && source[pos] !== '\n') value += readChar();
      if (source[pos] === '"') pos++;
      else { span.end = pos; diags.error('lexer', 'string is never closed', { ...span }, 'add a closing "'); }
      push('string', span, value);
      continue;
    }
    if (c === "'") {
      pos++;
      const value = source[pos] === "'" || source[pos] === '\n' || pos >= source.length ? '' : readChar();
      if (source[pos] === "'" && value) pos++;
      else { span.end = pos; diags.error('lexer', 'a character literal holds exactly one character', { ...span }); }
      push('int-literal', span, value ? value.charCodeAt(0) : 0);
      continue;
    }
    const op = OPERATORS.find(o => source.startsWith(o, pos));
    if (op) { pos += op.length; push(op, span); continue; }

    pos++;
    span.end = pos;
    diags.error('lexer', `unexpected character '${c}'`, span);
  }
  push('eof', here());
  return tokens;

  function lexNumber(span) {
    if (/^0[xX]/.test(source.slice(pos, pos + 2))) {
      pos += 2;
      while (pos < source.length && /[0-9a-fA-F]/.test(source[pos])) pos++;
      const digits = source.slice(span.start + 2, pos);
      const value = parseInt(digits, 16);
      push('int-literal', span, value | 0);
      if (!digits || value > 0xffffffff) diags.error('lexer', 'hexadecimal literal must have 1 to 8 digits', span);
      return;
    }
    let isFloat = false;
    while (isDigit(source[pos])) pos++;
    if (source[pos] === '.' && isDigit(source[pos + 1] ?? '')) {
      isFloat = true;
      pos++;
      while (isDigit(source[pos])) pos++;
    }
    const exponent = /^[eE][+-]?[0-9]+/.exec(source.slice(pos, pos + 12));
    if (exponent) { isFloat = true; pos += exponent[0].length; }
    if (isIdentStart(source[pos] ?? '')) {
      while (isIdent(source[pos] ?? '')) pos++;
      span.end = pos;
      diags.error('lexer', `invalid number '${source.slice(span.start, pos)}'`, { ...span }, 'names cannot start with a digit');
      push('int-literal', span, 0);
      return;
    }
    const value = Number(source.slice(span.start, pos));
    if (isFloat) return push('float-literal', span, value);
    push('int-literal', span, value | 0);
    // 2147483648 only makes sense as the operand of unary minus; the parser checks that.
    if (value > 2147483648) diags.error('lexer', 'integer literal does not fit in 32 bits', span);
    else if (value === 2147483648) tokens.at(-1).minOnly = true;
  }
}
