import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, frontend, runWasm, simulate } from '../src/compiler.js';
import { interpret } from '../src/interp.js';
import { allocate, fuseBranches, isFloat } from '../src/regalloc.js';
import { emitRiscv, INT_POOL, FLOAT_POOL } from '../src/riscv.js';
import { destroySSA } from '../src/ssa.js';
import { compare, configs, generate } from '../tools/fuzz.js';
import { SAMPLES } from '../src/samples.js';
import { examples, inMain } from './helpers.js';

const working = examples.filter(e => frontend(e.source).ok);
const result = r => ({ output: r.output, trap: r.trap?.message ?? null });

test('all backends agree on every example at every level', () => {
  assert.ok(working.length >= 8);
  for (const { name, source } of working) {
    const expected = result(interpret(frontend(source).ir));
    assert.notEqual(expected.output, '', name);
    for (const level of [0, 1, 2]) {
      const r = compile(source, { level, check: true });
      assert.deepEqual(result(interpret(r.optimized)), expected, `${name} -O${level} ir`);
      assert.deepEqual(result(runWasm(r.wasm)), expected, `${name} -O${level} wasm`);
      assert.deepEqual(result(simulate(r.riscv)), expected, `${name} -O${level} riscv`);
    }
  }
});
test('examples/ holds the same programs as the visualizer (npm run examples)', () => {
  const files = Object.fromEntries(examples.map(e => [e.name, e.source]));
  assert.deepEqual(files, Object.fromEntries(SAMPLES.map(s => [`${s.id}.strata`, s.source])));
});
test('examples/errors.strata is rejected with several errors', () => {
  const r = frontend(examples.find(e => e.name === 'errors.strata').source);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.items.filter(d => d.severity === 'error').length > 1);
});

test('register allocation: no two interfering values share a register', () => {
  for (const { name, source } of working) for (const level of [0, 2]) for (const registers of [2, 5, INT_POOL.length]) {
    for (const original of compile(source, { level }).optimized.values()) {
      const fn = original.clone();
      destroySSA(fn);
      fuseBranches(fn);
      for (const float of [false, true]) {
        const pool = (float ? FLOAT_POOL : INT_POOL).slice(0, registers), a = allocate(fn, float, pool);
        for (const [v, neighbours] of a.graph) {
          assert.equal(isFloat(fn.types.get(v)), float);
          const c = a.colorOf(v);
          assert.equal(c === undefined, a.slotOf(v) !== undefined, `%${v} is either coloured or spilled`);
          if (c === undefined) continue;
          assert.ok(c < registers);
          for (const n of neighbours) assert.notEqual(c, a.colorOf(n), `${name} ${fn.name}: %${v} and %${n}`);
          if (a.crossesCall.has(a.find(v))) assert.ok(pool[c].calleeSaved, `%${v} lives across a call`);
        }
        // Spilled values that are live together need separate stack slots.
        for (const [v, neighbours] of a.graph) for (const n of neighbours) {
          if (a.slotOf(v) !== undefined) assert.notEqual(a.slotOf(v), a.slotOf(n));
        }
      }
    }
  }
});
test('register allocation: fewer registers spill more but compute the same', () => {
  const { source } = working.find(e => e.name === 'pressure.strata');
  const { optimized } = compile(source);
  const runs = [2, 4, 8, INT_POOL.length].map(registers => simulate(emitRiscv(optimized, { registers })));
  for (const r of runs) assert.equal(r.output, interpret(optimized).output);
  assert.ok(runs[0].memory > runs.at(-1).memory);
});

test('traps: same message and line on every backend', () => {
  for (const [body, message, output = ''] of [
    ['let z = 0;\nprint(1);\nprint(5 / z);', 'division by zero at line 4', '1\n'],
    ['let z = 0;\nprint(5 % z);', 'division by zero at line 3'],
    ['let a = new int[3];\nlet i = 3;\na[i] = 1;', 'array index out of bounds at line 4'],
    ['let a = [1, 2];\nfor (let i = 1; i >= -1; i--) {\nprint(a[i]);\n}', 'array index out of bounds at line 4', '2\n1\n'],
    ['let n = -1;\nlet a = new float[n];\nprint(len(a));', 'array size is negative at line 3'],
    ['let m = new int[][2];\nprint(len(m[1]));\nprint(m[1][0]);', 'array index out of bounds at line 4', '0\n'],
  ]) {
    for (const level of [0, 1, 2]) {
      const r = compile(inMain(body), { level, check: true });
      for (const run of [interpret(r.optimized), runWasm(r.wasm), simulate(r.riscv)]) assert.deepEqual(result(run), { output, trap: message }, `${body} -O${level}`);
    }
  }
});
test('traps: runaway programs are stopped', () => {
  const loop = compile(inMain('while (true) { }'), { guard: true });
  assert.equal(interpret(loop.optimized, { maxSteps: 1000 }).trap.code, 5);
  assert.equal(runWasm(loop.wasm, { timeLimit: 20 }).trap.code, 5);
  assert.equal(simulate(loop.riscv, { maxCycles: 1000 }).trap.code, 5);
  const deep = compile('fn f(n: int): int { return f(n + 1) + 1; }\nfn main() { print(f(0)); }');
  for (const run of [interpret(deep.optimized), runWasm(deep.wasm), simulate(deep.riscv)]) assert.equal(run.trap.code, 6);
});

test('arithmetic corner cases agree everywhere', () => {
  const source = `fn show(a: int, b: int) { print(a + b, a - b, a * b, a / b, a % b, a << b, a >> b, -a, abs(a)); }
fn floats(x: float) { print(x, -x, x + 0.0, x * 0.0, int(x), sqrt(x), abs(x), x == x, x < 1.0, !(x < 1.0)); }
fn main() {
  show(-2147483648, -1); show(2147483647, 33); show(-7, 2); show(-8, 4);
  floats(0.0 / 0.0); floats(1.0 / 0.0); floats(-1.0 / 0.0); floats(-0.0); floats(1e300); floats(-2.5);
}`;
  const lines = interpret(frontend(source).ir).output.split('\n');
  assert.equal(lines[0], '2147483647 -2147483647 -2147483648 -2147483648 0 0 -1 -2147483648 -2147483648');
  assert.equal(lines[4], 'nan nan nan nan 0 nan nan false false true');
  assert.equal(compare(source, configs(7)), null);
});
test('fuzz: 150 random programs agree on every backend', () => {
  for (let seed = 1; seed <= 150; seed++) {
    // Two of the four configurations each, to keep the suite quick.
    const found = compare(generate(seed), configs(seed).filter((_, n) => n % 2 === seed % 2));
    if (found && found !== 'inconclusive') assert.fail(`seed ${seed}: ${found.kind} differs under ${found.config}; run: node tools/fuzz.js 1 ${seed}`);
  }
});
