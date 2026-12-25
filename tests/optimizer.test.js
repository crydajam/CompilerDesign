import test from 'node:test';
import assert from 'node:assert/strict';
import { showFn } from '../src/ir.js';
import { buildSSA, destroySSA, sequentialize, verify } from '../src/ssa.js';
import { PASSES } from '../src/optimizer.js';
import { cloneModule } from '../src/compiler.js';
import { findLoops } from '../src/analysis.js';
import { interpret } from '../src/interp.js';
import { count, examples, inMain, instrs, irOf, ops, optimized } from './helpers.js';

// `opaque(n)` is a value the optimizer cannot see through unless it inlines.
const OPAQUE = 'fn opaque(x: int): int { return x; }\n';

test('SSA: one phi where two assignments meet, one per loop variable', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(1); if (x > 0) { x = 2; } else { x = 3; } print(x);'));
  const phis = [...main.blocks.values()].flatMap(b => b.phis);
  assert.equal(phis.length, 1);
  assert.deepEqual(Object.values(phis[0].in).length, 2);
});
test('SSA: pruned, so a dead variable gets no phi', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(1); if (x > 0) { x = 2; } print(1);'));
  assert.equal([...main.blocks.values()].flatMap(b => b.phis).length, 0);
});
test('SSA: round trip keeps every example working', () => {
  for (const { name, source } of examples) {
    let module;
    try { module = irOf(source); } catch { continue; } // errors.strata does not compile on purpose
    const before = interpret(module);
    const trip = cloneModule(module);
    for (const f of trip.values()) {
      buildSSA(f);
      assert.deepEqual(verify(f), [], name);
      destroySSA(f);
      assert.equal([...f.blocks.values()].some(b => b.phis.length), false);
    }
    assert.equal(interpret(trip).output, before.output, name);
  }
});
test('SSA: swapped phis survive the way out', () => {
  const { module } = optimized(inMain('let a = 1; let b = 2; for (let i = 0; i < 3; i++) { let t = a; a = b; b = t; } print(a, b);'), 'cfg', 'combine');
  for (const f of module.values()) destroySSA(f);
  assert.equal(interpret(module).output, '2 1\n');
});
test('SSA: a parallel copy with a cycle uses a temporary', () => {
  const fn = irOf(inMain('let a = 1; let b = 2; print(a, b);')).get('main');
  const copies = sequentialize(fn, [{ dst: 'a', src: 'b' }, { dst: 'b', src: 'a' }]);
  const state = { a: 1, b: 2 };
  for (const { dst, args: [src] } of copies) state[dst] = state[src];
  assert.deepEqual([state.a, state.b, copies.length], [2, 1, 3]);
});
test('SSA: the verifier notices broken code', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(1); print(x);'));
  main.blocks.get(main.entry).instrs.reverse();
  assert.match(verify(main).join(), /before its definition/);
});

