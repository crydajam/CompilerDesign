import test from 'node:test';
import assert from 'node:assert/strict';
import { Diagnostics } from '../src/diagnostics.js';
import { lex } from '../src/lexer.js';
import { frontend } from '../src/compiler.js';
import { interpret } from '../src/interp.js';
import { errorsOf, inMain, irOf, warningsOf } from './helpers.js';

const tokens = source => {
  const diagnostics = new Diagnostics(source);
  return { list: lex(source, diagnostics).slice(0, -1), errors: diagnostics.items.map(d => d.message) };
};

test('lexer: the longest operator wins', () => {
  assert.deepEqual(tokens('a<<=b<<c<=d<e').list.map(t => t.type), ['ident', '<<=', 'ident', '<<', 'ident', '<=', 'ident', '<', 'ident']);
});
test('lexer: literals', () => {
  assert.deepEqual(tokens("42 0xffffffff 2.5 1e3 'a' '\\n' \"x\\ty\"").list.map(t => t.value), [42, -1, 2.5, 1000, 97, 10, 'x\ty']);
});
test('lexer: comments vanish but still count lines', () => {
  const { list } = tokens('// one\n/* two\nthree */ x');
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].span.line, list[0].span.col], [3, 10]);
});
test('lexer: errors', () => {
  for (const [source, message] of [
    ['@', /unexpected character '@'/], ['12ab', /invalid number '12ab'/], ['"abc', /string is never closed/], ['/* x', /block comment is never closed/],
    ["''", /exactly one character/], ['"\\q"', /unknown escape/], ['2147483649', /does not fit in 32 bits/], ['0x123456789', /1 to 8 digits/],
  ]) assert.match(tokens(source).errors.join('\n'), message, source);
});

// Fully parenthesised text of an expression.
const show = e => (e.kind === 'Binary' ? `(${show(e.left)}${e.op}${show(e.right)})` : e.kind === 'Unary' ? `(${e.op}${show(e.operand)})`
  : e.kind === 'Index' ? `${show(e.array)}[${show(e.index)}]` : e.kind === 'Var' ? e.name : String(e.value));
const parsed = text => show(frontend(inMain(`let x = ${text};`)).ast.functions[0].body.body[0].init);

test('parser: precedence and associativity', () => {
  assert.equal(parsed('a + b * c'), '(a+(b*c))');
  assert.equal(parsed('a - b - c'), '((a-b)-c)');
  assert.equal(parsed('a || b && c == d'), '(a||(b&&(c==d)))');
  assert.equal(parsed('a | b ^ c & d'), '(a|(b^(c&d)))');
  assert.equal(parsed('a << b + c < d'), '((a<<(b+c))<d)');
  assert.equal(parsed('-a[1] * !b'), '((-a[1])*(!b))');
  assert.equal(parsed('(a + b) * c'), '((a+b)*c)');
});
test('parser: -2147483648 is a literal, 2147483648 is not', () => {
  assert.equal(interpret(irOf(inMain('print(-2147483648);'))).output, '-2147483648\n');
  assert.match(errorsOf(inMain('print(2147483648);'))[0], /does not fit/);
});
test('parser: recovers and reports several errors in one run', () => {
  const errors = errorsOf('fn main() {\n  let x = ;\n  let y = 1\n  let z = 2;\n  z + 1;\n}\nfn f( {\n}\nfn g() { 3 = 4; }');
  assert.equal(errors.length, 5);
  assert.match(errors[0], /expected an expression/);
  assert.match(errors[1], /expected ';'/);
  assert.match(errors[2], /no effect/);
  assert.match(errors[3], /expected a name for the parameter/);
  assert.match(errors[4], /cannot assign/);
});
test('parser: other errors', () => {
  for (const [source, message] of [
    ['let x = 1;', /expected a function/], [inMain('let x;'), /needs an initial value/], [inMain('if (a = 1) {}'), /'=' assigns/],
    [inMain('let x: string = 1;'), /expected a type/], ['fn main() {', /expected '}'/],
  ]) assert.match(errorsOf(source).join('\n'), message, source);
});

test('checker: errors', () => {
  for (const [body, message] of [
    ['print(x);', /'x' is not defined/], ['let a = 1; let a = 2; print(a);', /already declared/], ['const c = 1; c = 2; print(c);', /cannot assign to constant/],
    ['let a: int = 1.5; print(a);', /should be int, but this is float/], ['if (1) {}', /condition should be bool/], ['break;', /only works inside a loop/],
    ['print(1 + true);', /cannot combine int and bool/], ['print(1.5 % 2.0);', /works on int only/], ['print(!1);', /needs a bool/], ['print(~1.5);', /needs an int/],
    ['print(-true);', /needs a number/], ['let a = 1; print(a[0]);', /cannot index/], ['print(new int[1]);', /cannot print/], ['let a = []; print(len(a));', /empty array/],
    ['let s = "x"; print(1);', /strings can only be used/], ['f(1);', /'f' is not defined/], ['print(sqrt());', /takes 1 argument, but got 0/],
    ['print(len(1));', /needs an array/], ['return 1;', /does not return a value/], ['print(float(true));', /cannot convert bool to float/],
    ['let a = new int[1.5]; print(len(a));', /array size should be int/], ['let v = main(); print(v);', /returns nothing/],
  ]) assert.match(errorsOf(inMain(body)).join('\n'), message, body);
});
test('checker: function-level errors', () => {
  const main = 'fn main() {}\n';
  for (const [source, message] of [
    ['fn f() {}', /needs a 'main' function/], ['fn main(a: int) { print(a); }', /takes no parameters/], [main + main, /already defined/],
    [main + 'fn len() {}', /built-in/], [main + 'fn f(): int { }', /without returning int/], [main + 'fn f(): int { while (true) { break; } }', /without returning/],
    [main + 'fn f(): int { return; }', /must return int/], [main + 'fn f(a: int) { f(true); print(a); }', /argument 'a' should be int/],
    [main + 'fn f(a: int, b: int, c: int, d: int, e: int, f: int, g: int, h: int, i: int) {}', /at most 8/],
  ]) assert.match(errorsOf(source).join('\n'), message, source);
});
test('checker: what is accepted', () => {
  assert.deepEqual(errorsOf('fn main() { print(f()); }\nfn f(): int { while (true) { } }'), []);
  assert.equal(interpret(irOf(inMain('let x: float = 1; let a = [1, 2.5]; print(x, a[0], 1 / 2.0); let y = 1; { let y = y + 1; print(y); } print(y);'))).output, '1.0 1.0 0.5\n2\n1\n');
});
test('checker: warnings and suggestions', () => {
  assert.match(warningsOf(inMain('let x = 1;'))[0], /never read/);
  assert.deepEqual(warningsOf(inMain('let _x = 1;')), []);
  assert.match(warningsOf(inMain('return; print(1);'))[0], /can never run/);
  assert.match(frontend(inMain('let total = 1; print(totl);')).diagnostics.items[0].hint, /did you mean 'total'/);
});
