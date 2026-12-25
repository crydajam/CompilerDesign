// Stage 7b. RISC-V (RV32IMD) assembly from allocated IR, plus a simulator.
//
// Conventions: arguments in a0-a7 / fa0-fa7, result in a0 / fa0. The allocator
// hands out t3-t6, s1-s11 and their float counterparts. t0-t2 and ft0-ft2 stay
// free as scratch for constants, addresses and spilled values. System calls use
// the RARS numbers (1 print int, 3 print double, 4 string, 9 sbrk, 10 exit, 11 char).

import { isReg, isConst, formatFloat, COMPARISONS, SWAPPED, NEGATED } from './ir.js';
import { allocate, fuseBranches } from './regalloc.js';
import { liveness } from './analysis.js';
import { destroySSA } from './ssa.js';
import { Trap, HEAP_LIMIT, elemSize } from './interp.js';

const saved = name => ({ name, calleeSaved: true }), temporary = name => ({ name, calleeSaved: false });
export const INT_POOL = [saved('s1'), temporary('t3'), saved('s2'), temporary('t4'), saved('s3'), temporary('t5'), saved('s4'), temporary('t6'),
  ...['s5', 's6', 's7', 's8', 's9', 's10', 's11'].map(saved)];
export const FLOAT_POOL = [saved('fs0'), temporary('ft3'), saved('fs1'), temporary('ft4'), saved('fs2'), temporary('ft5'), saved('fs3'), temporary('ft6'),
  ...['fs4', 'fs5', 'fs6', 'fs7', 'fs8', 'fs9', 'fs10', 'fs11'].map(saved)];

const fits = n => n >= -2048 && n <= 2047;

// A function may be called 's1' or '_start'. The suffix keeps its symbol apart
// from registers and from our own labels; no source name contains a dot.
const RESERVED = /^(_start|__\w+|(str|dbl)_\d+|zero|ra|sp|gp|tp|fp|f?[xast]\d+|f\d+)$/;
const symbol = name => (RESERVED.test(name) ? `${name}.fn` : name);

