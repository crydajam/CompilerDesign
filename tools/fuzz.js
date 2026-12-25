// Differential fuzzer. Random well-typed programs run on every backend at every
// optimisation level; the unoptimised IR interpreter is the reference.
//
//   node tools/fuzz.js [count] [seed]

import { pathToFileURL } from 'node:url';
import { compile, frontend, runWasm, simulate } from '../src/compiler.js';
import { interpret } from '../src/interp.js';
import { PASSES } from '../src/optimizer.js';
import { emitWasm } from '../src/wasm.js';
import { emitRiscv, INT_POOL } from '../src/riscv.js';

// mulberry32: tiny, seedable, good enough here.
export function random(seed) {
  let s = seed | 0;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, int, chance: p => next() < p, pick: list => list[Math.floor(next() * list.length)] };
}

// ---- Generator ------------------------------------------------------------------

const INTS = ['0', '1', '2', '3', '4', '5', '7', '8', '10', '16', '31', '32', '33', '100', '255', '1000', '65536', '0x7fffffff', '0xffffffff', '2147483647',
  '(-1)', '(-2)', '(-3)', '(-7)', '(-8)', '(-2147483648)', '(-2147483647)', '1073741824', '0x55555555', "'a'"];
const FLOATS = ['0.0', '(-0.0)', '1.0', '(-1.0)', '0.5', '2.0', '0.1', '3.25', '4.0', '(-7.75)', '1e308', '1e-310', '1e10', '2147483648.0', '(-2147483649.5)', '(1.0 / 0.0)', '(-1.0 / 0.0)', '(0.0 / 0.0)'];
const ARRAYS = ['int[]', 'int[]', 'float[]', 'bool[]', 'int[][]', 'float[][]'];
const VALUES = ['int', 'int', 'int', 'float', 'float', 'bool'];
const isArray = t => t.endsWith('[]');

