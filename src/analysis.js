// Facts about a control-flow graph: order, dominance, loops and data flow.

import { isReg, termUses, showInstr, isPure } from './ir.js';

export function successors(b) {
  const t = b.term;
  if (t.op === 'jmp') return [t.to];
  if (t.op === 'br' || t.op === 'brcmp') return t.then === t.else ? [t.then] : [t.then, t.else];
  return [];
}
export function predecessors(fn) {
  const preds = new Map([...fn.blocks.keys()].map(id => [id, []]));
  for (const b of fn.blocks.values()) for (const s of successors(b)) preds.get(s).push(b.id);
  return preds;
}
export function reversePostorder(fn) {
  const seen = new Set([fn.entry]), order = [];
  const stack = [[fn.entry, successors(fn.blocks.get(fn.entry)).reverse()]];
  while (stack.length) {
    const [id, rest] = stack.at(-1);
    if (!rest.length) { order.push(id); stack.pop(); continue; }
    const s = rest.shift();
    if (!seen.has(s)) { seen.add(s); stack.push([s, successors(fn.blocks.get(s)).reverse()]); }
  }
  return order.reverse();
}
export function removeUnreachable(fn) {
  const live = new Set(reversePostorder(fn));
  const dead = [...fn.blocks.keys()].filter(id => !live.has(id));
  for (const id of dead) fn.blocks.delete(id);
  if (dead.length) {
    const preds = predecessors(fn);
    for (const b of fn.blocks.values()) for (const p of b.phis) for (const k in p.in) if (!preds.get(b.id).includes(k)) delete p.in[k];
  }
  return dead;
}

// Dominator tree, by Cooper, Harvey and Kennedy's iterative algorithm.
export function dominators(fn) {
  const order = reversePostorder(fn);
  const index = new Map(order.map((id, i) => [id, i]));
  const preds = predecessors(fn);
  const idom = new Map([[fn.entry, fn.entry]]);
  const intersect = (a, b) => {
    while (a !== b) {
      while (index.get(a) > index.get(b)) a = idom.get(a);
      while (index.get(b) > index.get(a)) b = idom.get(b);
    }
    return a;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const id of order.slice(1)) {
      let best = null;
      for (const p of preds.get(id)) if (idom.has(p)) best = best === null ? p : intersect(p, best);
      if (idom.get(id) !== best) { idom.set(id, best); changed = true; }
    }
  }
  const children = new Map(order.map(id => [id, []]));
  for (const id of order.slice(1)) children.get(idom.get(id)).push(id);
  const depth = new Map([[fn.entry, 0]]);
  for (const id of order.slice(1)) depth.set(id, depth.get(idom.get(id)) + 1);
  const dominates = (a, b) => {
    while (depth.get(b) > depth.get(a)) b = idom.get(b);
    return a === b;
  };
  return { order, index, preds, idom, children, depth, dominates };
}

// Where each block's dominance ends: the places that may need phis.
export function dominanceFrontiers(dom) {
  const df = new Map(dom.order.map(id => [id, new Set()]));
  for (const id of dom.order) {
    const preds = dom.preds.get(id);
    if (preds.length < 2) continue;
    for (let runner of preds) {
      while (runner !== dom.idom.get(id)) {
        df.get(runner).add(id);
        if (runner === dom.idom.get(runner)) break;
        runner = dom.idom.get(runner);
      }
    }
  }
  return df;
}

// Natural loops: a back edge n -> h where h dominates n. Innermost first.
export function findLoops(fn, dom = dominators(fn)) {
  const loops = new Map();
  for (const id of dom.order) {
    for (const h of successors(fn.blocks.get(id))) {
      if (!dom.dominates(h, id)) continue;
      if (!loops.has(h)) loops.set(h, { header: h, body: new Set([h]), latches: [] });
      const loop = loops.get(h);
      loop.latches.push(id);
      const work = [id];
      while (work.length) {
        const b = work.pop();
        if (loop.body.has(b)) continue;
        loop.body.add(b);
        work.push(...dom.preds.get(b));
      }
    }
  }
  return [...loops.values()].sort((a, b) => a.body.size - b.body.size);
}
export function loopDepths(fn) {
  const depth = new Map([...fn.blocks.keys()].map(id => [id, 0]));
  for (const l of findLoops(fn)) for (const id of l.body) depth.set(id, depth.get(id) + 1);
  return depth;
}

// Live registers at block boundaries. A phi reads its operand at the end of the
// matching predecessor, not in its own block.
export function liveness(fn) {
  const use = new Map(), def = new Map(), liveIn = new Map(), liveOut = new Map();
  for (const b of fn.blocks.values()) {
    const u = new Set(), d = new Set(b.phis.map(p => p.dst));
    const read = v => { if (isReg(v) && !d.has(v)) u.add(v); };
    for (const i of b.instrs) { i.args.forEach(read); if (i.dst) d.add(i.dst); }
    termUses(b.term).forEach(read);
    use.set(b.id, u); def.set(b.id, d); liveIn.set(b.id, new Set(u)); liveOut.set(b.id, new Set());
  }
  const order = reversePostorder(fn).reverse();
  for (let changed = true; changed;) {
    changed = false;
    for (const id of order) {
      const out = liveOut.get(id), inn = liveIn.get(id), d = def.get(id);
      const add = v => { if (isReg(v) && !out.has(v)) { out.add(v); changed = true; if (!d.has(v)) inn.add(v); } };
      for (const s of successors(fn.blocks.get(id))) {
        const sb = fn.blocks.get(s);
        for (const v of liveIn.get(s)) add(v);
        for (const p of sb.phis) add(p.in[id]);
      }
    }
  }
  return { liveIn, liveOut, use, def };
}

