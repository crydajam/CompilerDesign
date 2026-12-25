// An IR interpreter. It runs the program at any point in the pipeline, in or out
// of SSA form, which is how the tests prove that a pass did not change behaviour.

import { evaluate, formatFloat } from './ir.js';

export const TRAPS = {
  1: 'division by zero', 2: 'array index out of bounds', 3: 'array size is negative',
  4: 'out of memory', 5: 'time limit reached', 6: 'stack overflow',
};
export class Trap extends Error {
  constructor(code, line) {
    super(TRAPS[code] + (line ? ` at line ${line}` : ''));
    this.code = code;
    this.line = line;
  }
}
export const HEAP_LIMIT = 64 * 1024 * 1024;
export const elemSize = t => (t === 'float' ? 8 : 4);
const EMPTY = { length: 0, data: [] };

export class Machine {
  constructor(module, { maxSteps = Infinity, maxDepth = 4000 } = {}) {
    this.module = module;
    this.maxSteps = maxSteps;
    this.maxDepth = maxDepth;
    this.output = '';
    this.steps = 0;      // executed instructions (phis are free)
    this.heap = 0;
    this.frames = [];
    this.counts = new Map(); // fn -> block -> times entered
    this.call(module.get('main'), [], null);
  }
  get done() { return this.frames.length === 0; }
  get frame() { return this.frames.at(-1); }

  call(fn, args, dst) {
    if (this.frames.length >= this.maxDepth) throw new Trap(6);
    const regs = new Map();
    fn.params.forEach((p, i) => regs.set(p, args[i]));
    this.frames.push({ fn, regs, block: null, ip: 0, dst });
    this.enter(fn.entry);
  }
  enter(id) {
    const f = this.frame, from = f.block?.id;
    f.block = f.fn.blocks.get(id);
    f.ip = 0;
    if (f.block.phis.length) {
      const values = f.block.phis.map(p => this.get(p.in[from], f));
      f.block.phis.forEach((p, i) => f.regs.set(p.dst, values[i]));
    }
    let c = this.counts.get(f.fn.name);
    if (!c) this.counts.set(f.fn.name, c = new Map());
    c.set(id, (c.get(id) ?? 0) + 1);
  }
  get(v, f) { return typeof v === 'string' ? f.regs.get(v) : v.c; }

  // The instruction that step() will run next.
  get current() { const f = this.frame; return f && (f.block.instrs[f.ip] ?? f.block.term); }

  step() {
    if (++this.steps > this.maxSteps) throw new Trap(5);
    const f = this.frame;
    const i = f.block.instrs[f.ip];
    if (!i) return this.terminate(f, f.block.term);
    f.ip++;
    const a = i.args;
    let r;
    switch (i.op) {
      case 'newarr': {
        const n = this.get(a[0], f);
        if (n < 0) throw new Trap(3, i.line);
        this.heap += (8 + n * elemSize(i.elem) + 7) & ~7;
        if (n > HEAP_LIMIT / 4 || this.heap > HEAP_LIMIT) throw new Trap(4, i.line);
        r = { length: n, data: i.elem === 'float' ? new Float64Array(n) : i.elem.endsWith('[]') ? new Array(n).fill(0) : new Int32Array(n) };
        break;
      }
      case 'len': r = (this.get(a[0], f) || EMPTY).length; break;
      case 'check': {
        const n = this.get(a[0], f);
        if (n < 0 || n >= this.get(a[1], f)) throw new Trap(2, i.line);
        return;
      }
      case 'load': r = (this.get(a[0], f) || EMPTY).data[this.get(a[1], f)]; break;
      case 'store': this.get(a[0], f).data[this.get(a[1], f)] = this.get(a[2], f); return;
      case 'call': this.call(this.module.get(i.callee), a.map(v => this.get(v, f)), i.dst); return;
      case 'print': this.output += i.kind === 'str' ? i.str : format(i.kind, this.get(a[0], f)); return;
      default:
        r = evaluate(i.op, i.t, this.get(a[0], f), a.length > 1 ? this.get(a[1], f) : undefined);
        if (r === undefined) throw new Trap(1, i.line);
    }
    f.regs.set(i.dst, r);
  }
  terminate(f, t) {
    switch (t.op) {
      case 'jmp': return this.enter(t.to);
      case 'br': return this.enter(this.get(t.cond, f) ? t.then : t.else);
      case 'brcmp': return this.enter(evaluate(t.cmp, t.t, this.get(t.args[0], f), this.get(t.args[1], f)) ? t.then : t.else);
      case 'ret': {
        const v = t.value === undefined ? undefined : this.get(t.value, f);
        this.frames.pop();
        if (f.dst && this.frame) this.frame.regs.set(f.dst, v);
        return;
      }
      default: throw new Error(`reached '${t.op}' in ${f.fn.name}`);
    }
  }
}

export function format(kind, v) {
  if (kind === 'float') return formatFloat(v);
  if (kind === 'bool') return v ? 'true' : 'false';
  if (kind === 'char') return String.fromCharCode(v & 0xff);
  return String(v);
}

// Runs to completion. Never throws for a program error; reports it as `trap`.
export function interpret(module, options) {
  const m = new Machine(module, options);
  let trap = null;
  try { while (!m.done) m.step(); } catch (e) { if (!(e instanceof Trap)) throw e; trap = e; }
  return { output: m.output, trap, steps: m.steps, counts: m.counts };
}