// One statement per line and full parentheses, so the shrinker can work on text.
export function generate(seed) {
  const r = random(seed);
  const lines = [], functions = [];
  let depth = 0, scopes = [], names = 0, loops = 0, budget = 0, ret = 'void', recursing = false;
  const line = s => lines.push('  '.repeat(depth) + s);
  const open = s => { line(s); depth++; scopes.push(new Map()); };
  const close = (s = '}') => { depth--; scopes.pop(); line(s); };

  const visible = () => { const all = new Map(); for (const s of scopes) for (const [k, v] of s) all.set(k, v); return [...all].map(([name, v]) => ({ name, ...v })); };
  const ofType = (t, writable) => visible().filter(v => v.type === t && !(writable && v.fixed));
  const declare = (name, type, fixed = false) => scopes.at(-1).set(name, { type, fixed });
  function fresh(prefix) {
    // Now and then shadow a name from an outer scope.
    const old = visible().filter(v => !v.fixed && !scopes.at(-1).has(v.name));
    return old.length && r.chance(0.08) ? r.pick(old).name : `${prefix}${++names}`;
  }

  function index(a, d) {
    const k = r.next(), counters = visible().filter(v => v.counter);
    // Mostly in bounds: a program that traps early tests little of what follows.
    const raw = counters.find(v => v.bound === a);
    if (raw && k < 0.4) return r.chance(0.95) ? raw.name : `(${raw.name} ${r.pick(['+', '-'])} 1)`;
    if (k < 0.4 && counters.length) return r.chance(0.92) ? `(${r.pick(counters).name} & 3)` : r.pick(counters).name;
    if (k < 0.7) return `(${expr('int', d - 1)} & ${r.pick([1, 3])})`;
    if (k < 0.8) return String(r.int(0, 3));
    if (k < 0.985) return `((${expr('int', d - 1)} & 1023) % len(${a}))`;
    return expr('int', d - 1);
  }
  function element(t, d) { // an expression a[i] of type t
    const from = ofType(t + '[]');
    if (d < -1) return null;
    if (from.length && (t.endsWith('[]') || r.chance(0.8))) { const a = r.pick(from).name; return `${a}[${index(a, d)}]`; }
    const rows = ofType(t + '[][]');
    if (rows.length) { const row = `${r.pick(rows).name}[${r.int(0, 2)}]`; return `${row}[${index(row, d)}]`; }
    return null;
  }
  function invoke(t, d) {
    const options = functions.filter(f => f.ret === t);
    if (d < 0 || !options.length || recursing) return null;
    const f = r.pick(options);
    return `${f.name}(${f.params.map(p => (p.count ? `(${expr('int', d - 1)} & 7)` : expr(p.type, d - 1))).join(', ')})`;
  }

  // Repeating an earlier expression gives value numbering and code motion work.
  const seen = [];
  function expr(t, d) {
    if (isArray(t)) return arrayExpr(t, d);
    if (d > 0 && seen.length && r.chance(0.12)) {
      const old = seen[Math.max(0, seen.length - r.int(1, 12))], now = new Map(visible().map(v => [v.name, v.type]));
      if (old.t === t && old.uses.every(([name, type]) => now.get(name) === type)) return old.text;
    }
    const text = scalar(t, d);
    if (d > 0 && text.length < 60 && !/f\d/.test(text)) {
      const now = new Map(visible().map(v => [v.name, v.type]));
      seen.push({ t, text, uses: (text.match(/\b(v\d+|i\d+|p\d+|n)\b/g) ?? []).map(name => [name, now.get(name)]) });
    }
    return text;
  }
  const divisor = d => (r.chance(0.94) ? `(${expr('int', d)} | 1)` : expr('int', d));
  function scalar(t, d) {
    const vars = ofType(t);
    if (d <= 0 || r.chance(0.15)) {
      if (vars.length && r.chance(0.75)) return r.pick(vars).name;
      return t === 'int' ? (r.chance(0.6) ? r.pick(INTS) : String(r.int(0, 20))) : t === 'float' ? r.pick(FLOATS) : r.pick(['true', 'false']);
    }
    const e = u => expr(u, d - 1), k = r.next();
    if (k < 0.12) { const x = element(t, d); if (x) return x; }
    if (k > 0.94) { const x = invoke(t, d); if (x) return x; }
    if (t === 'int') {
      if (k < 0.55) return `(${e('int')} ${r.pick(['+', '+', '-', '-', '*', '*', '&', '|', '^', '<<', '>>'])} ${e('int')})`;
      if (k < 0.62) return `(${e('int')} ${r.pick(['/', '%'])} ${divisor(d - 1)})`;
      if (k < 0.70) return `(${e('int')} ${r.pick(['/', '%', '*', '<<', '>>'])} ${r.pick(r.chance(0.02) ? INTS : INTS.slice(1))})`;
      if (k < 0.75) return `(-${e('int')})`.replace('(--', '(- -');
      if (k < 0.79) return `(~${e('int')})`;
      if (k < 0.83) return `int(${e('float')})`;
      if (k < 0.87) return `int(${e('bool')})`;
      if (k < 0.91) return `abs(${e('int')})`;
      const a = visible().filter(v => isArray(v.type));
      return a.length ? `len(${r.pick(a).name})` : e('int');
    }
    if (t === 'float') {
      if (k < 0.65) return `(${e('float')} ${r.pick(['+', '-', '*', '/'])} ${e(r.chance(0.2) ? 'int' : 'float')})`;
      if (k < 0.72) return `(${e('float')} ${r.pick(['*', '/', '+', '-'])} ${r.pick(FLOATS)})`;
      if (k < 0.78) return `(-${e('float')})`;
      if (k < 0.86) return `float(${e('int')})`;
      return `${r.pick(['sqrt', 'abs'])}(${e('float')})`;
    }
    if (k < 0.45) return `(${e('int')} ${r.pick(['==', '!=', '<', '<=', '>', '>='])} ${e('int')})`;
    if (k < 0.60) return `(${e('float')} ${r.pick(['==', '!=', '<', '<=', '>', '>='])} ${e('float')})`;
    if (k < 0.82) return `(${e('bool')} ${r.pick(['&&', '||'])} ${e('bool')})`;
    if (k < 0.88) return `(${e('bool')} ${r.pick(['==', '!='])} ${e('bool')})`;
    return `(!${e('bool')})`;
  }
  function arrayExpr(t, d) {
    const vars = ofType(t), elem = t.slice(0, -2), k = r.next();
    if (vars.length && (d <= 0 || k < 0.4)) return r.pick(vars).name; // an alias
    if (k < 0.5) { const x = element(t, d); if (x) return x; }
    if (k < 0.6) { const x = invoke(t, d); if (x) return x; }
    if (k < 0.8) return `new ${elem}[${r.chance(0.96) ? r.int(isArray(elem) ? 3 : 4, 9) : expr('int', 1) + ' % 20'}]`;
    return `[${Array.from({ length: r.int(isArray(elem) ? 3 : 4, 6) }, () => expr(elem, d - 1)).join(', ')}]`;
  }

  function block(n) { for (let i = 0; i < n; i++) statement(); }
  function body(n) { block(r.int(1, n)); }
  function print() {
    const parts = Array.from({ length: r.int(1, 4) }, () => (r.chance(0.15) ? '"s"' : expr(r.pick(VALUES), 2)));
    line(r.chance(0.9) ? `print(${parts.join(', ')});` : r.chance(0.5) ? `write(${parts.join(', ')}, "\\n");` : `putc(${expr('int', 1)});`);
  }

  function statement() {
    if (--budget < 0) return print();
    const k = r.next();
    if (k < 0.2) {
      const t = r.chance(0.7) ? r.pick(VALUES) : r.pick(ARRAYS), value = expr(t === 'float' && r.chance(0.1) ? 'int' : t, 3), name = fresh('v');
      line(`${r.chance(0.1) ? 'const' : 'let'} ${name}: ${t} = ${value};`);
      scopes.at(-1).set(name, { type: t, fixed: lines.at(-1).trimStart().startsWith('const') });
    } else if (k < 0.42) {
      const t = r.pick(VALUES.concat('int[]')), vars = ofType(t, true);
      if (!vars.length) return print();
      const v = r.pick(vars).name;
      if (t === 'int' && r.chance(0.5)) line(r.chance(0.25) ? `${v}${r.pick(['++', '--'])};` : r.chance(0.2) ? `${v} ${r.pick(['/', '%'])}= ${divisor(1)};` : `${v} ${r.pick(['+', '-', '*', '&', '|', '^', '<<', '>>'])}= ${expr('int', 2)};`);
      else if (t === 'float' && r.chance(0.4)) line(`${v} ${r.pick(['+', '-', '*', '/'])}= ${expr('float', 2)};`);
      else line(`${v} = ${expr(t, 3)};`);
    } else if (k < 0.56) {
      const t = r.pick(['int', 'int', 'float', 'bool', 'int[]']), slot = element(t, 2);
      if (!slot) return print();
      if (t === 'int' && r.chance(0.1)) return line(`${slot} ${r.pick(['/', '%'])}= ${divisor(1)};`);
      const op = t === 'int' && r.chance(0.4) ? r.pick(['+', '-', '*', '^']) : t === 'float' && r.chance(0.3) ? r.pick(['+', '*']) : '';
      line(`${slot} ${op}= ${expr(t, 2)};`);
    } else if (k < 0.68) print();
    else if (k < 0.80) {
      open(`if (${expr('bool', 3)}) {`);
      body(3);
      if (r.chance(0.45)) { close('} else {'); depth++; scopes.push(new Map()); body(3); }
      close();
    } else if (k < 0.93 && loops < 3) loop();
    else if (k < 0.96 && loops) {
      open(`if (${expr('bool', 2)}) {`);
      line(r.pick(['break;', 'continue;']));
      close();
    } else if (k < 0.975) {
      open(`if (${expr('bool', 2)}) {`);
      line(ret === 'void' ? 'return;' : `return ${expr(ret, 2)};`);
      close();
    } else { const c = invoke('void', 2); if (c) line(`${c};`); else print(); }
  }

  function loop() {
    const i = `i${++names}`, n = r.int(1, 6), k = r.next(), arrays = visible().filter(v => isArray(v.type));
    const counter = bound => scopes.at(-1).set(i, { type: 'int', fixed: true, counter: true, bound });
    loops++;
    if (k < 0.15 && loops < 3) {
      // An inner loop that catches up with a bound taken from the outer one.
      const j = `i${++names}`, bound = `(${i} ${r.pick(['*', '+', '<<'])} ${r.int(1, 3)})`;
      line(`let ${j} = 0;`);
      scopes.at(-1).set(j, { type: 'int', fixed: true, counter: true });
      open(`for (let ${i} = 0; ${i} < ${n}; ${i}++) {`);
      counter();
      seen.push({ t: 'int', text: bound, uses: [[i, 'int']] });
      if (r.chance(0.3)) body(2);
      open(`while (${j} < ${bound}) {`);
      line(`${j}++;`);
      if (r.chance(0.6)) body(2);
      close();
      body(4);
    } else if (k < 0.7) {
      const a = arrays.length && r.pick(arrays).name;
      open(k < 0.25 && a ? `for (let ${i} = 0; ${i} < len(${a}); ${i}++) {`
        : k < 0.45 ? `for (let ${i} = ${r.pick(['0', '0', '1', '(-2)'])}; ${i} ${r.pick(['<', '<=', '!='])} ${n}; ${i}++) {`
        : k < 0.58 ? `for (let ${i} = ${n}; ${i} ${r.pick(['>', '>='])} 0; ${i}--) {`
        : `for (let ${i} = 0; ${i} < ${n * 2}; ${i} += ${r.int(2, 3)}) {`);
      counter(k < 0.25 && a); // the array this counter always fits, if any
      body(5);
    } else {
      // The counter moves first, so 'continue' cannot skip it.
      line(`let ${i} = ${n};`);
      counter();
      open(k < 0.85 ? `while (${i} > 0) {` : 'while (true) {');
      line(`${i}--;`);
      if (k >= 0.85) line(`if (${i} < 0) { break; }`);
      body(5);
    }
    close();
    loops--;
  }

  function helper() {
    const recursive = r.chance(0.4), name = `f${functions.length + 1}`;
    ret = r.pick(['int', 'int', 'float', 'bool', 'void', 'int[]']);
    const params = Array.from({ length: r.int(0, 7) }, (_, n) => ({ name: `p${n + 1}`, type: r.pick(VALUES.concat('int[]', 'float[]')) }));
    if (recursive) params.unshift({ name: 'n', type: 'int', count: true });
    scopes = [];
    budget = r.int(1, 8);
    open(`fn ${name}(${params.map(p => `${p.name}: ${p.type}`).join(', ')})${ret === 'void' ? '' : `: ${ret}`} {`);
    params.forEach(p => scopes.at(-1).set(p.name, { type: p.type, fixed: !!p.count }));
    if (recursive) line(`if (n <= 0) { return${ret === 'void' ? '' : ' ' + expr(ret, 1)}; }`);
    // Keep total work bounded: recursive functions call nothing but themselves.
    recursing = recursive;
    block(r.int(0, 4));
    if (recursive) {
      const self = `${name}(${params.map(p => (p.count ? 'n - 1' : expr(p.type, r.int(0, 1)))).join(', ')})`;
      if (ret === 'void') { line(`${self};`); if (r.chance(0.3)) print(); }
      else if (r.chance(0.6) || isArray(ret) || ret === 'bool') line(`return ${self};`);
      else line(`return (${self} ${r.pick(['+', '-', '*'])} ${expr(ret, 1)});`);
    } else if (ret !== 'void') line(`return ${expr(ret, 2)};`);
    recursing = false;
    close();
    functions.push({ name, params, ret });
  }

  for (let n = r.int(0, 4); n > 0; n--) helper();
  ret = 'void';
  scopes = [];
  budget = r.int(5, 30);
  open('fn main() {');
  for (const t of ['int', 'float', 'int[]', r.pick(ARRAYS)]) { const v = expr(t, 1), name = `v${++names}`; line(`let ${name}: ${t} = ${v};`); declare(name, t); }
  block(r.int(4, 12));
  // Make the final state observable.
  for (const v of visible()) {
    if (!isArray(v.type)) line(`print("${v.name}", ${v.name});`);
    else if (!isArray(v.type.slice(0, -2))) line(`for (let z = 0; z < len(${v.name}); z++) { print(z, ${v.name}[z]); }`);
  }
  close();
  const source = lines.join('\n') + '\n';
  // Some programs spread expressions over lines, to test the line a trap reports.
  return r.chance(0.2) ? source.replace(/ (?=[-+*/%&|^<>]+ )/g, () => (r.chance(0.3) ? '\n' : ' ')) : source;
}

