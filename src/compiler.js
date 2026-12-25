// The driver: source text in, every intermediate stage out.

import { Diagnostics } from './diagnostics.js';
import { lex } from './lexer.js';
import { parse } from './parser.js';
import { check } from './checker.js';
import { lower } from './lower.js';
import { optimize, LEVELS } from './optimizer.js';
import { emitWasm, runWasm } from './wasm.js';
import { emitRiscv, simulate } from './riscv.js';

export const cloneModule = m => new Map([...m].map(([k, f]) => [k, f.clone()]));

export function frontend(source) {
  const diagnostics = new Diagnostics(source);
  try { return stages(source, diagnostics); } catch (e) {
    if (!(e instanceof RangeError)) throw e; // a recursive stage ran out of stack
    diagnostics.error('parser', 'an expression in this program is too long to compile', { start: 0, end: 1, line: 1, col: 1 }, 'split it into several statements');
    return { source, diagnostics, tokens: [], ast: { kind: 'Program', functions: [] }, symbols: [], ok: false, ir: null };
  }
}

function stages(source, diagnostics) {
  const tokens = lex(source, diagnostics);
  const ast = parse(tokens, diagnostics);
  // Type errors on top of syntax errors are mostly noise.
  const info = diagnostics.hasErrors ? null : check(ast, diagnostics);
  const ok = !diagnostics.hasErrors;
  return { source, diagnostics, tokens, ast, symbols: info?.symbols ?? [], ok, ir: ok ? lower(ast) : null };
}

// options: passes (list of pass ids) or level (0-2); registers; guard; check
export function compile(source, { level = 2, passes = LEVELS[level], registers, guard = false, check: verify = false } = {}) {
  const r = frontend(source);
  if (!r.ok) return r;
  const optimized = cloneModule(r.ir);
  // Level 0 goes straight from the lowered IR to the backends.
  const steps = passes.length ? optimize(optimized, passes, { check: verify }) : [];
  return { ...r, optimized, steps, wasm: emitWasm(optimized, { guard }), riscv: emitRiscv(optimized, { registers }) };
}
export { runWasm, simulate, LEVELS };