// ---- The data-flow lab ---------------------------------------------------------
// One generic solver, three classic problems. Every sweep is recorded so the
// visualiser can replay how the sets grow (or shrink) to a fixed point.

export const DATAFLOW = {
  liveness: {
    title: 'Live variables', direction: 'backward', meet: 'union',
    question: 'Which variables may still be read later?',
    equations: ['out[B] = ∪ in[S] for each successor S', 'in[B] = gen[B] ∪ (out[B] − kill[B])'],
    gen: 'read before any write in B', kill: 'written in B',
  },
  reaching: {
    title: 'Reaching definitions', direction: 'forward', meet: 'union',
    question: 'Which assignments may have produced the current values?',
    equations: ['in[B] = ∪ out[P] for each predecessor P', 'out[B] = gen[B] ∪ (in[B] − kill[B])'],
    gen: 'last assignment to each variable in B', kill: 'other assignments to those variables',
  },
  available: {
    title: 'Available expressions', direction: 'forward', meet: 'intersection',
    question: 'Which expressions are already computed on every path?',
    equations: ['in[B] = ∩ out[P] for each predecessor P', 'out[B] = gen[B] ∪ (in[B] − kill[B])'],
    gen: 'computed in B, operands unchanged after', kill: 'has an operand written in B',
  },
};

export function solveDataflow(fn, problem) {
  const spec = DATAFLOW[problem];
  const gen = new Map(), kill = new Map();
  const universe = new Set();
  const labels = new Map(); // fact -> what it stands for

  if (problem === 'liveness') {
    const l = liveness(fn);
    for (const id of fn.blocks.keys()) { gen.set(id, l.use.get(id)); kill.set(id, l.def.get(id)); }
    for (const r of fn.types.keys()) universe.add(r);
  } else if (problem === 'reaching') {
    const byVar = new Map(); // variable -> [fact]
    const facts = new Map(); // block -> [[variable, fact]]
    const add = (block, v, text) => {
      const fact = `d${universe.size + 1}`;
      universe.add(fact);
      labels.set(fact, text);
      if (!byVar.has(v)) byVar.set(v, []);
      byVar.get(v).push(fact);
      if (!facts.has(block)) facts.set(block, []);
      facts.get(block).push([v, fact]);
    };
    for (const p of fn.params) add(fn.entry, p, `%${p} (parameter)`);
    for (const b of fn.blocks.values()) for (const i of [...b.phis, ...b.instrs]) if (i.dst) add(b.id, i.dst, showInstr(i));
    for (const id of fn.blocks.keys()) {
      const last = new Map(facts.get(id) ?? []);
      gen.set(id, new Set(last.values()));
      kill.set(id, new Set([...last].flatMap(([v, keep]) => byVar.get(v).filter(f => f !== keep))));
    }
  } else {
    const text = i => showInstr({ ...i, dst: null });
    const operands = new Map();
    for (const b of fn.blocks.values()) for (const i of b.instrs) {
      if (i.dst && i.op !== 'copy' && isPure(i)) { universe.add(text(i)); operands.set(text(i), new Set(i.args.filter(isReg))); }
    }
    for (const b of fn.blocks.values()) {
      const g = new Set(), k = new Set();
      for (const i of [...b.phis, ...b.instrs]) {
        if (!i.dst) continue;
        if (i.op !== 'phi' && operands.has(text(i))) { g.add(text(i)); k.delete(text(i)); }
        for (const [e, ops] of operands) if (ops.has(i.dst)) { g.delete(e); k.add(e); }
      }
      gen.set(b.id, g); kill.set(b.id, k);
    }
  }

  const forward = spec.direction === 'forward';
  const order = reversePostorder(fn);
  if (!forward) order.reverse();
  const preds = predecessors(fn);
  const sources = id => (forward ? preds.get(id) : successors(fn.blocks.get(id)));
  const before = new Map(), after = new Map(); // in flow order
  for (const id of order) {
    before.set(id, new Set());
    after.set(id, spec.meet === 'union' ? new Set() : new Set(universe));
  }
  const snapshot = () => new Map(order.map(id => [id, forward
    ? { in: [...before.get(id)], out: [...after.get(id)] }
    : { in: [...after.get(id)], out: [...before.get(id)] }]));
  const sweeps = [{ state: snapshot(), changed: [] }];
  for (;;) {
    const changed = [];
    for (const id of order) {
      let meet = null;
      const isBoundary = forward && id === fn.entry;
      for (const s of isBoundary ? [] : sources(id)) {
        const set = after.get(s);
        meet = meet === null ? new Set(set) : spec.meet === 'union' ? meet.union(set) : meet.intersection(set);
      }
      meet ??= new Set();
      const result = gen.get(id).union(meet.difference(kill.get(id)));
      if (result.size !== after.get(id).size || meet.size !== before.get(id).size) changed.push(id);
      before.set(id, meet);
      after.set(id, result);
    }
    sweeps.push({ state: snapshot(), changed });
    if (!changed.length) break;
  }
  return { spec, order, gen, kill, sweeps, labels };
}