export function emitRiscv(module, { registers = INT_POOL.length } = {}) {
  const lines = [];      // { label } | { m, ops, line } | { directive } | { comment }
  const strings = new Map(), doubles = new Map();
  const allocations = new Map();
  let traps = [];

  const op = (m, ...ops) => lines.push({ m, ops, line: at });
  const label = text => lines.push({ label: text });
  let at;
  const stringLabel = s => { if (!strings.has(s)) strings.set(s, `str_${strings.size}`); return strings.get(s); };
  const doubleLabel = v => { const k = Object.is(v, -0) ? '-0' : String(v); if (!doubles.has(k)) doubles.set(k, { name: `dbl_${doubles.size}`, v }); return doubles.get(k).name; };

  label('_start');
  op('call', 'main');
  op('li', 'a7', 10);
  op('ecall');
  for (const original of module.values()) emitFunction(original);
  emitRuntime();
  return { lines, strings, doubles, allocations, text: print(lines, strings, doubles) };

  function emitFunction(original) {
    const fn = original.clone();
    destroySSA(fn);
    fuseBranches(fn);
    const ints = allocate(fn, false, INT_POOL.slice(0, registers));
    const floats = allocate(fn, true, FLOAT_POOL.slice(0, Math.min(registers + 1, FLOAT_POOL.length)));
    allocations.set(fn.name, { ints, floats, fn });
    traps = [];
    const isF = v => fn.typeOf(v) === 'float';
    const alloc = v => (isF(v) ? floats : ints);
    const regOf = v => { const a = alloc(v), c = a.colorOf(v); return c === undefined ? null : a.registers[c].name; };

    // Frame: [spill floats][spill ints][saved floats][saved ints][ra]
    const calls = [...fn.blocks.values()].some(b => b.instrs.some(i => i.op === 'call' || i.op === 'newarr' || (i.op === 'print' && i.kind === 'bool')));
    const used = a => [...a.used].sort((x, y) => x - y).map(c => a.registers[c]).filter(r => r.calleeSaved).map(r => r.name);
    let size = 0;
    const slot = n => { const o = size; size += n; return o; };
    const floatSpills = floats.spilled.map(() => slot(8));
    const savedFloats = used(floats).map(r => [r, slot(8)]);
    const intSpills = ints.spilled.map(() => slot(4));
    const savedInts = used(ints).map(r => [r, slot(4)]);
    if (calls) savedInts.push(['ra', slot(4)]);
    size = (size + 15) & ~15;
    const spillOffset = v => (isF(v) ? floatSpills[floats.slotOf(v)] : intSpills[ints.slotOf(v)]);
    // Loads or stores a frame slot. A far slot needs its address in a register:
    // the one being loaded, or t2, which never holds a live value at these points.
    const frame = (m, r, offset) => {
      if (fits(offset)) return op(m, r, `${offset}(sp)`);
      const t = m === 'lw' ? r : 't2';
      op('li', t, offset);
      op('add', t, 'sp', t);
      op(m, r, `0(${t})`);
    };
    const moveStack = n => {
      if (!n) return;
      if (fits(n)) return op('addi', 'sp', 'sp', n);
      op('li', 't2', n);
      op('add', 'sp', 'sp', 't2');
    };

    // Puts a value in a register, using `scratch` for constants and spills.
    const read = (v, scratch) => {
      if (isConst(v)) {
        if (v.t !== 'float') { if (v.c === 0) return 'zero'; op('li', scratch, v.c); return scratch; }
        loadDouble(scratch, v.c);
        return scratch;
      }
      const r = regOf(v);
      if (r) return r;
      frame(isF(v) ? 'fld' : 'lw', scratch, spillOffset(v));
      return scratch;
    };
    const loadDouble = (rd, v) => {
      if (Number.isInteger(v) && Math.abs(v) < 2048 && !Object.is(v, -0)) {
        if (v) op('li', 't0', v);
        op('fcvt.d.w', rd, v ? 't0' : 'zero');
      } else { op('la', 't0', doubleLabel(v)); op('fld', rd, '0(t0)'); }
    };
    const target = dst => regOf(dst) ?? (isF(dst) ? 'ft0' : 't0');
    const finish = dst => { if (!regOf(dst) && alloc(dst).slotOf(dst) !== undefined) frame(isF(dst) ? 'fsd' : 'sw', target(dst), spillOffset(dst)); };
    const move = (rd, rs, f) => { if (rd !== rs) op(f ? 'fmv.d' : 'mv', rd, rs); };
    const trapLabel = (code, line) => {
      let t = traps.find(t => t.code === code && t.line === line);
      if (!t) traps.push(t = { code, line, name: `${fn.name}.trap_${traps.length}` });
      return t.name;
    };
    const blockLabel = id => `${fn.name}.${id}`;

    at = undefined;
    label(symbol(fn.name));
    moveStack(-size);
    for (const [r, o] of savedInts) frame('sw', r, o);
    for (const [r, o] of savedFloats) frame('fsd', r, o);
    const liveAtEntry = liveness(fn).liveIn.get(fn.entry);
    let ai = 0, af = 0;
    for (const p of fn.params) {
      const from = isF(p) ? `fa${af++}` : `a${ai++}`;
      if (!liveAtEntry.has(p)) continue; // its register may belong to another value here
      if (regOf(p)) move(regOf(p), from, isF(p));
      else if (alloc(p).slotOf(p) !== undefined) frame(isF(p) ? 'fsd' : 'sw', from, spillOffset(p));
    }

    const order = [...fn.blocks.values()];
    order.forEach((b, n) => {
      const next = order[n + 1]?.id;
      label(blockLabel(b.id));
      for (const i of b.instrs) { at = i.line; instruction(i); }
      at = b.term.line;
      terminator(b.term, next);
    });
    for (const t of traps) {
      label(t.name);
      at = t.line;
      op('li', 'a0', t.code);
      op('li', 'a1', t.line);
      op('j', '__trap');
    }

    function terminator(t, next) {
      const jump = id => { if (id !== next) op('j', blockLabel(id)); };
      if (t.op === 'jmp') jump(t.to);
      else if (t.op === 'br') {
        const c = read(t.cond, 't0');
        if (t.then === next) op('beqz', c, blockLabel(t.else));
        else { op('bnez', c, blockLabel(t.then)); jump(t.else); }
      } else if (t.op === 'brcmp') {
        if (t.t === 'float') {
          const positive = floatCompare(t.cmp, 't0', t.args);
          const [yes, no] = positive ? ['bnez', 'beqz'] : ['beqz', 'bnez'];
          if (t.then === next) op(no, 't0', blockLabel(t.else));
          else { op(yes, 't0', blockLabel(t.then)); jump(t.else); }
          return;
        }
        const a = read(t.args[0], 't0'), b = read(t.args[1], 't1');
        const invert = t.then === next;
        op('b' + (invert ? NEGATED[t.cmp] : t.cmp), a, b, blockLabel(invert ? t.else : t.then));
        if (!invert) jump(t.else);
      } else if (t.op === 'ret') {
        if (t.value !== undefined) {
          const f = isF(t.value);
          if (isConst(t.value)) f ? loadDouble('fa0', t.value.c) : op('li', 'a0', t.value.c);
          else move(f ? 'fa0' : 'a0', read(t.value, f ? 'ft0' : 't0'), f);
        }
        for (const [r, o] of savedFloats) frame('fld', r, o);
        for (const [r, o] of savedInts) frame('lw', r, o);
        moveStack(size);
        op('ret');
      } else op('ebreak');
    }

    // Leaves 0/1 in rd. Returns false when the sense is inverted (for !=).
    function floatCompare(cmp, rd, [x, y]) {
      let a = read(x, 'ft0'), b = read(y, 'ft1');
      if (cmp === 'gt' || cmp === 'ge') { [a, b] = [b, a]; cmp = SWAPPED[cmp]; }
      op({ eq: 'feq.d', ne: 'feq.d', lt: 'flt.d', le: 'fle.d' }[cmp], rd, a, b);
      return cmp !== 'ne';
    }

    function instruction(i) {
      const a = i.args, d = i.dst;
      switch (i.op) {
        case 'copy': {
          if (isConst(a[0]) && !isF(d)) { op('li', target(d), a[0].c); return finish(d); }
          if (isConst(a[0])) { loadDouble(target(d), a[0].c); return finish(d); }
          move(target(d), read(a[0], target(d)), isF(d));
          return finish(d);
        }
        case 'call': {
          let ai = 0, af = 0;
          for (const v of a) {
            const f = isF(v), rd = f ? `fa${af++}` : `a${ai++}`;
            if (isConst(v)) f ? loadDouble(rd, v.c) : op('li', rd, v.c);
            else move(rd, read(v, rd), f);
          }
          op('call', symbol(i.callee));
          if (d) { move(target(d), isF(d) ? 'fa0' : 'a0', isF(d)); finish(d); }
          return;
        }
        case 'newarr': {
          const n = read(a[0], 't0');
          move('a0', n);
          op('li', 'a1', elemSize(i.elem));
          op('li', 'a2', i.line);
          op('call', '__new');
          move(target(d), 'a0');
          return finish(d);
        }
        case 'len': op('lw', target(d), `0(${read(a[0], 't0')})`); return finish(d);
        case 'check': op('bgeu', read(a[0], 't0'), read(a[1], 't1'), trapLabel(2, i.line)); return;
        case 'load': case 'store': {
          const f = i.elem === 'float', shift = f ? 3 : 2;
          const base = read(a[0], 't1');
          let where;
          if (isConst(a[1]) && fits(8 + (a[1].c << shift))) where = `${8 + (a[1].c << shift)}(${base})`;
          else {
            op('slli', 't0', read(a[1], 't0'), shift);
            op('add', 't0', base, 't0');
            where = '8(t0)';
          }
          if (i.op === 'load') { op(f ? 'fld' : 'lw', target(d), where); return finish(d); }
          if (isConst(a[2]) && f && !(a[2].c === 0 && !Object.is(a[2].c, -0))) { // loading the constant needs t0
            if (where === '8(t0)') { op('mv', 't2', 't0'); where = '8(t2)'; }
          }
          op(f ? 'fsd' : 'sw', read(a[2], f ? 'ft0' : 't2'), where);
          return;
        }
        case 'print': {
          if (i.kind === 'str') { // system call 4 stops at a NUL, so those are printed as characters
            i.str.split('\0').forEach((part, n) => {
              if (n) { op('li', 'a0', 0); op('li', 'a7', 11); op('ecall'); }
              if (part) { op('la', 'a0', stringLabel(part)); op('li', 'a7', 4); op('ecall'); }
            });
            return;
          }
          if (i.kind === 'float') {
            if (isConst(a[0])) loadDouble('fa0', a[0].c); else move('fa0', read(a[0], 'fa0'), true);
            op('li', 'a7', 3);
          } else if (i.kind === 'bool') {
            const v = read(a[0], 't0');
            stringLabel('true'); stringLabel('false');
            move('a0', v);
            op('call', '__bool');
            return;
          } else {
            if (isConst(a[0])) op('li', 'a0', a[0].c); else move('a0', read(a[0], 'a0'));
            op('li', 'a7', i.kind === 'char' ? 11 : 1);
          }
          op('ecall');
          return;
        }
        case 'itof': op('fcvt.d.w', target(d), read(a[0], 't0')); return finish(d);
        case 'ftoi': { // NaN becomes 0: mask the result with -(x == x)
          const x = read(a[0], 'ft0');
          op('feq.d', 't1', x, x);
          op('neg', 't1', 't1');
          op('fcvt.w.d', 't0', x, 'rtz');
          op('and', target(d), 't0', 't1');
          return finish(d);
        }
      }
      if (i.t === 'float') {
        if (COMPARISONS.has(i.op)) {
          const positive = floatCompare(i.op, target(d), a);
          if (!positive) op('xori', target(d), target(d), 1);
          return finish(d);
        }
        const name = { add: 'fadd.d', sub: 'fsub.d', mul: 'fmul.d', div: 'fdiv.d', neg: 'fneg.d', sqrt: 'fsqrt.d', fabs: 'fabs.d' }[i.op];
        const x = read(a[0], 'ft0');
        op(name, target(d), x, ...(a.length > 1 ? [read(a[1], 'ft1')] : []));
        return finish(d);
      }
      const rd = target(d);
      const small = isConst(a[1]) && fits(a[1].c);
      const immediate = { add: 'addi', and: 'andi', or: 'ori', xor: 'xori', shl: 'slli', shr: 'srai', lt: 'slti' }[i.op];
      if (small && immediate) {
        op(immediate, rd, read(a[0], 't0'), i.op === 'shl' || i.op === 'shr' ? a[1].c & 31 : a[1].c);
        return finish(d);
      }
      const x = read(a[0], 't0');
      if (i.op === 'neg') { op('neg', rd, x); return finish(d); }
      if (i.op === 'not') { op('xori', rd, x, 1); return finish(d); }
      const y = read(a[1], 't1');
      switch (i.op) {
        case 'div': case 'rem':
          if (!isConst(a[1]) || a[1].c === 0) op('beqz', y, trapLabel(1, i.line));
          op(i.op, rd, x, y); break;
        case 'eq': op('xor', 't2', x, y); op('seqz', rd, 't2'); break;
        case 'ne': op('xor', 't2', x, y); op('snez', rd, 't2'); break;
        case 'lt': op('slt', rd, x, y); break;
        case 'gt': op('slt', rd, y, x); break;
        case 'le': op('slt', rd, y, x); op('xori', rd, rd, 1); break;
        case 'ge': op('slt', rd, x, y); op('xori', rd, rd, 1); break;
        default: op({ add: 'add', sub: 'sub', mul: 'mul', and: 'and', or: 'or', xor: 'xor', shl: 'sll', shr: 'sra' }[i.op], rd, x, y);
      }
      finish(d);
    }
  }

  function emitRuntime() {
    at = undefined;
    const text = [...lines].filter(l => l.m === 'call').map(l => l.ops[0]);
    if (text.includes('__bool')) {
      label('__bool');
      op('mv', 't0', 'a0');
      op('la', 'a0', stringLabel('false'));
      op('beqz', 't0', '__bool.print');
      op('la', 'a0', stringLabel('true'));
      label('__bool.print');
      op('li', 'a7', 4); op('ecall'); op('ret');
    }
    if (text.includes('__new')) { // a0 = length, a1 = element size, a2 = source line
      label('__new');
      op('mv', 't0', 'a0');
      op('blt', 't0', 'zero', '__new.negative');
      op('li', 't1', HEAP_LIMIT / 4);
      op('blt', 't1', 't0', '__new.full');
      op('mul', 'a0', 't0', 'a1');
      op('addi', 'a0', 'a0', 15);
      op('andi', 'a0', 'a0', -8);
      op('li', 'a7', 9);
      op('ecall');
      op('sw', 't0', '0(a0)');
      op('ret');
      label('__new.negative');
      op('li', 'a0', 3); op('mv', 'a1', 'a2'); op('j', '__trap');
      label('__new.full');
      op('li', 'a0', 4); op('mv', 'a1', 'a2'); op('j', '__trap');
    }
    if (lines.some(l => l.m === 'j' && l.ops[0] === '__trap')) {
      label('__trap'); // exit code = trap number, a1 = source line
      op('li', 'a7', 93);
      op('ecall');
    }
  }
}

