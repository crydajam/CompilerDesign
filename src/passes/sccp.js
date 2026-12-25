import { isConst, isReg, evaluate, konst, showValue, replaceUses, isPure } from '../ir.js';
import { removeUnreachable, successors } from '../analysis.js';

// Sparse conditional constant propagation (Wegman and Zadeck).
// Lattice per register: undefined (no evidence yet) -> constant -> VARIES.
// Values and reachability are solved together, so a branch that can never be
// taken does not spoil the constants that meet after it.
const VARIES = Symbol('varies');

export function sccp(fn, note) {
  const value = new Map(fn.params.map(p => [p, VARIES]));
  const uses = new Map(); // register -> [[instr, block]]
  const track = (v, i, b) => { if (isReg(v)) { if (!uses.has(v)) uses.set(v, []); uses.get(v).push([i, b]); } };
  for (const b of fn.blocks.values()) {
    for (const p of b.phis) Object.values(p.in).forEach(v => track(v, p, b));
    for (const i of b.instrs) i.args.forEach(v => track(v, i, b));
    if (b.term.op === 'br') track(b.term.cond, b.term, b);
  }
  const edges = new Set(), reached = new Set();
  const flow = [[null, fn.entry]], ssa = [];
  const get = v => (isConst(v) ? v : value.get(v));
  const raise = (dst, v) => {
    const old = value.get(dst);
    if (old === VARIES || v === undefined) return;
    if (old !== undefined && v !== VARIES && Object.is(old.c, v.c)) return;
    value.set(dst, old === undefined ? v : VARIES);
    ssa.push(dst);
  };
  const visit = (i, b) => {
    if (i.op === 'phi') {
      let meet;
      for (const p in i.in) {
        if (!edges.has(`${p}>${b.id}`)) continue;
        const v = get(i.in[p]);
        if (v === undefined) continue;
        meet = meet === undefined ? v : v === VARIES || meet === VARIES || !Object.is(meet.c, v.c) ? VARIES : meet;
      }
      return raise(i.dst, meet);
    }
    if (i === b.term) {
      if (i.op !== 'br') return successors(b).forEach(s => flow.push([b.id, s]));
      const c = get(i.cond);
      if (c === undefined) return;
      if (c === VARIES) { flow.push([b.id, i.then], [b.id, i.else]); return; }
      flow.push([b.id, c.c ? i.then : i.else]);
      return;
    }
    if (!i.dst) return;
    if (!isPure(i) && i.op !== 'div' && i.op !== 'rem' || i.op === 'len') return raise(i.dst, VARIES);
    const args = i.args.map(get);
    if (args.includes(undefined)) return;
    if (args.includes(VARIES)) return raise(i.dst, VARIES);
    const r = evaluate(i.op, i.t, args[0].c, args[1]?.c);
    raise(i.dst, r === undefined ? VARIES : konst(r, fn.types.get(i.dst)));
  };
  while (flow.length || ssa.length) {
    if (ssa.length) {
      for (const [i, b] of uses.get(ssa.pop()) ?? []) if (reached.has(b.id)) visit(i, b);
      continue;
    }
    const [from, to] = flow.pop();
    const key = `${from}>${to}`;
    if (edges.has(key)) continue;
    edges.add(key);
    const b = fn.blocks.get(to);
    b.phis.forEach(p => visit(p, b));
    if (reached.has(to)) continue;
    reached.add(to);
    b.instrs.forEach(i => visit(i, b));
    visit(b.term, b);
  }

  // Apply what was proved.
  const map = new Map();
  for (const b of fn.blocks.values()) {
    if (!reached.has(b.id)) continue;
    const known = i => {
      const v = i.dst && value.get(i.dst);
      if (!v || v === VARIES) return false;
      map.set(i.dst, v);
      note(`%${i.dst} is always ${showValue(v)}`, i.line);
      return true;
    };
    b.phis = b.phis.filter(p => !known(p));
    b.instrs = b.instrs.filter(i => !known(i));
  }
  replaceUses(fn, map);
  for (const b of fn.blocks.values()) {
    const t = b.term;
    if (!reached.has(b.id) || t.op !== 'br' || !isConst(t.cond)) continue;
    const to = t.cond.c ? t.then : t.else, lost = t.cond.c ? t.else : t.then;
    b.term = { op: 'jmp', to, line: t.line };
    if (lost !== to) for (const p of fn.blocks.get(lost).phis) delete p.in[b.id];
    note(`the condition in ${b.id} is always ${!!t.cond.c}, so it always goes to ${to}`, t.line);
  }
  // Later passes rely on dominators, which unreachable blocks do not have.
  removeUnreachable(fn);
}
