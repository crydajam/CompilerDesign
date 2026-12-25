// Stage 2. Tokens -> abstract syntax tree.
// Recursive descent for statements, precedence climbing for expressions. On an
// error the parser skips to the next statement, so one run reports many errors.

import { joinSpan } from './diagnostics.js';

export const PRECEDENCE = {
  '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5,
  '==': 6, '!=': 6, '<': 7, '<=': 7, '>': 7, '>=': 7,
  '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10,
};
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
const TYPE_NAMES = new Set(['int', 'float', 'bool']);
const STATEMENT_START = new Set(['let', 'const', 'if', 'while', 'for', 'break', 'continue', 'return', 'fn', '}', 'eof']);

class ParseError extends Error {}
const MAX_NESTING = 200; // reported as an error, well before the call stack runs out

export function parse(tokens, diags) {
  let p = 0, depth = 0;
  const peek = (n = 0) => tokens[Math.min(p + n, tokens.length - 1)];
  const at = type => peek().type === type;
  const next = () => tokens[p < tokens.length - 1 ? p++ : p];
  const accept = type => (at(type) ? next() : null);
  const prev = () => tokens[Math.max(0, p - 1)];
  const describe = t => (t.type === 'eof' ? 'end of file' : `'${t.text}'`);

  function fail(message, span = peek().span, hint) {
    diags.error('parser', message, span, hint);
    throw new ParseError(message);
  }
  function expect(type, context) {
    if (at(type)) return next();
    const name = type === 'ident' ? 'a name' : `'${type}'`;
    if (type === ';') {
      const end = prev().span;
      const width = end.end - end.start;
      fail(`expected ';' ${context}`, { start: end.end, end: end.end + 1, line: end.line, col: end.col + width });
    }
    fail(`expected ${name} ${context}, found ${describe(peek())}`);
  }
  const node = (kind, start, fields) => ({ kind, ...fields, span: joinSpan(start, prev().span) });

  // Runs one level of nested syntax.
  function nested(body) {
    if (depth >= MAX_NESTING) fail('this is nested too deeply', undefined, `the limit is ${MAX_NESTING} levels`);
    depth++;
    try { return body(); } finally { depth--; }
  }

  // program = function*
  const functions = [];
  while (!at('eof')) {
    try {
      if (!at('fn')) fail(`expected a function, found ${describe(peek())}`, undefined, "top-level code goes inside 'fn main() { ... }'");
      functions.push(parseFunction());
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      next();
      while (!at('fn') && !at('eof')) next();
    }
  }
  return { kind: 'Program', functions, span: { start: 0, end: peek().span.end, line: 1, col: 1 } };

  // function = 'fn' name '(' params ')' [':' type] block
  function parseFunction() {
    const start = expect('fn', '').span;
    const name = expect('ident', "after 'fn'");
    expect('(', 'before the parameters');
    const params = [];
    while (!at(')')) {
      const id = expect('ident', 'for the parameter');
      expect(':', 'and a type after the parameter name');
      params.push(node('Param', id.span, { name: id.value, type: parseType() }));
      if (!accept(',')) break;
    }
    expect(')', 'after the parameters');
    const ret = accept(':') ? parseType() : 'void';
    const header = joinSpan(start, prev().span);
    const body = parseBlock();
    return { kind: 'Function', name: name.value, nameSpan: name.span, params, ret, body, header, span: joinSpan(start, prev().span) };
  }

  // type = ('int' | 'float' | 'bool') '[]'*
  function parseType() {
    if (!TYPE_NAMES.has(peek().type)) fail(`expected a type, found ${describe(peek())}`, undefined, 'types are int, float, bool, and arrays such as int[]');
    let type = next().type;
    while (at('[') && peek(1).type === ']') { next(); next(); type += '[]'; }
    return type;
  }

  function parseBlock() {
    const start = expect('{', 'to open the block').span;
    const body = [];
    while (!at('}') && !at('eof')) {
      const before = p;
      try {
        body.push(parseStatement());
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        // Panic mode: resynchronise after ';' or before a statement keyword.
        if (p === before) next();
        while (prev().type !== ';' && !STATEMENT_START.has(peek().type)) next();
        if (at('fn')) throw e;
      }
    }
    expect('}', 'to close the block');
    return node('Block', start, { body });
  }

  function parseStatement() { return nested(parseStatementHere); }
  function parseStatementHere() {
    const start = peek().span;
    switch (peek().type) {
      case '{': return parseBlock();
      case 'let': case 'const': {
        const s = parseDeclaration();
        expect(';', 'after the declaration');
        return s;
      }
      case 'if': {
        next();
        const cond = parseCondition('if');
        const then = parseBlock();
        let otherwise = null;
        if (accept('else')) otherwise = at('if') ? parseStatement() : parseBlock();
        return node('If', start, { cond, then, otherwise });
      }
      case 'while': {
        next();
        const cond = parseCondition('while');
        return node('While', start, { cond, body: parseBlock() });
      }
      case 'for': {
        next();
        expect('(', "after 'for'");
        const init = at(';') ? null : at('let') ? parseDeclaration() : parseSimple();
        expect(';', "after the 'for' initialiser");
        const cond = at(';') ? null : parseExpr();
        expect(';', "after the 'for' condition");
        const step = at(')') ? null : parseSimple();
        expect(')', "after the 'for' header");
        return node('For', start, { init, cond, step, body: parseBlock() });
      }
      case 'break': case 'continue': {
        const kind = next().type === 'break' ? 'Break' : 'Continue';
        expect(';', `after '${kind.toLowerCase()}'`);
        return node(kind, start, {});
      }
      case 'return': {
        next();
        const value = at(';') ? null : parseExpr();
        expect(';', "after 'return'");
        return node('Return', start, { value });
      }
      default: {
        const s = parseSimple();
        expect(';', 'after the statement');
        return s;
      }
    }
  }

  function parseCondition(word) {
    expect('(', `after '${word}'`);
    const cond = parseExpr();
    if (at('=')) fail("'=' assigns; it cannot be used as a condition", undefined, "use '==' to compare");
    expect(')', 'after the condition');
    return cond;
  }

  function parseDeclaration() {
    const start = peek().span;
    const constant = next().type === 'const';
    const name = expect('ident', `after '${constant ? 'const' : 'let'}'`);
    const declared = accept(':') ? parseType() : null;
    if (!at('=')) fail(`variable '${name.value}' needs an initial value`, name.span, `write '${name.value} = ...'`);
    next();
    return node('Let', start, { name: name.value, nameSpan: name.span, constant, declared, init: parseExpr() });
  }

  // An assignment, x++ / x--, or a call used for its effect.
  function parseSimple() {
    const start = peek().span;
    const target = parseExpr();
    if (at('++') || at('--')) {
      const op = next().type[0];
      const value = { kind: 'Int', value: 1, span: prev().span };
      return node('Assign', start, { target: checkTarget(target), op, value });
    }
    if (ASSIGN_OPS.has(peek().type)) {
      const op = next().type.slice(0, -1) || null;
      return node('Assign', start, { target: checkTarget(target), op, value: parseExpr() });
    }
    if (target.kind !== 'Call') fail('this expression has no effect', target.span, 'only calls and assignments can stand alone as statements');
    return node('ExprStmt', start, { expr: target });
  }
  function checkTarget(t) {
    if (t.kind !== 'Var' && t.kind !== 'Index') fail('cannot assign to this expression', t.span);
    return t;
  }

  function parseExpr(minPrec = 1) {
    let left = parseUnary();
    for (;;) {
      const prec = PRECEDENCE[peek().type];
      if (!prec || prec < minPrec) return left;
      const op = next().type;
      const right = parseExpr(prec + 1); // +1 makes every operator left-associative
      left = { kind: 'Binary', op, left, right, span: joinSpan(left.span, right.span) };
    }
  }

  function parseUnary() { return nested(parseUnaryHere); }
  function parseUnaryHere() {
    const t = peek();
    if (t.type === '-' && peek(1).minOnly) {
      next(); next();
      return node('Int', t.span, { value: -2147483648 });
    }
    if (t.type === '-' || t.type === '!' || t.type === '~') {
      next();
      const operand = parseUnary();
      return node('Unary', t.span, { op: t.type, operand });
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let e = parsePrimary();
    while (at('[')) {
      next();
      const index = parseExpr();
      expect(']', 'after the index');
      e = node('Index', e.span, { array: e, index });
    }
    return e;
  }

  function parseArgs(close) {
    const args = [];
    while (!at(close)) {
      args.push(parseExpr());
      if (!accept(',')) break;
    }
    expect(close, 'after the list');
    return args;
  }

  function parsePrimary() {
    const t = peek();
    switch (t.type) {
      case 'int-literal':
        if (t.minOnly) fail('integer literal does not fit in 32 bits');
        next();
        return node('Int', t.span, { value: t.value });
      case 'float-literal': next(); return node('Float', t.span, { value: t.value });
      case 'string': next(); return node('String', t.span, { value: t.value });
      case 'true': case 'false': next(); return node('Bool', t.span, { value: t.type === 'true' });
      case '(': {
        next();
        const e = parseExpr();
        expect(')', "to match '('");
        return { ...e, span: joinSpan(t.span, prev().span) };
      }
      case '[': next(); return node('ArrayLit', t.span, { elements: parseArgs(']') });
      case 'new': {
        next();
        const elem = parseType();
        expect('[', 'and a size after the element type');
        const size = parseExpr();
        expect(']', 'after the array size');
        return node('NewArray', t.span, { elem, size });
      }
      case 'int': case 'float': {
        next();
        expect('(', `to convert a value to ${t.type}`);
        const operand = parseExpr();
        expect(')', 'after the value to convert');
        return node('Cast', t.span, { to: t.type, operand });
      }
      case 'ident':
        next();
        if (!accept('(')) return node('Var', t.span, { name: t.value });
        return node('Call', t.span, { name: t.value, nameSpan: t.span, args: parseArgs(')') });
      default: fail(`expected an expression, found ${describe(t)}`);
    }
  }
}
