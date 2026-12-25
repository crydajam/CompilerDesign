import { cloneInstr, countInstrs, isReg, mapTermUses, replaceUses } from '../ir.js';
import { removeUnreachable, successors } from '../analysis.js';

// Self tail calls become a jump back to the top, so the stack stops growing.
export function tailRecursion(fn, note) {
  const sites = [...fn.blocks.values()].filter(b => {
    const last = b.instrs.at(-1);
    return last?.op === 'call' && last.callee === fn.name && b.term.op === 'ret' &&
      (b.term.value === undefined ? last.dst === undefined : b.term.value === last.dst);
  });
  if (!sites.length) return;
  const old = fn.blocks.get(fn.entry);
  const top = fn.block('top');
  // Move the entry block's contents into a loop header; entry only jumps to it.
  Object.assign(top, { phis: old.phis, instrs: old.instrs, term: old.term });
  for (const s of successors(top)) for (const p of fn.blocks.get(s).phis) if (old.id in p.in) { p.in[top.id] = p.in[old.id]; delete p.in[old.id]; }
  Object.assign(old, { phis: [], instrs: [], term: { op: 'jmp', to: top.id, line: old.term.line } });
  const loopers = sites.map(b => (b === old ? top : b));

  const map = new Map(), phis = [];
  for (const p of fn.params) {
    const phi = { op: 'phi', dst: fn.version(p, fn.types.get(p)), in: {}, line: top.term.line };
    map.set(p, phi.dst);
    phis.push(phi);
  }
  replaceUses(fn, map);
  fn.params.forEach((p, n) => { phis[n].in[old.id] = p; });
  for (const b of loopers) {
    const call = b.instrs.pop();
    call.args.forEach((a, n) => { phis[n].in[b.id] = a; });
    b.term = { op: 'jmp', to: top.id, line: call.line };
    note(`the call to ${fn.name} is the last thing done, so it becomes a jump to ${top.id}`, call.line);
  }
  top.phis = phis;
  const blocks = [...fn.blocks.values()].filter(b => b !== top);
  fn.blocks.clear();
  for (const b of blocks) { fn.blocks.set(b.id, b); if (b === old) fn.blocks.set(top.id, top); }
}

const SMALL = 32, CALLER_LIMIT = 600;

// Copies small, non-recursive callees into their callers, bottom-up.
export function inlineCalls(module, noteFor) {
  const callees = f => new Set([...f.blocks.values()].flatMap(b => b.instrs.filter(i => i.op === 'call').map(i => i.callee)));
  const reaches = (from, to, seen = new Set()) => {
    for (const c of callees(module.get(from))) {
      if (c === to) return true;
      if (!seen.has(c)) { seen.add(c); if (reaches(c, to, seen)) return true; }
    }
    return false;
  };
  const recursive = new Set([...module.keys()].filter(n => reaches(n, n)));
  const done = new Set();
  const visit = name => {
    if (done.has(name)) return;
    done.add(name);
    const fn = module.get(name);
    for (const c of callees(fn)) visit(c);
    for (;;) {
      const site = findSite(fn);
      if (!site) break;
      inlineAt(fn, site.block, site.index, module.get(site.call.callee));
      noteFor(name)(`${site.call.callee} is small (${countInstrs(module.get(site.call.callee))} instructions), so its body replaces the call`, site.call.line);
    }
    removeUnreachable(fn); // what followed a call that never returns
  };
  const findSite = fn => {
    if (countInstrs(fn) > CALLER_LIMIT) return null;
    for (const block of fn.blocks.values()) {
      const index = block.instrs.findIndex(i => i.op === 'call' && !recursive.has(i.callee) && countInstrs(module.get(i.callee)) <= SMALL);
      if (index >= 0) return { block, index, call: block.instrs[index] };
    }
    return null;
  };
  for (const name of module.keys()) visit(name);

  const live = new Set(['main']), work = ['main'];
  while (work.length) for (const c of callees(module.get(work.pop()))) if (!live.has(c)) { live.add(c); work.push(c); }
  for (const name of [...module.keys()]) {
    if (live.has(name)) continue;
    noteFor(name)(`nothing calls ${name} any more, so it is removed`);
    module.delete(name);
  }
}

function inlineAt(fn, block, index, callee) {
  const call = block.instrs[index];
  const regs = new Map(callee.params.map((p, n) => [p, call.args[n]]));
  const rename = v => {
    if (!isReg(v)) return v;
    if (!regs.has(v)) regs.set(v, /^\d+$/.test(v) ? fn.temp(callee.types.get(v)) : fn.version(`${v.replace(/\.\d+$/, '')}`, callee.types.get(v)));
    return regs.get(v);
  };
  const ids = new Map();
  for (const id of callee.blocks.keys()) ids.set(id, fn.block(`${callee.name}.${id.replace(/\.\d+$/, '')}`).id);
  const rest = fn.block(`${callee.name}.ret`);
  rest.instrs = block.instrs.slice(index + 1);
  rest.term = block.term;
  for (const s of new Set(successors(rest))) for (const p of fn.blocks.get(s).phis) { p.in[rest.id] = p.in[block.id]; delete p.in[block.id]; }
  block.instrs.length = index;
  block.term = { op: 'jmp', to: ids.get(callee.entry), line: call.line };

  const result = call.dst && { op: 'phi', dst: call.dst, in: {}, line: call.line };
  for (const b of callee.blocks.values()) {
    const copy = fn.blocks.get(ids.get(b.id));
    copy.phis = b.phis.map(p => ({ ...p, dst: rename(p.dst), in: Object.fromEntries(Object.entries(p.in).map(([k, v]) => [ids.get(k), rename(v)])) }));
    copy.instrs = b.instrs.map(i => { const c = cloneInstr(i); c.args = c.args.map(rename); if (c.dst) c.dst = rename(c.dst); return c; });
    const t = cloneInstr(b.term);
    if (t.op === 'ret') {
      if (result) result.in[copy.id] = rename(t.value);
      copy.term = { op: 'jmp', to: rest.id, line: t.line };
    } else {
      mapTermUses(t, rename);
      for (const k of ['to', 'then', 'else']) if (t[k]) t[k] = ids.get(t[k]);
      copy.term = t;
    }
  }
  if (result && Object.keys(result.in).length) rest.phis.push(result);
  // Layout: caller head, inlined body, remainder, then everything after.
  const added = new Set([...ids.values(), rest.id]);
  const blocks = [...fn.blocks.values()];
  fn.blocks.clear();
  for (const b of blocks) {
    if (added.has(b.id)) continue;
    fn.blocks.set(b.id, b);
    if (b === block) for (const a of blocks) if (added.has(a.id)) fn.blocks.set(a.id, a);
  }
}