function print(lines, strings, doubles) {
  const out = ['    .data'];
  for (const { name, v } of doubles.values()) out.push('    .align 3', `${name}: .double ${formatFloat(v)}`);
  for (const [s, name] of strings) out.push(`${name}: .asciz ${asmString(s)}`);
  out.push('    .text', '    .globl _start');
  for (const l of lines) out.push(l.label ? `${l.label}:` : formatInstr(l));
  return out.join('\n') + '\n';
}
const asmString = s => '"' + [...s].map(c => (c === '"' || c === '\\' ? '\\' + c : c === '\n' ? '\\n' : c === '\t' ? '\\t' :
  c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126 ? [...new TextEncoder().encode(c)].map(b => '\\' + b.toString(8).padStart(3, '0')).join('') : c)).join('') + '"';
export const formatInstr = l => `    ${l.m.padEnd(9)}${l.ops.join(', ')}`.trimEnd();

// ---- Simulator ------------------------------------------------------------------

export const CYCLES = { mul: 3, div: 20, rem: 20, lw: 2, sw: 2, fld: 2, fsd: 2, 'fadd.d': 4, 'fsub.d': 4, 'fmul.d': 5, 'fdiv.d': 20, 'fsqrt.d': 20, 'fcvt.d.w': 2, 'fcvt.w.d': 2 };
const REGS = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7',
  's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];
