// The intermediate representation: a control-flow graph of basic blocks.
//
// Values are either a string (a virtual register) or a constant { c, t }.
// Instruction: { op, dst?, args, line, t?, elem?, callee?, kind?, str? }
// Terminator:  { op: 'jmp'|'br'|'brcmp'|'ret'|'unreachable', ... }
// Phi:         { op: 'phi', dst, in: { predecessorId: value }, line }

export const isReg = v => typeof v === 'string';
export const isConst = v => typeof v === 'object' && v !== null;
export const konst = (c, t) => ({ c, t });
export const kint = c => konst(c | 0, 'int');
export const kbool = b => konst(b ? 1 : 0, 'bool');
export const isInt = (v, n) => isConst(v) && v.t !== 'float' && (n === undefined || v.c === n);
export const sameValue = (a, b) => a === b || (isConst(a) && isConst(b) && a.t === b.t && Object.is(a.c, b.c));

export class Block {
  constructor(id) { this.id = id; this.phis = []; this.instrs = []; this.term = null; }
}

export class Fn {
  constructor(name, ret) {
    this.name = name;
    this.ret = ret;
    this.params = [];         // register names
    this.blocks = new Map();  // id -> Block, in layout order
    this.types = new Map();   // register -> type
    this.entry = null;
    this.ssa = false;
    this.nextTemp = 1;
    this.labels = new Map();
  }
  temp(type) { return this.define(String(this.nextTemp++), type); }
  define(name, type) { this.types.set(name, type); return name; }
  // A new register derived from an existing one, e.g. x -> x.1
  version(base, type) {
    const root = base.replace(/\.\d+$/, '');
    let n = 1;
    while (this.types.has(`${root}.${n}`)) n++;
    return this.define(`${root}.${n}`, type);
  }
  block(hint) {
    const n = (this.labels.get(hint) ?? 0) + 1;
    this.labels.set(hint, n);
    const id = n === 1 ? hint : `${hint}.${n}`;
    const b = new Block(id);
    this.blocks.set(id, b);
    return b;
  }
  typeOf(v) { return isReg(v) ? this.types.get(v) : v.t; }

  clone() {
    const f = new Fn(this.name, this.ret);
    f.params = [...this.params];
    f.types = new Map(this.types);
    f.entry = this.entry;
    f.ssa = this.ssa;
    f.nextTemp = this.nextTemp;
    f.labels = new Map(this.labels);
    for (const b of this.blocks.values()) {
      const c = new Block(b.id);
      c.phis = b.phis.map(p => ({ ...p, in: { ...p.in } }));
      c.instrs = b.instrs.map(cloneInstr);
      c.term = cloneInstr(b.term);
      f.blocks.set(c.id, c);
    }
    return f;
  }
}
export const cloneInstr = i => (i.args ? { ...i, args: [...i.args] } : { ...i });

// ---- What an instruction does -------------------------------------------------

const PURE = new Set(['add', 'sub', 'mul', 'and', 'or', 'xor', 'shl', 'shr', 'eq', 'ne', 'lt', 'le', 'gt', 'ge',
  'neg', 'not', 'itof', 'ftoi', 'sqrt', 'fabs', 'copy', 'len']);
// Always the same answer for the same inputs, no effects, cannot trap.
export const isPure = i => PURE.has(i.op) ||
  ((i.op === 'div' || i.op === 'rem') && (i.t === 'float' || (isConst(i.args[1]) && i.args[1].c !== 0)));
// Safe to delete when the result is unused.
export const isRemovable = i => isPure(i) || i.op === 'load' || (i.op === 'newarr' && isConst(i.args[0]) && i.args[0].c >= 0);

export const COMPARISONS = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);
export const COMMUTATIVE = new Set(['add', 'mul', 'and', 'or', 'xor', 'eq', 'ne']);
export const SWAPPED = { eq: 'eq', ne: 'ne', lt: 'gt', gt: 'lt', le: 'ge', ge: 'le' };
export const NEGATED = { eq: 'ne', ne: 'eq', lt: 'ge', ge: 'lt', le: 'gt', gt: 'le' };

// The one definition of arithmetic, shared by the constant folder and the
// interpreter. Returns undefined where the program would trap.
export function evaluate(op, t, a, b) {
  if (t === 'float') {
    switch (op) {
      case 'add': return a + b;
      case 'sub': return a - b;
      case 'mul': return a * b;
      case 'div': return a / b;
      case 'neg': return -a;
      case 'sqrt': return Math.sqrt(a);
      case 'fabs': return Math.abs(a);
      case 'ftoi': return Number.isNaN(a) ? 0 : a >= 2147483647 ? 2147483647 : a <= -2147483648 ? -2147483648 : Math.trunc(a) | 0;
    }
  }
  switch (op) {
    case 'add': return (a + b) | 0;
    case 'sub': return (a - b) | 0;
    case 'mul': return Math.imul(a, b);
    case 'div': return b === 0 ? undefined : (a / b) | 0;
    case 'rem': return b === 0 ? undefined : (a % b) | 0;
    case 'and': return a & b;
    case 'or': return a | b;
    case 'xor': return a ^ b;
    case 'shl': return a << b;
    case 'shr': return a >> b;
    case 'neg': return -a | 0;
    case 'not': return a ? 0 : 1;
    case 'itof': return a;
    case 'copy': return a;
    case 'eq': return a === b ? 1 : 0;
    case 'ne': return a !== b ? 1 : 0;
    case 'lt': return a < b ? 1 : 0;
    case 'le': return a <= b ? 1 : 0;
    case 'gt': return a > b ? 1 : 0;
    case 'ge': return a >= b ? 1 : 0;
  }
}

