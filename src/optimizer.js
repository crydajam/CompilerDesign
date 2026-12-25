// Stage 5. The pass manager. Runs passes to a fixed point and records every
// step, so the visualiser can replay the optimisation of any function.

import { countInstrs, showFn } from './ir.js';
import { buildSSA, verify } from './ssa.js';
import { deadCode, simplifyCfg, trivialPhis } from './passes/cleanup.js';
import { sccp } from './passes/sccp.js';
import { instCombine } from './passes/instcombine.js';
import { gvn, loadElimination, boundsChecks, licm } from './passes/redundancy.js';
import { tailRecursion, inlineCalls } from './passes/calls.js';

export const PASSES = [
  { id: 'tail', name: 'Tail recursion', about: 'Turns a call in tail position into a jump.', run: tailRecursion, once: true },
  { id: 'inline', name: 'Inlining', about: 'Copies small functions into their callers.', module: inlineCalls, once: true },
  { id: 'cfg', name: 'CFG cleanup', about: 'Removes unreachable blocks and merges straight lines.', run: (f, n) => { simplifyCfg(f, n); trivialPhis(f, n); } },
  { id: 'sccp', name: 'Constant propagation', about: 'Proves values constant and branches one-sided, together (SCCP).', run: sccp },
  { id: 'combine', name: 'Algebra and strength', about: 'Applies identities and swaps costly operations for cheap ones.', run: instCombine },
  { id: 'gvn', name: 'Value numbering', about: 'Reuses results that were already computed (GVN).', run: gvn },
  { id: 'load', name: 'Load elimination', about: 'Reuses values already read from or written to an array.', run: loadElimination },
  { id: 'bounds', name: 'Bounds checks', about: 'Deletes array checks that can never fail.', run: boundsChecks },
  { id: 'licm', name: 'Loop-invariant motion', about: 'Moves unchanging work out of loops (LICM).', run: licm },
  { id: 'dce', name: 'Dead code', about: 'Deletes results that nothing uses (DCE).', run: deadCode },
];
export const LEVELS = {
  0: [],
  1: ['cfg', 'sccp', 'combine', 'dce'],
  2: PASSES.map(p => p.id),
};
const MAX_ROUNDS = 6;

const total = module => [...module.values()].reduce((n, f) => n + countInstrs(f), 0);
const cloneModule = m => new Map([...m].map(([k, f]) => [k, f.clone()]));

export function optimize(module, enabled = LEVELS[2], { check = false } = {}) {
  const steps = [];
  const active = new Set(enabled);
  // Runs `body(note-for-function)` and records what changed.
  const record = (pass, round, body) => {
    const before = cloneModule(module);
    const texts = new Map([...before].map(([k, f]) => [k, showFn(f)]));
    const notes = new Map();
    body(name => (text, line) => { if (!notes.has(name)) notes.set(name, []); notes.get(name).push({ text, line }); });
    const functions = new Map();
    for (const [name, old] of before) {
      const now = module.get(name);
      if (now && showFn(now) === texts.get(name)) continue;
      functions.set(name, { before: old, after: now ? now.clone() : null, notes: notes.get(name) ?? [] });
    }
    if (check) for (const f of module.values()) {
      const problems = verify(f);
      if (problems.length) throw new Error(`after ${pass.name}, ${f.name}: ${problems.join('; ')}\n${showFn(f)}`);
    }
    const step = { id: pass.id, name: pass.name, about: pass.about, round, functions, size: total(module), sizeBefore: total(before), changed: functions.size > 0 };
    steps.push(step);
    return step.changed;
  };

  record({ id: 'ssa', name: 'Build SSA', about: 'Gives every assignment its own name and joins them with phis.' }, 0, noteFor => {
    for (const f of module.values()) {
      const notes = [];
      buildSSA(f, notes);
      notes.forEach(n => noteFor(f.name)(n.text));
    }
  });
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let changed = false;
    for (const pass of PASSES) {
      if (!active.has(pass.id) || (pass.once && round > 1)) continue;
      const did = record(pass, round, noteFor => {
        if (pass.module) pass.module(module, noteFor);
        else for (const f of module.values()) pass.run(f, noteFor(f.name));
      });
      changed ||= did;
    }
    if (!changed) break;
  }
  return steps;
}
