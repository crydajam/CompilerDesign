// Stage 6. Register allocation by graph colouring (Chaitin-Briggs).
//
//   build     two values interfere if one is written while the other is live
//   coalesce  merge the two sides of a copy when that is provably safe
//   simplify  repeatedly remove a node with fewer than K neighbours
//   select    put nodes back in reverse order, giving each a free colour
//
// A node that finds no free colour is spilled to the stack.

import { isReg, termUses, COMPARISONS, countUses } from './ir.js';
import { liveness, loopDepths } from './analysis.js';

export const isFloat = t => t === 'float';

// Joins `c = lt a, b` with a following `br c` so no register holds the bool.
export function fuseBranches(fn) {
  const uses = countUses(fn);
  for (const b of fn.blocks.values()) {
    if (b.term.op !== 'br' || !isReg(b.term.cond) || uses.get(b.term.cond) !== 1) continue;
    const at = b.instrs.findLastIndex(i => i.dst === b.term.cond);
    const cmp = b.instrs[at];
    if (!cmp || !COMPARISONS.has(cmp.op)) continue;
    if (b.instrs.slice(at + 1).some(i => i.dst && cmp.args.includes(i.dst))) continue;
    b.instrs.splice(at, 1);
    b.term = { op: 'brcmp', cmp: cmp.op, t: cmp.t, args: cmp.args, then: b.term.then, else: b.term.else, line: b.term.line };
  }
}

// `registers` is an ordered list of { name, calleeSaved } or null for no limit.
export function allocate(fn, wantFloat, registers) {
  const K = registers ? registers.length : Infinity;
  const inClass = v => isReg(v) && isFloat(fn.types.get(v)) === wantFloat;
  const live = liveness(fn), depth = loopDepths(fn);
  const adj = new Map(), cost = new Map(), crossesCall = new Set(), moves = [];
  const node = v => { if (!adj.has(v)) { adj.set(v, new Set()); cost.set(v, 0); } return adj.get(v); };
  const edge = (a, b) => { if (a !== b) { node(a).add(b); node(b).add(a); } };

  for (const b of fn.blocks.values()) {
    const now = new Set([...live.liveOut.get(b.id)].filter(inClass));
    const weight = 10 ** Math.min(6, depth.get(b.id));
    const use = v => { if (inClass(v)) { node(v); cost.set(v, cost.get(v) + weight); now.add(v); } };
    termUses(b.term).forEach(use);
    for (let n = b.instrs.length - 1; n >= 0; n--) {
      const i = b.instrs[n];
      if (i.dst && inClass(i.dst)) {
        node(i.dst);
        cost.set(i.dst, cost.get(i.dst) + weight);
        const isMove = i.op === 'copy' && inClass(i.args[0]);
        for (const v of now) if (!(isMove && v === i.args[0])) edge(i.dst, v);
        now.delete(i.dst);
        if (isMove) moves.push([i.dst, i.args[0]]);
      }
      if (i.op === 'call') for (const v of now) crossesCall.add(v);
      i.args.forEach(use);
    }
  }
  const params = fn.params.filter(p => inClass(p) && live.liveIn.get(fn.entry).has(p));
  for (const a of params) { node(a); for (const b of params) edge(a, b); }

  const graph = new Map([...adj].map(([k, s]) => [k, new Set(s)])); // for display
  const steps = [];

  // Conservative coalescing (Briggs): the merged node must have fewer than K
  // neighbours of significant degree.
  const alias = new Map();
  const find = v => { while (alias.has(v)) v = alias.get(v); return v; };
  for (let changed = true; changed;) {
    changed = false;
    for (const [x, y] of moves) {
      let a = find(x), b = find(y);
      if (a === b || adj.get(a).has(b)) continue;
      const joined = adj.get(a).union(adj.get(b));
      const heavy = [...joined].filter(n => adj.get(n).size >= K).length;
      if (heavy >= K) continue;
      if (/^\d+$/.test(a) && !/^\d+$/.test(b)) [a, b] = [b, a]; // keep the source-level name
      alias.set(b, a);
      for (const n of adj.get(b)) { adj.get(n).delete(b); edge(a, n); }
      adj.delete(b);
      cost.set(a, cost.get(a) + cost.get(b));
      if (crossesCall.has(b)) crossesCall.add(a);
      steps.push({ type: 'coalesce', node: b, into: a });
      changed = true;
    }
  }

  // Simplify.
  const degree = new Map([...adj].map(([v, s]) => [v, s.size]));
  const left = new Set(adj.keys()), stack = [];
  while (left.size) {
    let pick = null;
    for (const v of left) if (degree.get(v) < K && (pick === null || degree.get(v) < degree.get(pick))) pick = v;
    let maybeSpill = false;
    if (pick === null) {
      maybeSpill = true;
      for (const v of left) if (pick === null || cost.get(v) / degree.get(v) < cost.get(pick) / degree.get(pick)) pick = v;
    }
    steps.push({ type: maybeSpill ? 'maybe-spill' : 'simplify', node: pick, degree: degree.get(pick), cost: cost.get(pick) });
    left.delete(pick);
    stack.push(pick);
    for (const n of adj.get(pick)) if (left.has(n)) degree.set(n, degree.get(n) - 1);
  }

  // Select.
  const color = new Map(), spilled = [];
  while (stack.length) {
    const v = stack.pop();
    const taken = new Set([...adj.get(v)].map(n => color.get(n)));
    let c;
    if (!registers) { c = 0; while (taken.has(c)) c++; }
    else {
      // Values that live across a call need a register the callee preserves.
      const usable = registers.map((_, n) => n).filter(n => !taken.has(n) && (!crossesCall.has(v) || registers[n].calleeSaved));
      c = usable.find(n => crossesCall.has(v) || !registers[n].calleeSaved) ?? usable[0];
    }
    if (c === undefined) { spilled.push(v); steps.push({ type: 'spill', node: v, cost: cost.get(v) }); continue; }
    color.set(v, c);
    steps.push({ type: 'color', node: v, color: c });
  }
  const slots = new Map(spilled.map((v, n) => [v, n]));
  const colorOf = v => color.get(find(v));
  const slotOf = v => slots.get(find(v));
  return { graph, adj, steps, crossesCall, find, colorOf, slotOf, spilled, registers, cost, used: new Set(color.values()) };
}