// ---- Comparison -----------------------------------------------------------------

const MAX_STEPS = 60000;
const describe = r => ({ output: r.output, trap: r.trap ? `${r.trap.message} [${r.trap.code}]` : null });

// The configurations a program is compiled under, derived from its seed.
export function configs(seed) {
  const r = random(seed ^ 0x5bd1e995), registers = r.int(3, INT_POOL.length - 1);
  return [{ level: 0 }, { level: 1 }, { level: 2 }, { passes: PASSES.map(p => p.id).filter(() => r.chance(0.5)) }].map(c => ({ ...c, registers }));
}

// Runs `source` everywhere. Returns null if all agree, 'inconclusive' if the
// reference hits a resource limit, or a description of the first difference.
export function compare(source, configurations) {
  const front = frontend(source);
  if (!front.ok) return { kind: 'rejected', config: 'frontend', expected: {}, actual: { error: front.diagnostics.items.filter(d => d.severity === 'error').map(d => `${d.span.line}: ${d.message}`).join('\n') } };
  const reference = interpret(front.ir, { maxSteps: MAX_STEPS, maxDepth: 500 });
  if (reference.trap?.code >= 4) return 'inconclusive';
  const expected = describe(reference);
  for (const { registers, ...options } of configurations) {
    const name = options.passes ? `passes ${options.passes.join(',') || '(none)'}` : `level ${options.level}`;
    let compiled;
    // The reference finished, so a limit reached below is a miscompilation. The
    // limits are far above what any correct build needs.
    const slow = { maxCycles: reference.steps * 400 + 1e6 };
    const runs = {
      compile: () => { compiled = compile(source, { ...options, check: true, guard: true }); return reference; },
      ir: () => interpret(compiled.optimized, { maxSteps: reference.steps * 20 + 10000 }),
      'wasm (guarded)': () => runWasm(compiled.wasm, { timeLimit: 2000 }),
      ...(options.level === 2 && { wasm: () => runWasm(emitWasm(compiled.optimized)) }),
      riscv: () => simulate(compiled.riscv, slow),
      'riscv, 2 registers': () => simulate(emitRiscv(compiled.optimized, { registers: 2 }), slow),
      [`riscv, ${registers} registers`]: () => simulate(emitRiscv(compiled.optimized, { registers }), slow),
    };
    for (const [backend, run] of Object.entries(runs)) {
      const config = `${name}, ${backend}`;
      let actual;
      try { actual = describe(run()); } catch (e) { return { kind: 'crash', config, expected, actual: { error: e.stack } }; }
      if (actual.trap !== expected.trap) return { kind: 'trap', config, expected, actual };
      if (actual.output !== expected.output) return { kind: 'output', config, expected, actual };
    }
  }
  return null;
}

