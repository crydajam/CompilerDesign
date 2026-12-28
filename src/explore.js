// What the browser visualizer and the terminal app both need: the text of each
// stage and the replay logic. Nothing here knows about HTML or terminals.

import { compile, runWasm, simulate, LEVELS } from './compiler.js';
import { Trap } from './interp.js';

export const STAGES = {
  tokens: ['Tokens', 'The lexer cuts the text into words. Names are then resolved to symbols with types.'],
  tree: ['Syntax tree', 'The parser recovers the structure; the checker adds a type to every expression'],
  graph: ['Flow graph', 'Statements become simple instructions in basic blocks, joined by jumps'],
  dataflow: ['Data flow', 'Facts travel along the graph until nothing changes. Move through the sweeps to watch.'],
  optimizer: ['Optimizer', 'Each pass rewrites the SSA form and says why. Step through them.'],
  registers: ['Registers', 'Values that are live together need different registers: a graph-colouring problem'],
  riscv: ['RISC-V', 'Assembly for RV32IMD, using the registers chosen by the colouring'],
  wasm: ['WebAssembly', 'The graph is turned back into nested blocks and loops, then encoded to bytes'],
  output: ['Run and compare', 'The program runs as WebAssembly. A RISC-V simulator measures each optimization level.'],
};

// Line diff by longest common subsequence. Each line gets cls 'same', 'add' or 'del'.
export function diff(a, b) {
  // Most of a long function is untouched: only compare the part between the first and last change.
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head].text === b[head].text) head++;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail).text === b.at(-1 - tail).text) tail++;
  const same = l => ({ ...l, cls: 'same' }), end = b.slice(b.length - tail).map(same), out = b.slice(0, head).map(same);
  a = a.slice(head, a.length - tail);
  b = b.slice(head, b.length - tail);
  const n = a.length, m = b.length, t = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = a[i].text === b[j].text ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i].text === b[j].text) { out.push({ ...b[j++], cls: 'same' }); i++; }
    else if (i < n && (j >= m || t[i + 1][j] >= t[i][j + 1])) out.push({ ...a[i++], cls: 'del' });
    else out.push({ ...b[j++], cls: 'add' });
  }
  return out.concat(end);
}

// The program at one of three points: 'lowered', 'ssa' or 'opt'.
export function moduleAt(r, form) {
  if (form === 'opt') return r.optimized;
  const ssa = form === 'ssa' && r.steps.find(s => s.id === 'ssa');
  return ssa ? new Map([...r.ir].map(([k, f]) => [k, ssa.functions.get(k)?.after ?? f])) : r.ir;
}

// The next optimizer step in direction `by` that changed something, or the last (first) step.
export function nextChange(steps, from, by) {
  let i = from + by;
  while (steps[i] && !steps[i].changed) i += by;
  return steps[i] ? { step: i, more: true } : { step: by > 0 ? steps.length - 1 : 0, more: false };
}

// Runs one instruction, or to the end of the block. A runtime error is kept in `machine.trap`.
export function stepMachine(m, wholeBlock) {
  try {
    const block = m.frame.block, depth = m.frames.length;
    do m.step(); while (wholeBlock && !m.done && m.frame.block === block && m.frames.length === depth && m.frame.ip > 0);
  } catch (e) { if (!(e instanceof Trap)) throw e; m.trap = e; }
}

// Replays the register allocator up to step `at`.
// state: node -> { gone } on the stack, { color } placed, { spill } in memory; `active` marks the current one.
export function replayAllocation(g, at) {
  const steps = g.steps.filter(s => s.type !== 'coalesce'), merged = g.steps.filter(s => s.type === 'coalesce');
  at = Math.min(at, steps.length);
  const state = new Map(), stack = [];
  steps.slice(0, at).forEach((s, i, all) => {
    const active = i === all.length - 1 && at < steps.length;
    if (s.type === 'simplify' || s.type === 'maybe-spill') { stack.push(s.node); state.set(s.node, { gone: true, active }); }
    else { stack.pop(); state.set(s.node, s.type === 'spill' ? { spill: true, active } : { color: s.color, active }); }
  });
  const s = steps[at - 1], K = g.registers.length;
  const say = !s ? 'Nothing removed yet' : {
    simplify: `%${s.node} has ${s.degree} neighbour${s.degree === 1 ? '' : 's'}, fewer than ${K}, so it can always be coloured later. It goes on the stack.`,
    'maybe-spill': `Every node has ${K} or more neighbours. %${s.node} is the cheapest to lose, so it goes on the stack and we hope.`,
    color: `%${s.node} comes off the stack and takes ${s.color !== undefined && g.registers[s.color].name}.${g.crossesCall.has(s.node) ? ' It is live across a call, so it needs a register the callee preserves.' : ''}`,
    spill: `%${s.node} finds no free register. It lives on the stack instead.`,
  }[s.type];
  return { at, last: steps.length, merged, state, stack, say };
}
// [register number or 'spilled', values], registers first.
export function assignment(g) {
  const by = new Map();
  for (const v of g.graph.keys()) { const c = g.colorOf(v), k = c === undefined ? 'spilled' : c; (by.get(k) ?? by.set(k, []).get(k)).push(v); }
  return [...by].sort((x, y) => (x[0] === 'spilled') - (y[0] === 'spilled') || x[0] - y[0]);
}

// The part of the assembly, or of the WebAssembly text, that belongs to one function.
export function asmOf(riscv, name) {
  const lines = riscv.lines, start = lines.findIndex(l => l.label === name);
  if (start < 0) return lines;
  const end = lines.findIndex((l, i) => i > start && l.label && !l.label.startsWith(name + '.'));
  return lines.slice(start, end < 0 ? undefined : end);
}
export function watOf(text, name) {
  const all = text.split('\n'), head = `  (func $${name}`;
  const start = all.findIndex(l => l.startsWith(head) && !/\w/.test(l[head.length] ?? ''));
  return start < 0 ? all : all.slice(start, all.indexOf('  )', start) + 1);
}

// Runs the program, then measures it at every level on the RISC-V simulator.
// `r` must come from compile() with `guard`, so that an endless loop is stopped.
export function measure(r, { passes, registers }) {
  let result, engine = 'wasm', printed = 0;
  const write = s => { if ((printed += s.length) > 1e6) throw Object.assign(new Trap(5), { message: 'stopped after printing a million characters' }); };
  try { result = runWasm(r.wasm, { timeLimit: 1500, write }); } catch { engine = 'riscv'; result = simulate(r.riscv, { maxCycles: 1e8 }); }
  if (result.output.length > 1e5) result.output = `${result.output.slice(0, 1e5)}\n… and ${(result.output.length - 1e5).toLocaleString('en')} more characters\n`;
  // A program that never ends needs no long measurement.
  const maxCycles = result.trap?.code === 5 ? 1e7 : 6e7;
  const run = riscv => ({ ...simulate(riscv, { maxCycles }), output: null });
  const same = p => p.length === passes.length && p.every(x => passes.includes(x));
  const levels = [0, 1, 2].map(l => ({ name: `-O${l}`, current: same(LEVELS[l]), ...run(compile(r.source, { level: l, registers }).riscv) }));
  if (!levels.some(l => l.current)) levels.push({ name: 'Yours', current: true, ...run(r.riscv) });
  return { result, engine, levels, maxCycles, partial: levels.some(l => l.trap?.code === 5) };
}