const FREGS = ['ft0', 'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7', 'fs0', 'fs1', 'fa0', 'fa1', 'fa2', 'fa3', 'fa4', 'fa5', 'fa6', 'fa7',
  'fs2', 'fs3', 'fs4', 'fs5', 'fs6', 'fs7', 'fs8', 'fs9', 'fs10', 'fs11', 'ft8', 'ft9', 'ft10', 'ft11'];

export function simulate(program, { maxCycles = Infinity } = {}) {
  const OPS = simulate.ops ??= Object.fromEntries(['add', 'addi', 'sub', 'mul', 'div', 'rem', 'and', 'andi', 'or', 'ori', 'xor', 'xori', 'sll', 'slli', 'sra', 'srai',
    'slt', 'slti', 'seqz', 'snez', 'neg', 'mv', 'li', 'la', 'lw', 'sw', 'fld', 'fsd', 'beq', 'bne', 'blt', 'bge', 'bgt', 'ble', 'bgeu', 'beqz', 'bnez', 'j', 'call', 'ret', 'ecall', 'ebreak',
    'fadd.d', 'fsub.d', 'fmul.d', 'fdiv.d', 'fsqrt.d', 'fabs.d', 'fneg.d', 'fmv.d', 'feq.d', 'flt.d', 'fle.d', 'fcvt.d.w', 'fcvt.w.d'].map((m, n) => [m, n]));
  // Decode: labels to instruction numbers, registers to indexes, data to addresses.
  const labels = new Map(), code = [];
  for (const l of program.lines) l.label ? labels.set(l.label, code.length) : code.push(l);
  const names = new Map(); // op number -> name is only needed for errors
  // Layout: constants, then a 1 MB stack, then the heap, which grows on demand.
  const STACK_SIZE = 1 << 20, dataSize = 16 + 8 * (program.doubles.size + program.strings.size);
  const STACK_LIMIT = (dataSize + 4095) & ~4095, STACK_TOP = STACK_LIMIT + STACK_SIZE;
  let mem = new DataView(new ArrayBuffer(STACK_TOP + 4096));
  const reserve = end => {
    if (end <= mem.byteLength) return;
    const bigger = new Uint8Array(Math.max(end, mem.byteLength * 2));
    bigger.set(new Uint8Array(mem.buffer));
    mem = new DataView(bigger.buffer);
  };
  let top = 16;
  const data = new Map(), text = new Map();
  for (const { name, v } of program.doubles.values()) { data.set(name, top); mem.setFloat64(top, v, true); top += 8; }
  for (const [s, name] of program.strings) { data.set(name, top); text.set(top, s); top += 8; }
  const n = code.length;
  const O = new Int32Array(n), A = new Int32Array(n), B = new Int32Array(n), C = new Int32Array(n), W = new Int32Array(n);
  const operand = o => {
    if (typeof o === 'number') return o;
    let r = REGS.indexOf(o); if (r >= 0) return r;
    r = FREGS.indexOf(o); if (r >= 0) return r;
    if (labels.has(o)) return labels.get(o);
    if (data.has(o)) return data.get(o);
    return 0;
  };
  code.forEach((l, k) => {
    if (!(l.m in OPS)) throw new Error(`simulator does not know '${l.m}'`);
    O[k] = OPS[l.m]; names.set(O[k], l.m); W[k] = CYCLES[l.m] ?? 1;
    const memory = typeof l.ops[1] === 'string' && /^(-?\d+)\((\w+)\)$/.exec(l.ops[1]);
    A[k] = operand(l.ops[0]);
    if (memory) { B[k] = REGS.indexOf(memory[2]); C[k] = Number(memory[1]); } else { B[k] = operand(l.ops[1]); C[k] = operand(l.ops[2]); }
  });
  const hits = new Float64Array(n);
  const x = new Int32Array(32), f = new Float64Array(32);
  x[2] = STACK_TOP;
  let pc = 0, cycles = 0, output = '', heap = STACK_TOP + 16, trap = null, used = 0;
  const m = OPS;
  try {
    run: for (;;) {
      const k = pc++;
      const a = A[k], b = B[k], c = C[k];
      hits[k]++;
      cycles += W[k];
      if (cycles > maxCycles) throw new Trap(5);
      switch (O[k]) {
        case m.add: x[a] = x[b] + x[c]; if (a === 2 && x[2] < STACK_LIMIT) throw new Trap(6); break;
        case m.addi: x[a] = x[b] + c; if (a === 2 && x[2] < STACK_LIMIT) throw new Trap(6); break;
        case m.sub: x[a] = x[b] - x[c]; break;
        case m.mul: x[a] = Math.imul(x[b], x[c]); break;
        case m.div: x[a] = x[c] === 0 ? -1 : x[b] / x[c]; break;
        case m.rem: x[a] = x[c] === 0 ? x[b] : x[b] % x[c]; break;
        case m.and: x[a] = x[b] & x[c]; break;
        case m.andi: x[a] = x[b] & c; break;
        case m.or: x[a] = x[b] | x[c]; break;
        case m.ori: x[a] = x[b] | c; break;
        case m.xor: x[a] = x[b] ^ x[c]; break;
        case m.xori: x[a] = x[b] ^ c; break;
        case m.sll: x[a] = x[b] << x[c]; break;
        case m.slli: x[a] = x[b] << c; break;
        case m.sra: x[a] = x[b] >> x[c]; break;
        case m.srai: x[a] = x[b] >> c; break;
        case m.slt: x[a] = x[b] < x[c] ? 1 : 0; break;
        case m.slti: x[a] = x[b] < c ? 1 : 0; break;
        case m.seqz: x[a] = x[b] === 0 ? 1 : 0; break;
        case m.snez: x[a] = x[b] !== 0 ? 1 : 0; break;
        case m.neg: x[a] = -x[b]; break;
        case m.mv: x[a] = x[b]; break;
        case m.li: case m.la: x[a] = b; break;
        case m.lw: x[a] = mem.getInt32(x[b] + c, true); break;
        case m.sw: mem.setInt32(x[b] + c, x[a], true); break;
        case m.fld: f[a] = mem.getFloat64(x[b] + c, true); break;
        case m.fsd: mem.setFloat64(x[b] + c, f[a], true); break;
        case m.beq: if (x[a] === x[b]) { pc = c; cycles++; } break;
        case m.bne: if (x[a] !== x[b]) { pc = c; cycles++; } break;
        case m.blt: if (x[a] < x[b]) { pc = c; cycles++; } break;
        case m.bge: if (x[a] >= x[b]) { pc = c; cycles++; } break;
        case m.bgt: if (x[a] > x[b]) { pc = c; cycles++; } break;
        case m.ble: if (x[a] <= x[b]) { pc = c; cycles++; } break;
        case m.bgeu: if (x[a] >>> 0 >= x[b] >>> 0) { pc = c; cycles++; } break;
        case m.beqz: if (x[a] === 0) { pc = b; cycles++; } break;
        case m.bnez: if (x[a] !== 0) { pc = b; cycles++; } break;
        case m.j: pc = a; cycles++; break;
        case m.call: x[1] = pc; pc = a; cycles++; break;
        case m.ret: pc = x[1]; cycles++; break;
        case m['fadd.d']: f[a] = f[b] + f[c]; break;
        case m['fsub.d']: f[a] = f[b] - f[c]; break;
        case m['fmul.d']: f[a] = f[b] * f[c]; break;
        case m['fdiv.d']: f[a] = f[b] / f[c]; break;
        case m['fsqrt.d']: f[a] = Math.sqrt(f[b]); break;
        case m['fabs.d']: f[a] = Math.abs(f[b]); break;
        case m['fneg.d']: f[a] = -f[b]; break;
        case m['fmv.d']: f[a] = f[b]; break;
        case m['feq.d']: x[a] = f[b] === f[c] ? 1 : 0; break;
        case m['flt.d']: x[a] = f[b] < f[c] ? 1 : 0; break;
        case m['fle.d']: x[a] = f[b] <= f[c] ? 1 : 0; break;
        case m['fcvt.d.w']: f[a] = x[b]; break;
        case m['fcvt.w.d']: { const v = f[b]; x[a] = Number.isNaN(v) || v >= 2147483647 ? 2147483647 : v <= -2147483648 ? -2147483648 : v; break; }
        case m.ecall:
          switch (x[17]) {
            case 1: output += x[10]; break;
            case 3: output += formatFloat(f[10]); break;
            case 4: output += text.get(x[10]); break;
            case 11: output += String.fromCharCode(x[10] & 0xff); break;
            case 9: { const p = heap; used += x[10]; if (x[10] < 0 || used > HEAP_LIMIT) throw new Trap(4, x[12]); heap += x[10]; reserve(heap); x[10] = p; break; }
            case 10: break run;
            case 93: throw new Trap(x[10], x[11]);
          }
          break;
        default: throw new Error(`simulator stopped at '${names.get(O[k])}'`);
      }
      x[0] = 0;
    }
  } catch (e) { if (!(e instanceof Trap)) throw e; trap = e; }
  let instrs = 0, memory = 0;
  code.forEach((l, k) => { instrs += hits[k]; if (['lw', 'sw', 'fld', 'fsd'].includes(l.m)) memory += hits[k]; });
  return { output, trap, cycles, instrs, memory, size: code.length };
}