// ---- Shrinking ------------------------------------------------------------------

const closes = (lines, at) => { // the line that ends the block opened on line `at`
  let d = 1;
  for (let n = at + 1; n < lines.length; n++) {
    if (/^\s*}/.test(lines[n]) && --d === 0) return n;
    if (/{$/.test(lines[n])) d++;
  }
  return -1;
};

// Every smaller variant of the program, biggest cuts first.
function* smaller(source) {
  const lines = source.trimEnd().split('\n');
  const without = (from, to) => [...lines.slice(0, from), ...lines.slice(to + 1)];
  for (let n = lines.length - 1; n >= 0; n--) {
    if (/^\s*}/.test(lines[n]) && !/else {$/.test(lines[n])) continue;
    if (!/{$/.test(lines[n])) { yield without(n, n); continue; }
    const end = closes(lines, n);
    if (end < 0) continue;
    if (/^\s*} else {/.test(lines[n])) { yield without(n, end - 1); continue; }
    const stop = /else {$/.test(lines[end]) ? closes(lines, end) : end;
    yield without(n, stop);
    if (stop === end) yield [...lines.slice(0, n), ...lines.slice(n + 1, end), ...lines.slice(end + 1)];
    else yield [...lines.slice(0, n), ...lines.slice(n + 1, end), ...lines.slice(stop + 1)];
  }
  for (let n = 0; n < lines.length; n++) {
    const s = lines[n];
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '(' || /\b(if|while|for|print|write|putc|fn \w+)\s*$/.test(s.slice(0, i))) continue;
      let d = 0, end = i;
      do { if (s[end] === '(') d++; if (s[end] === ')') d--; end++; } while (d && end < s.length);
      const inner = s.slice(i + 1, end - 1);
      const start = i - /\w*$/.exec(s.slice(0, i))[0].length; // include a call's name
      const parts = [];
      let cut = 0, level = 0;
      for (let k = 0; k <= inner.length; k++) {
        if ('(['.includes(inner[k] ?? ' ')) level++;
        else if (')]'.includes(inner[k] ?? ' ')) level--;
        else if (!level && (k === inner.length || inner[k] === ' ')) { parts.push(inner.slice(cut, k).replace(/,$/, '')); cut = k + 1; }
      }
      for (const by of ['0', '1', '0.0', 'false', 'true', ...parts]) {
        if (by.length < end - start) yield [...lines.slice(0, n), s.slice(0, start) + by + s.slice(end), ...lines.slice(n + 1)];
      }
    }
  }
}