test('tail recursion: the call becomes a loop', () => {
  const { module } = optimized('fn sum(n: int, acc: int): int { if (n == 0) { return acc; } return sum(n - 1, acc + n); }\nfn main() { print(sum(100, 0)); }', 'tail');
  assert.equal(count(module.get('sum'), 'call'), 0);
  assert.equal(findLoops(module.get('sum')).length, 1);
});
test('tail recursion: a call with work after it stays', () => {
  const { module } = optimized('fn fact(n: int): int { if (n <= 1) { return 1; } return n * fact(n - 1); }\nfn main() { print(fact(5)); }', 'tail');
  assert.equal(count(module.get('fact'), 'call'), 1);
});
test('inlining: small callees disappear, recursive ones stay', () => {
  const { module, main } = optimized('fn sq(x: int): int { return x * x; }\nfn fib(n: int): int { if (n < 2) { return n; } return fib(n - 1) + fib(n - 2); }\nfn main() { print(sq(7), fib(10)); }', 'inline');
  assert.deepEqual(instrs(main).filter(i => i.op === 'call').map(i => i.callee), ['fib']);
  assert.deepEqual([...module.keys()], ['fib', 'main']);
});
test('CFG cleanup: straight-line code ends up in one block', () => {
  const source = inMain('if (true) { print(1); } else { print(2); } print(3);');
  const { main } = optimized(source, 'cfg');
  assert.equal(main.blocks.size, 1);
  assert.ok(irOf(source).get('main').blocks.size > 1);
});
test('constant propagation: sees through a branch that is never taken', () => {
  const { main } = optimized(inMain('let x = 1; for (let i = 0; i < 5; i++) { if (x != 1) { x = 2; } } print(x);'), 'sccp');
  assert.deepEqual(instrs(main).filter(i => i.kind === 'int').map(i => i.args[0].c), [1]);
  assert.equal([...main.blocks.values()].filter(b => b.term.op === 'br').length, 1); // only the loop test is left
});
test('constant propagation: a division by zero is left to trap', () => {
  const { main } = optimized(inMain('let z = 0; print(1 / z);'), 'sccp');
  assert.equal(count(main, 'div'), 1);
});
test('algebra: identities and strength reduction', () => {
  const after = expr => ops(optimized(OPAQUE + inMain(`let x = opaque(-13); print(${expr});`), 'combine', 'dce').main).filter(o => o !== 'call' && o !== 'print');
  assert.deepEqual(after('x * 8'), ['shl']);
  assert.deepEqual(after('(x + 0) * 1'), []);
  assert.deepEqual(after('(x + 3) + 4'), ['add']);
  assert.deepEqual(after('x - x'), []);
  assert.deepEqual(after('x / 4'), ['shr', 'and', 'add', 'shr']);
  assert.deepEqual(after('x % 4 == 0'), ['and', 'eq']);
  assert.deepEqual(after('!(x < 3)'), ['ge']);
  assert.deepEqual(after('x / 7'), ['div']);
});
test('algebra: float rules respect -0 and NaN', () => {
  const { main } = optimized('fn id(x: float): float { return x; }\n' + inMain('let x = id(-0.0); print(x + 0.0, x * 0.0, x - x, x == x, x / 2.0, !(x < 1.0));'), 'combine');
  assert.deepEqual(ops(main).filter(o => o !== 'print' && o !== 'call'), ['add', 'mul', 'sub', 'eq', 'mul', 'lt', 'not']);
});
test('algebra: int(b) keeps its value when compared with other ints', () => {
  // Regression: a bool standing in for int(b) made `!= 15` look like `!= true`.
  optimized('fn f(b: bool) { print(int(b) != 15, int(b) == 1, 7 != int(b)); }\nfn main() { f(true); f(false); }', 'combine');
  optimized(inMain('let a = [17]; let t = a[0] == 17; let b = 1 != len(a) + 1; print(int(b) != a[0], t);'), 'cfg', 'sccp', 'combine', 'dce');
});
test('value numbering: a repeated expression is computed once', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(3); let y = opaque(4); print(x * y + 1); if (x > 1) { print(y * x + 1); }'), 'gvn');
  assert.equal(count(main, 'mul'), 1);
  assert.equal(count(main, 'add'), 1);
});
test('value numbering: nothing is shared between sibling branches', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(3); if (x > 1) { print(x * 5); } else { print(x * 5); }'), 'gvn');
  assert.equal(count(main, 'mul'), 2);
});
test('load elimination: stored values are reused until a store may alias', () => {
  const one = optimized(inMain('let a = new int[4]; a[1] = 5; print(a[1], a[1]);'), 'gvn', 'load');
  assert.equal(count(one.main, 'load'), 0);
  const alias = optimized(OPAQUE + inMain('let a = new int[4]; let b = a; let i = opaque(1); a[1] = 5; b[i] = 6; print(a[1]);'), 'gvn', 'load');
  assert.equal(count(alias.main, 'load'), 1);
});
test('bounds checks: a counted loop needs none, an offset index keeps its own', () => {
  const loop = index => inMain(`let a = new int[8]; for (let i = 0; i < len(a); i++) { a[${index}] = i; } print(a[3]);`);
  const inLoop = main => { const [l] = findLoops(main); return [...l.body].flatMap(id => main.blocks.get(id).instrs).filter(i => i.op === 'check').length; };
  const passes = ['cfg', 'gvn', 'sccp', 'combine', 'bounds'];
  assert.equal(inLoop(optimized(loop('i'), ...passes).main), 0);
  assert.equal(inLoop(optimized(loop('i - 1'), ...passes).main), 1); // traps at i = 0
});
test('loop-invariant motion: pure work leaves, trapping work stays', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(3); let z = opaque(0); let s = 0; for (let i = 0; i < x; i++) { s += x * x; if (z > 0) { s += x / z; } } print(s);'), 'cfg', 'licm');
  const inside = findLoops(main).flatMap(l => [...l.body]).flatMap(id => main.blocks.get(id).instrs).map(i => i.op);
  assert.equal(count(main, 'mul'), 1);
  assert.equal(inside.includes('mul'), false);
  assert.equal(inside.includes('div'), true);
});
test('loop-invariant motion: a preheader made for an inner loop belongs to the outer one', () => {
  // Regression: i * 3 was hoisted next to the inner loop, then treated as if it lay outside the outer loop.
  const source = inMain(`let j = 0; let s = 0;
  for (let i = 0; i < 5; i++) {
    while (j < i * 3) { j++; }
    s = s ^ (i * 3 + 7);
    print(s);
  }
  print(s, j);`);
  for (const passes of [['licm'], ['cfg', 'gvn', 'licm'], PASSES.map(p => p.id)]) {
    assert.match(interpret(optimized(source, ...passes).module).output, /\n3 12\n$/);
  }
});
test('dead code: unused work goes, including a loop counter nobody reads; traps stay', () => {
  const { main } = optimized(OPAQUE + inMain('let x = opaque(3); let k = 0; for (let i = 0; i < x; i++) { k = k + 7 * x; } let _d = x / opaque(0);'), 'dce');
  assert.equal(count(main, 'mul'), 0);
  assert.equal(count(main, 'div'), 1);
});
test('unreachable blocks never reach the dominator-based passes', () => {
  // Regression: SCCP left dead blocks behind and bounds-check elimination recursed forever.
  optimized(inMain('let v = 0; let a = new int[8]; if (true == false) { print(a[v & 1]); }'), 'sccp', 'gvn', 'load', 'bounds');
});
test('every pass alone, and all but one, keep the examples working', () => {
  for (const { name, source } of examples) {
    let ir;
    try { ir = irOf(source); } catch { continue; }
    if (interpret(ir, { maxSteps: 300000 }).trap) continue; // too slow to run this many times
    for (const p of PASSES) {
      assert.doesNotThrow(() => optimized(source, p.id), `${name} with only ${p.id}`);
      assert.doesNotThrow(() => optimized(source, ...PASSES.map(q => q.id).filter(q => q !== p.id)), `${name} without ${p.id}`);
    }
  }
});
test('optimizing is deterministic', () => {
  const run = () => [...optimized(examples.find(e => e.name === 'tour.strata').source, ...PASSES.map(p => p.id)).module.values()].map(showFn).join('\n');
  assert.equal(run(), run());
});
