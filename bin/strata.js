#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { compile, runWasm, simulate } from '../src/compiler.js';
import { showFn } from '../src/ir.js';
import { interpret } from '../src/interp.js';

const HELP = `strata <command> <file.strata> [options]
strata tui [file.strata]     every stage in one terminal app

  run       compile and run            tokens    show the tokens
  ast       show the syntax tree       ir        show the lowered IR
  passes    show each optimizer step   opt       show the optimized IR
  wat       show WebAssembly text      asm       show RISC-V assembly
  stats     compare -O0, -O1 and -O2   wasm      write a .wasm file (-o name)

  -O0 -O1 -O2       optimization level (default -O2)
  --via=wasm|riscv|ir   how 'run' executes the program (default wasm)
  --regs=N          registers the RISC-V allocator may use (2-15)`;

const args = process.argv.slice(2);
const [command, file] = args.filter((a, n) => !a.startsWith('-') && args[n - 1] !== '-o');
const option = name => args.find(a => a.startsWith(`--${name}=`))?.split('=')[1];
if (command === 'tui') {
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error('strata: the terminal app needs a terminal'); process.exit(2); }
  let source;
  if (file) try { source = readFileSync(file, 'utf8'); } catch { console.error(`strata: cannot read ${file}`); process.exit(2); }
  const { start } = await import('../tui/app.js');
  start({ source, name: file, runtime: process.env.STRATA_NOTE ?? 'Running from your copy of the project.' });
  await new Promise(() => {}); // until the app quits
}
if (!command || !file) { console.log(HELP); process.exit(args.includes('--help') ? 0 : 2); }

let source;
try { source = readFileSync(file, 'utf8'); } catch { console.error(`strata: cannot read ${file}`); process.exit(2); }
const level = Number(args.find(a => /^-O[012]$/.test(a))?.[2] ?? 2);
const registers = option('regs') ? Math.min(15, Math.max(2, Number(option('regs')) || 15)) : undefined;
const r = compile(source, { level, registers });
if (command !== 'tokens' && r.diagnostics.items.length) console.error(r.diagnostics.format(file) + '\n');
if (!r.ok && command !== 'tokens' && command !== 'ast') process.exit(1);

const show = m => console.log([...m.values()].map(showFn).join('\n\n'));
switch (command) {
  case 'run': {
    const via = option('via') ?? 'wasm';
    const result = via === 'riscv' ? simulate(r.riscv) : via === 'ir' ? interpret(r.optimized) : runWasm(r.wasm, { write: s => process.stdout.write(s) });
    if (via !== 'wasm') process.stdout.write(result.output);
    if (result.trap) { console.error(`\nruntime error: ${result.trap.message}`); process.exitCode = 3; }
    break;
  }
  case 'tokens': for (const t of r.tokens) console.log(`${t.span.line}:${t.span.col}\t${t.type}\t${t.text}`); break;
  case 'ast': console.log(JSON.stringify(r.ast, (k, v) => (['span', 'nameSpan', 'header', 'sym'].includes(k) ? undefined : v), 2)); break;
  case 'ir': show(r.ir); break;
  case 'opt': show(r.optimized); break;
  case 'passes':
    for (const s of r.steps) {
      if (!s.changed) continue;
      console.log(`\n[round ${s.round}] ${s.name}: ${s.sizeBefore} -> ${s.size} instructions`);
      for (const [name, f] of s.functions) for (const n of f.notes) console.log(`  ${name}${n.line ? ':' + n.line : ''}  ${n.text}`);
    }
    break;
  case 'wat': console.log(r.wasm.text); break;
  case 'asm': console.log(r.riscv.text); break;
  case 'wasm': {
    const out = args[args.indexOf('-o') + 1] && args.includes('-o') ? args[args.indexOf('-o') + 1] : file.replace(/\.\w+$/, '') + '.wasm';
    writeFileSync(out, r.wasm.bytes);
    console.log(`${out}: ${r.wasm.bytes.length} bytes`);
    break;
  }
  case 'stats':
    console.log('level  RISC-V instrs  memory ops  est. cycles  wasm bytes');
    for (const l of [0, 1, 2]) {
      const c = compile(source, { level: l, registers }), s = simulate(c.riscv);
      console.log(`-O${l}  ${[s.instrs, s.memory, s.cycles, c.wasm.bytes.length].map((v, i) => String(v).padStart([15, 11, 12, 11][i])).join(' ')}`);
    }
    break;
  default: console.log(HELP); process.exitCode = 2;
}