export function shrink(source, configurations, found, { milliseconds = 20000 } = {}) {
  const deadline = performance.now() + milliseconds;
  const only = configurations.filter(c => found.config.startsWith(c.passes ? 'passes' : `level ${c.level}`));
  let best = { source, found };
  for (let progress = true; progress;) {
    progress = false;
    for (const lines of smaller(best.source)) {
      if (performance.now() > deadline) return best;
      const candidate = lines.join('\n') + '\n';
      if (!frontend(candidate).ok) continue;
      const now = compare(candidate, only);
      if (now?.kind !== found.kind || now.config !== found.config) continue;
      best = { source: candidate, found: now };
      progress = true;
      break;
    }
  }
  return best;
}

// ---- Command line ---------------------------------------------------------------

function main(count = 1000, seed = 1) {
  const started = performance.now(), seconds = () => ((performance.now() - started) / 1000).toFixed(0);
  let clean = 0, inconclusive = 0, reported = started;
  for (let n = 0; n < count; n++) {
    const source = generate(seed + n), where = configs(seed + n);
    const found = compare(source, where);
    if (found === 'inconclusive') { inconclusive++; continue; }
    if (found) {
      console.log(`seed ${seed + n}: ${found.kind} differs (${found.config}); shrinking...`);
      const small = found.kind === 'rejected' ? { source, found } : shrink(source, where, found);
      const show = r => r.error ?? `${r.output}${r.trap ? `trap: ${r.trap}\n` : ''}`;
      console.log(`\n${small.source}\nconfiguration: ${small.found.config}\n--- expected\n${show(small.found.expected)}\n--- got\n${show(small.found.actual)}`);
      process.exit(1);
    }
    clean++;
    if (performance.now() - reported < 3000) continue;
    reported = performance.now();
    console.log(`${clean} programs agree (${seconds()} s)`);
  }
  console.log(`${clean} programs agree on every backend, ${inconclusive} inconclusive, seeds ${seed}-${seed + count - 1}, ${seconds()} s`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(...process.argv.slice(2).map(Number));
