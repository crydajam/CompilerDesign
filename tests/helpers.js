import { readdirSync, readFileSync } from 'node:fs';
import { cloneModule, frontend } from '../src/compiler.js';
import { interpret } from '../src/interp.js';
import { optimize } from '../src/optimizer.js';

// The IR of a program that must compile.
export function irOf(source) {
  const r = frontend(source);
  if (!r.ok) throw new Error(r.diagnostics.format());
  return r.ir;
}
export const errorsOf = source => frontend(source).diagnostics.items.filter(d => d.severity === 'error').map(d => d.message);
export const warningsOf = source => frontend(source).diagnostics.items.filter(d => d.severity === 'warning').map(d => d.message);
export const inMain = body => `fn main() {\n${body}\n}`;

// Runs only `passes`, with the SSA verifier on, and checks the output survived.
export function optimized(source, ...passes) {
  const before = irOf(source), after = cloneModule(before);
  const steps = optimize(after, passes, { check: true });
  const a = interpret(before), b = interpret(after);
  if (a.output !== b.output || a.trap?.message !== b.trap?.message) throw new Error(`${passes} changed the program: ${a.output} became ${b.output}`);
  return { module: after, steps, main: after.get('main') };
}
export const instrs = fn => [...fn.blocks.values()].flatMap(b => b.instrs);
export const ops = fn => instrs(fn).map(i => i.op);
export const count = (fn, op) => ops(fn).filter(o => o === op).length;

const dir = new URL('../examples/', import.meta.url);
export const examples = readdirSync(dir).filter(f => f.endsWith('.strata')).map(f => ({ name: f, source: readFileSync(new URL(f, dir), 'utf8') }));