export function formatFloat(v) {
  if (Number.isNaN(v)) return 'nan';
  if (!Number.isFinite(v)) return v > 0 ? 'inf' : '-inf';
  if (Object.is(v, -0)) return '-0.0';
  const s = String(v);
  return /^-?\d+$/.test(s) ? s + '.0' : s;
}

// ---- Walking operands ---------------------------------------------------------

export const termUses = t => (t.op === 'br' ? [t.cond] : t.op === 'brcmp' ? t.args : t.op === 'ret' && t.value !== undefined ? [t.value] : []);
export function mapTermUses(t, f) {
  if (t.op === 'br') t.cond = f(t.cond);
  else if (t.op === 'brcmp') t.args = t.args.map(f);
  else if (t.op === 'ret' && t.value !== undefined) t.value = f(t.value);
}
// Rewrites every use of a register according to `map`, following chains.
export function replaceUses(fn, map) {
  if (!map.size) return;
  const resolve = v => {
    let n = 0;
    while (isReg(v) && map.has(v) && n++ < 10000) v = map.get(v);
    return v;
  };
  for (const b of fn.blocks.values()) {
    for (const p of b.phis) for (const k in p.in) p.in[k] = resolve(p.in[k]);
    for (const i of b.instrs) i.args = i.args.map(resolve);
    mapTermUses(b.term, resolve);
  }
}
export function countUses(fn) {
  const n = new Map();
  const use = v => { if (isReg(v)) n.set(v, (n.get(v) ?? 0) + 1); };
  for (const b of fn.blocks.values()) {
    for (const p of b.phis) for (const k in p.in) use(p.in[k]);
    for (const i of b.instrs) i.args.forEach(use);
    termUses(b.term).forEach(use);
  }
  return n;
}
// register -> { block, instr }
export function definitions(fn) {
  const defs = new Map(fn.params.map(p => [p, { block: fn.entry, instr: { op: 'param', args: [] } }]));
  for (const b of fn.blocks.values()) {
    for (const p of b.phis) defs.set(p.dst, { block: b.id, instr: p });
    for (const i of b.instrs) if (i.dst) defs.set(i.dst, { block: b.id, instr: i });
  }
  return defs;
}
export const countInstrs = fn => {
  let n = 0;
  for (const b of fn.blocks.values()) n += b.phis.length + b.instrs.length + 1;
  return n;
};

// ---- Printing -----------------------------------------------------------------

export function showValue(v) {
  if (isReg(v)) return '%' + v;
  return v.t === 'bool' ? (v.c ? 'true' : 'false') : v.t === 'float' ? formatFloat(v.c) : String(v.c);
}
export function showInstr(i) {
  const a = (i.args ?? []).map(showValue);
  const op = i.t === 'float' && i.op !== 'ftoi' && i.op !== 'sqrt' && i.op !== 'fabs' ? 'f' + i.op : i.op;
  const lhs = i.dst ? `%${i.dst} = ` : '';
  switch (i.op) {
    case 'phi': return `${lhs}phi ${Object.entries(i.in).map(([p, v]) => `[${p}: ${showValue(v)}]`).join(', ')}`;
    case 'copy': return lhs + a[0];
    case 'call': return `${lhs}call ${i.callee}(${a.join(', ')})`;
    case 'newarr': return `${lhs}new ${i.elem}[${a[0]}]`;
    case 'load': return `${lhs}load ${i.elem} ${a[0]}[${a[1]}]`;
    case 'store': return `store ${i.elem} ${a[0]}[${a[1]}], ${a[2]}`;
    case 'check': return `check ${a[0]} in 0..${a[1]}`;
    case 'print': return i.kind === 'str' ? `print ${JSON.stringify(i.str)}` : `print.${i.kind} ${a[0]}`;
    default: return `${lhs}${op} ${a.join(', ')}`;
  }
}
export function showTerm(t) {
  switch (t.op) {
    case 'jmp': return `jmp ${t.to}`;
    case 'br': return `br ${showValue(t.cond)} ? ${t.then} : ${t.else}`;
    case 'brcmp': return `br ${t.t === 'float' ? 'f' : ''}${t.cmp} ${showValue(t.args[0])}, ${showValue(t.args[1])} ? ${t.then} : ${t.else}`;
    case 'ret': return t.value === undefined ? 'ret' : `ret ${showValue(t.value)}`;
    default: return t.op;
  }
}
// Lines with their source position, for the visualiser.
export function fnLines(fn) {
  const out = [{ text: `fn ${fn.name}(${fn.params.map(p => `%${p}: ${fn.types.get(p)}`).join(', ')})${fn.ret === 'void' ? '' : ': ' + fn.ret}`, kind: 'head' }];
  for (const b of fn.blocks.values()) {
    out.push({ text: b.id + ':', kind: 'label', block: b.id });
    for (const p of b.phis) out.push({ text: '  ' + showInstr(p), kind: 'phi', line: p.line, block: b.id });
    for (const i of b.instrs) out.push({ text: '  ' + showInstr(i), kind: 'instr', line: i.line, block: b.id });
    out.push({ text: '  ' + showTerm(b.term), kind: 'term', line: b.term.line, block: b.id });
  }
  return out;
}
export const showFn = fn => fnLines(fn).map(l => l.text).join('\n');
