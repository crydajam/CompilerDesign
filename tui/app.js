// The terminal app. `App` holds the state, takes keys and returns rows of text, so
// tests can drive it without a terminal. `start` connects it to a real one.

import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { compile, frontend, LEVELS } from '../src/compiler.js';
import { PASSES } from '../src/optimizer.js';
import { DATAFLOW } from '../src/analysis.js';
import { Machine } from '../src/interp.js';
import { INT_POOL, emitRiscv } from '../src/riscv.js';
import { SAMPLES } from '../src/samples.js';
import { STAGES, moduleAt, nextChange, stepMachine, measure } from '../src/explore.js';
import { VIEWS, highlight, pick } from './views.js';
import { bold, dim, red, green, yellow, blue, clean, fit, wrap, width } from './text.js';

const ORDER = ['tokens', 'tree', 'graph', 'dataflow', 'optimizer', 'registers', 'riscv', 'wasm', 'output'];
const SHORT = { tokens: 'Tokens', tree: 'Tree', graph: 'Graph', dataflow: 'Data flow', optimizer: 'Optimizer', registers: 'Registers', riscv: 'RISC-V', wasm: 'WebAssembly', output: 'Run' };
const PER_FUNCTION = new Set(['tree', 'graph', 'dataflow', 'registers', 'riscv', 'wasm']);
const GUTTER = 6; // marker, line number, space
const cycle = (list, value, by = 1) => list[(list.indexOf(value) + by + list.length) % list.length];
const clamp = (v, low, high) => Math.max(low, Math.min(high, v));

export class App {
  // `save(name, text, replace)` writes a file; see saveFile below.
  constructor({ columns = 100, rows = 30, source, name, runtime = '', save = saveFile, onChange = () => {}, onQuit = () => {} } = {}) {
    Object.assign(this, { columns, rows, runtime, save, onChange, onQuit });
    this.S = { stage: 'optimizer', fn: 'main', passes: [...LEVELS[2]], form: 'opt', heat: false, machine: null, problem: 'liveness', sweep: 1,
      step: 0, regs: INT_POOL.length, bank: 'ints', regStep: Infinity, hex: false, ran: null };
    this.focus = 'stage';
    this.overlay = null;  // 'programs', 'passes' or 'help'
    this.choice = 0;
    this.prompt = null;   // { text, exists, error } while asking for a file name
    this.message = '';    // shown in the last row until the next key
    this.stageRows = 1;
    this.top = 0; this.left = 0;             // scroll position of the stage
    this.codeTop = 0; this.codeLeft = 0;     // and of the source
    this.load(source ?? SAMPLES[0].source, name ?? (source === undefined ? SAMPLES[0].name : 'Your program'));
    // Open on a pass that shows something.
    this.S.step = Math.max(0, this.R.steps?.findIndex(s => s.id === 'combine' && s.changed) ?? 0);
  }

  // ---- Program -----------------------------------------------------------------

  load(source, name) {
    this.lines = source.replace(/\r\n?/g, '\n').split('\n');
    this.name = name;
    // The name to offer when saving. A file is replaced without asking only if this run wrote it.
    this.file = SAMPLES.some(s => s.name === name) ? `${SAMPLES.find(s => s.name === name).id}.strata` : name === 'Your program' ? 'program.strata' : name;
    this.wrote = null;
    this.row = 0; this.col = 0; this.codeTop = 0; this.codeLeft = 0;
    this.undo = [];
    Object.assign(this.S, { fn: name === 'Register pressure' ? 'mix' : 'main', step: 0, regStep: Infinity });
    this.recompile();
  }
  get source() { return this.lines.join('\n'); }
  recompile() {
    clearTimeout(this.pending);
    this.pending = null;
    const { S } = this;
    this.R = compile(this.source, { passes: PASSES.map(p => p.id).filter(p => S.passes.includes(p)), registers: S.regs, guard: true });
    this.problems = this.R.diagnostics.items;
    Object.assign(S, { machine: null, ran: null, step: clamp(S.step, 0, Math.max(0, (this.R.steps?.length ?? 1) - 1)) });
    this.stale = true;
    this.run();
  }
  // Errors show while typing; the later stages wait for a pause.
  edited() {
    this.name = 'Your program';
    this.stop();
    this.problems = frontend(this.source).diagnostics.items;
    clearTimeout(this.pending);
    this.pending = setTimeout(() => { this.recompile(); this.onChange(); }, 250);
  }
  // Draw "Running..." first, because a slow program blocks for a second or two.
  run() {
    if (this.S.stage !== 'output' || !this.R.ok || this.S.ran || this.running) return;
    this.running = setTimeout(() => {
      this.running = null;
      if (this.S.stage === 'output' && this.R.ok) this.S.ran = measure(this.R, { passes: this.S.passes, registers: this.S.regs });
      this.stale = true;
      this.onChange();
    }, 10);
  }
  close() { clearTimeout(this.pending); clearTimeout(this.running); this.stop(); }

  get functions() {
    const { R, S } = this;
    if (!PER_FUNCTION.has(S.stage) || !(R.ok || this.early)) return [];
    if (S.stage === 'tree') return R.ast.functions.map(f => f.name);
    return [...(S.stage === 'dataflow' || (S.stage === 'graph' && S.form !== 'opt') ? R.ir : R.optimized).keys()];
  }
  // Tokens and the tree can be shown for a program with errors.
  get early() { return this.S.stage === 'tokens' || (this.S.stage === 'tree' && this.R.ast.functions.length > 0); }

  go(stage) { this.stop(); if (this.pending) this.recompile(); this.S.stage = stage; this.overlay = null; this.top = this.left = 0; this.stale = true; this.run(); }
  stop() { clearInterval(this.timer); this.timer = null; }
  advance(by) {
    const { step, more } = nextChange(this.R.steps, this.S.step, by);
    this.S.step = step;
    this.top = 0;
    return more;
  }

  // ---- Keys ----------------------------------------------------------------------

  // `ch` is the typed text, `key` is what node:readline makes of it.
  key(ch, key = {}) {
    const name = key.name ?? ch;
    this.message = '';
    if (this.prompt && name !== 'paste-start' && name !== 'paste-end' && !(key.ctrl && (name === 'c' || name === 'q'))) return this.promptKey(ch, key, name);
    if (name === 'paste-start') { this.pasting = true; if (this.focus === 'source' && !this.prompt) this.remember(); return; }
    if (name === 'paste-end') { this.pasting = false; if (this.focus === 'source' && !this.prompt) this.edited(); return; }
    if (this.pasting) { if (this.focus === 'source') this.type(name === 'return' || name === 'enter' ? '\n' : name === 'tab' ? '  ' : ch ?? ''); return; }
    if (key.ctrl && (name === 'c' || name === 'q')) return this.onQuit();
    if (key.ctrl && name === 's') { this.overlay = null; this.prompt = { text: this.file, exists: false, error: '' }; return; }
    if (key.ctrl && name === 'r') { this.focus = 'stage'; this.recompile(); return this.go('output'); }
    if (this.overlay) return this.overlayKey(ch, name);
    if (name === 'tab') { this.focus = this.focus === 'stage' ? 'source' : 'stage'; if (this.pending) this.recompile(); return; }
    return this.focus === 'source' ? this.sourceKey(ch, key, name) : this.stageKey(ch, key, name);
  }

  stageKey(ch, key, name) {
    const { S, R } = this, page = this.bodyRows - 4;
    if (/^[1-9]$/.test(ch ?? '')) return this.go(ORDER[ch - 1]);
    if (key.shift && (name === 'left' || name === 'right')) { this.left = Math.max(0, this.left + (name === 'left' ? -8 : 8)); return; }
    const scroll = { up: -1, down: 1, k: -1, j: 1, pageup: -page, pagedown: page, home: -Infinity, end: Infinity }[name];
    if (scroll) { this.top = Math.max(0, this.top + scroll); return; }
    if (ch === '[' || ch === ']') { this.moveTo(this.row + (ch === '[' ? -1 : 1), this.col); return this.follow(); }
    switch (ch) {
      case 'q': return this.onQuit();
      case '?': this.overlay = 'help'; this.top = 0; return;
      case 'p': this.overlay = 'programs'; this.choice = Math.max(0, SAMPLES.findIndex(s => s.name === this.name)); return;
      case 't': this.overlay = 'passes'; this.choice = 0; return;
      case 'r': this.recompile(); return this.go('output');
      case 'o': { const now = this.level; S.passes = [...LEVELS[now === null ? 2 : (now + 1) % 3]]; S.step = 0; this.stop(); this.top = 0; return this.recompile(); }
    }
    if (!R.ok) return;
    this.stale = true;
    const by = { left: -1, right: 1 }[name];
    if (by) {
      if (S.stage === 'optimizer') { this.stop(); if (R.steps.length) this.advance(by); }
      else if (S.stage === 'dataflow') S.sweep = Math.max(0, S.sweep + by);
      else if (S.stage === 'registers') S.regStep = Math.max(0, Math.min(S.regStep, 1e9) + by);
      return;
    }
    switch (ch) {
      case 'f': case 'F': if (this.functions.length) { S.fn = cycle(this.functions, S.fn, ch === 'f' ? 1 : -1); Object.assign(S, { machine: null, regStep: Infinity, sweep: 1 }); this.top = 0; } return;
      case 'v':
        if (S.stage === 'graph') { S.form = cycle(['lowered', 'ssa', 'opt'], S.form); S.machine = null; }
        if (S.stage === 'dataflow') { S.problem = cycle(Object.keys(DATAFLOW), S.problem); S.sweep = 1; }
        if (S.stage === 'registers') { S.bank = cycle(['ints', 'floats'], S.bank); S.regStep = Infinity; }
        if (S.stage === 'wasm') S.hex = !S.hex;
        this.top = 0;
        return;
      case '+': case '=': case '-': {
        if (S.stage !== 'registers' && S.stage !== 'riscv') return;
        S.regs = clamp(S.regs + (ch === '-' ? -1 : 1), 2, INT_POOL.length);
        R.riscv = emitRiscv(R.optimized, { registers: S.regs });
        Object.assign(S, { regStep: Infinity, ran: null });
        return;
      }
      case 'c': if (S.stage === 'graph') S.heat = !S.heat; return;
      case 's': case 'b':
        if (S.stage !== 'graph') return;
        if (!S.machine) S.machine = new Machine(moduleAt(R, S.form));
        else if (!S.machine.done && !S.machine.trap) stepMachine(S.machine, ch === 'b');
        if (S.machine.frame) S.fn = S.machine.frame.fn.name;
        this.reveal = true;
        return;
      case 'x': S.machine = null; return;
      case ' ':
        if (S.stage !== 'optimizer' || !R.steps.length) return;
        if (this.timer) return this.stop();
        if (S.step >= R.steps.length - 1) S.step = 0;
        this.timer = setInterval(() => { if (!this.advance(1)) this.stop(); this.stale = true; this.onChange(); }, 1500);
    }
  }

  // Asks for a file name. Enter saves; a second Enter confirms replacing a file.
  promptKey(ch, key, name) {
    const p = this.prompt;
    if (name === 'escape') { this.prompt = null; this.message = 'Not saved'; return; }
    if (name === 'return' || name === 'enter') {
      if (this.pasting || !p.text.trim()) return;
      const { path, exists, error } = this.save(p.text.trim(), this.source, p.exists || p.text === this.wrote);
      if (exists) { p.exists = true; return; }
      if (error) { p.error = error; return; }
      this.prompt = null;
      this.file = this.wrote = p.text;
      this.message = `Saved ${path}`;
      return;
    }
    const before = p.text;
    if (name === 'backspace') p.text = [...p.text].slice(0, -1).join('');
    else if (key.ctrl && name === 'u') p.text = '';
    else if (!key.ctrl && !key.meta && ch && !/[\x00-\x1f\x7f]/.test(ch)) p.text += ch;
    if (p.text !== before) { p.exists = false; p.error = ''; }
  }

  overlayKey(ch, name) {
    if (name === 'escape' || ch === 'q' || ch === '?' || name === 'tab') { this.overlay = null; this.top = 0; return; }
    if (this.overlay === 'help') { const by = { up: -1, down: 1, pageup: -10, pagedown: 10 }[name]; if (by) this.top = Math.max(0, this.top + by); return; }
    const list = this.overlay === 'programs' ? SAMPLES : PASSES;
    const by = { up: -1, down: 1, k: -1, j: 1 }[name];
    if (by) { this.choice = (this.choice + by + list.length) % list.length; return; }
    if (name !== 'return' && name !== 'enter' && ch !== ' ') return;
    if (this.overlay === 'programs') { this.overlay = null; this.top = this.left = 0; this.stop(); this.load(list[this.choice].source, list[this.choice].name); return; }
    const id = list[this.choice].id, { S } = this;
    if (name === 'space' || ch === ' ') { S.passes = S.passes.includes(id) ? S.passes.filter(p => p !== id) : [...S.passes, id]; this.stop(); this.recompile(); } else this.overlay = null;
  }

  // ---- Editor ----------------------------------------------------------------------

  sourceKey(ch, key, name) {
    const line = this.lines[this.row], page = this.bodyRows - 4;
    const back = n => n - (/[\udc00-\udfff]/.test(line[n - 1] ?? '') ? 2 : 1), on = n => n + (/[\ud800-\udbff]/.test(line[n] ?? '') ? 2 : 1);
    if (key.ctrl) {
      if (name === 'z' && this.undo.length) { Object.assign(this, this.undo.pop()); this.edited(); }
      if (name === 'a') this.col = 0;
      if (name === 'e') this.col = line.length;
      return;
    }
    switch (name) {
      case 'escape': this.focus = 'stage'; if (this.pending) this.recompile(); return;
      case 'up': case 'down': this.moveTo(this.row + (name === 'up' ? -1 : 1), this.col); return this.follow();
      case 'pageup': case 'pagedown': this.moveTo(this.row + (name === 'pageup' ? -page : page), this.col); return this.follow();
      case 'left': if (this.col) this.col = back(this.col); else if (this.row) this.moveTo(this.row - 1, Infinity); return;
      case 'right': if (this.col < line.length) this.col = on(this.col); else if (this.row < this.lines.length - 1) this.moveTo(this.row + 1, 0); return;
      case 'home': this.col = 0; return;
      case 'end': this.col = line.length; return;
      case 'backspace':
        if (!this.col && !this.row) return;
        this.remember();
        if (this.col) { const to = back(this.col); this.lines[this.row] = line.slice(0, to) + line.slice(this.col); this.col = to; }
        else { this.col = this.lines[this.row - 1].length; this.lines.splice(this.row - 1, 2, this.lines[this.row - 1] + line); this.row--; }
        return this.edited();
      case 'delete':
        if (this.col === line.length && this.row === this.lines.length - 1) return;
        this.remember();
        if (this.col < line.length) this.lines[this.row] = line.slice(0, this.col) + line.slice(on(this.col));
        else this.lines.splice(this.row, 2, line + this.lines[this.row + 1]);
        return this.edited();
      case 'return': case 'enter': {
        // Keep the indentation, one level deeper after '{'.
        const before = line.slice(0, this.col);
        this.remember();
        this.type('\n' + /^ */.exec(before)[0] + (/\{\s*$/.test(before) ? '  ' : ''));
        return this.edited();
      }
    }
    if (key.meta || !ch || /[\x00-\x1f\x7f]/.test(ch)) return;
    this.remember();
    this.type(ch);
    this.edited();
  }
  remember() { this.undo.push({ lines: [...this.lines], row: this.row, col: this.col }); if (this.undo.length > 500) this.undo.shift(); }
  type(text) {
    const line = this.lines[this.row], parts = (line.slice(0, this.col) + text).split('\n'), tail = line.slice(this.col);
    this.lines.splice(this.row, 1, ...parts.slice(0, -1), parts.at(-1) + tail);
    this.row += parts.length - 1;
    this.col = parts.at(-1).length;
  }
  moveTo(row, col) { this.row = clamp(row, 0, this.lines.length - 1); this.col = Math.min(col, this.lines[this.row].length); }
  // Bring what came from the current source line into view.
  follow() {
    if (this.overlay || !this.view) return;
    const at = this.view.lines.findIndex(l => l.line === this.row + 1), seen = this.stageRows;
    if (at >= 0 && !this.view.lines.slice(this.top, this.top + seen).some(l => l.line === this.row + 1)) this.top = Math.max(0, at - 2);
  }

  // ---- Drawing -----------------------------------------------------------------------

  get level() { const i = [0, 1, 2].find(l => LEVELS[l].length === this.S.passes.length && LEVELS[l].every(p => this.S.passes.includes(p))); return i ?? null; }
  get split() { return this.columns >= 90; }
  get bodyRows() { return this.rows - this.head.length - 1; }

  get head() {
    const { S, columns: w } = this;
    const title = `${bold('Strata')}  ${clean(this.name)}`, level = pick([[0, '-O0'], [1, '-O1'], [2, '-O2']], this.level);
    const top = title + ' '.repeat(Math.max(2, w - width(title) - width(level))) + level;
    const stop = id => { const n = ORDER.indexOf(id) + 1; return id === S.stage ? bold(`[${n} ${SHORT[id]}]`) : ` ${n} ${SHORT[id]} `; };
    if (w < 116) {
      const at = ORDER.indexOf(S.stage);
      return [top, ORDER.map((id, i) => (w >= 96 || i === at ? stop(id) : dim(` ${i + 1} `))).join(''), dim('─'.repeat(w))];
    }
    // The same lines as the map in the browser: red front end, blue middle, green and yellow back ends.
    const front = `${stop('tokens')}${red('━━')}${stop('tree')}${blue('━━')}${stop('graph')}${blue('━━')}${stop('dataflow')}${blue('━━')}${stop('optimizer')}`;
    const up = `${green('┳━')}${stop('registers')}${green('━━')}${stop('riscv')}`, down = `${yellow('┗━')}${stop('wasm')}`;
    const pad = ' '.repeat(width(front)), gap = width(up) - width(down);
    return [top, `${front}${up}${green('━┳━')}${stop('output')}`, `${pad}${down}${yellow('━'.repeat(gap + 1) + '┛')}`, dim('─'.repeat(w))];
  }

  sourcePane(w, h) {
    const bad = new Map(this.problems.map(d => [d.span.line, d.severity]));
    const list = this.problems.slice(0, 3).flatMap(d => [`${(d.severity === 'error' ? red : yellow)(`Line ${d.span.line}`)} ${clean(d.message)}`, ...(d.hint ? [dim(`  ${clean(d.hint)}`)] : [])]);
    if (this.problems.length > 3) list.push(dim(`and ${this.problems.length - 3} more`));
    const below = list.slice(0, Math.floor(h / 2)), rows = h - below.length - (below.length ? 1 : 0), cols = w - GUTTER;
    const x = width(clean(this.lines[this.row].slice(0, this.col)));
    this.codeTop = clamp(this.codeTop, this.row - rows + 1, this.row);
    this.codeLeft = clamp(this.codeLeft, x - cols + 1, x);
    this.cursor = { x: GUTTER + x - this.codeLeft, y: this.row - this.codeTop };
    const out = [];
    for (let i = this.codeTop; i < this.codeTop + rows; i++) {
      if (i >= this.lines.length) { out.push(' '.repeat(w)); continue; }
      const here = i === this.row, no = String(i + 1).padStart(4);
      out.push((here ? yellow('▌') : ' ') + (bad.get(i + 1) === 'error' ? red(no) : here ? no : dim(no)) + ' ' + fit(highlight(this.lines[i]), cols, this.codeLeft));
    }
    if (below.length) out.push(dim('─'.repeat(w)), ...below.map(l => fit(' ' + l, w)));
    return out;
  }

  stageView(w) {
    const { S, R } = this;
    if (!this.stale && this.viewWidth === w) return this.view;
    const names = this.functions;
    if (names.length && !names.includes(S.fn)) S.fn = names.includes('main') ? 'main' : names[0];
    let view;
    if (!R.ok && !this.early) view = { bar: '', lines: ['Fix the errors listed under the program to see this stage'] };
    else view = VIEWS[S.stage]({ R, S, fn: S.fn, width: w });
    this.stale = false;
    this.viewWidth = w;
    if (this.reveal && view.show !== null && view.show !== undefined && (view.show < this.top || view.show > this.top + this.stageRows - 6)) this.top = Math.max(0, view.show - 2);
    this.reveal = false;
    return this.view = view;
  }

  overlayPane(w) {
    if (this.overlay === 'help') return { title: 'Keys', about: 'Esc closes this', lines: help(this.runtime, w) };
    const mark = i => (i === this.choice ? blue('▶ ') : '  ');
    if (this.overlay === 'programs') return { title: 'Programs', about: 'Enter opens one. Your edits are lost.', lines: SAMPLES.map((s, i) => mark(i) + (i === this.choice ? bold(s.name) : s.name)) };
    return { title: 'Optimizer passes', about: 'Space turns a pass on or off. Enter closes this.', lines: PASSES.flatMap((p, i) => [`${mark(i)}${this.S.passes.includes(p.id) ? '[x]' : '[ ]'} ${i === this.choice ? bold(p.name) : p.name}`, ...(i === this.choice ? wrap(p.about, w - 6).map(l => dim('      ' + l)) : [])]) };
  }

  stagePane(w, h) {
    let title, about, bar = '', lines;
    if (this.overlay) ({ title, about, lines } = this.overlayPane(w - 2));
    else {
      [title, about] = STAGES[this.S.stage];
      ({ bar, lines } = this.stageView(w - 2));
      const fns = this.functions;
      if (fns.length > 1) title += '  ' + pick(fns.map(n => [n, clean(n)]), this.S.fn);
    }
    const top = [' ' + bold(title), ...wrap(about, w - 2).map(l => ' ' + dim(l)), ...(bar ? [' ' + bar] : []), ''].slice(0, h - 1);
    const rows = this.stageRows = h - top.length;
    this.top = clamp(this.top, 0, Math.max(0, lines.length - rows));
    const out = top.map(l => fit(l, w));
    for (let i = this.top; i < this.top + rows; i++) {
      const l = lines[i], text = typeof l === 'object' ? l.text : l ?? '';
      const linked = !this.overlay && l?.line === this.row + 1;
      out.push((linked ? yellow('▌') : ' ') + fit(text, w - 1, this.overlay ? 0 : this.left));
    }
    const hidden = lines.length - rows - this.top;
    if (hidden > 0 && out.length) out[out.length - 1] = fit(' ' + dim(`↓ ${hidden + 1} more lines`), w);
    return out;
  }

  get hints() {
    const { stage } = this.S;
    if (this.overlay) return this.overlay === 'help' ? '↑↓ scroll  Esc close' : this.overlay === 'programs' ? '↑↓ choose  Enter open  Esc close' : '↑↓ choose  Space on/off  Esc close';
    if (this.focus === 'source') return 'Editing  Esc stages  Ctrl+S save  Ctrl+R run  Ctrl+Z undo  Ctrl+C quit';
    const own = { graph: 'v form  c counts  s step  b block  x stop', dataflow: '←→ sweep  v problem', optimizer: `←→ pass  Space ${this.timer ? 'pause' : 'play'}  t passes`,
      registers: '←→ step  -+ registers  v bank', riscv: '-+ registers', wasm: 'v text/bytes' }[stage];
    // Drop the least important ones until the rest fit.
    const list = [own, this.functions.length > 1 && 'f function', 'p program', 'o level', 'r run', 'Ctrl+S save', '1-9 stage', 'Tab edit', '? help', 'q quit'].filter(Boolean);
    for (const extra of ['Ctrl+S save', 'o level', 'r run', 'p program', 'f function', own]) if (width(list.join('  ')) > this.columns && list.includes(extra)) list.splice(list.indexOf(extra), 1);
    return list.join('  ');
  }

  // The last row: a question, a message or the keys.
  footer() {
    const { prompt: p, columns: w } = this;
    if (!p) return { row: this.message ? clean(this.message) : dim(this.hints), x: null };
    const label = 'Save as: ', note = p.error ? red(clean(p.error)) : p.exists ? yellow('It exists. Enter replaces it, Esc cancels.') : dim('Enter saves, Esc cancels');
    // The end of the name matters most, so keep that in view.
    const text = clean(p.text), room = Math.max(8, w - label.length - 3 - width(note)), from = Math.max(0, width(text) - room);
    return { row: `${bold(label)}${fit(text, Math.min(room, width(text)), from)}   ${note}`, x: label.length + Math.min(room, width(text)) };
  }

  // All rows of the screen, and where the text cursor is (or null).
  frame() {
    const { columns: w, rows: h } = this;
    if (w < 40 || h < 12) return { rows: Array.from({ length: h }, (_, i) => fit(i ? '' : 'Strata needs a window of at least 40 by 12', w)), cursor: null };
    const head = this.head.map(l => fit(l, w)), rows = this.bodyRows;
    const left = this.split ? Math.max(36, Math.floor(w * 0.4)) : w;
    const source = this.split || (this.focus === 'source' && !this.overlay) ? this.sourcePane(left, rows) : null;
    const stage = this.split || !source ? this.stagePane(this.split ? w - left - 1 : w, rows) : null;
    const body = source && stage ? source.map((l, i) => l + dim('│') + stage[i]) : source ?? stage;
    const editing = this.focus === 'source' && !this.overlay;
    const last = this.footer(), cursor = last.x !== null ? { x: Math.min(last.x, w - 1), y: h - 1 } : editing ? { x: this.cursor.x, y: head.length + this.cursor.y } : null;
    return { rows: [...head, ...body, fit(last.row, w)], cursor };
  }
}

const help = (runtime, w) => [
  ...[['1-9', 'go to a stage'], ['↑ ↓ PgUp PgDn', 'scroll'], ['Shift+← →', 'scroll sideways'], ['Tab', 'edit the program, or come back'], ['[ ]', 'move the marked source line'],
    ['p', 'choose a program'], ['o', 'next optimization level'], ['t', 'turn passes on or off'], ['f F', 'next or previous function'], ['r, Ctrl+R', 'run and compare'], ['Ctrl+S', 'save the program to a file'], ['q, Ctrl+C', 'quit'], ['', ''],
    ['← →', 'optimizer pass, data-flow sweep or register step'], ['Space', 'play the optimizer passes'], ['v', 'other form of the current stage'], ['- +', 'fewer or more registers'],
    ['c', 'execution counts in the flow graph'], ['s b x', 'one instruction, one block, stop']].map(([k, what]) => `${bold(k)}${' '.repeat(16 - width(k))}${what}`),
  '', ...wrap('The yellow bar marks a source line and everything that came from it.', w), ...wrap('Nothing is saved unless you press Ctrl+S: the program you type is gone when you quit.', w), '', ...wrap(runtime, w).map(dim),
];

// Writes one file, relative to the folder Strata was started in. It never replaces
// a file unless told to. Returns { path }, { exists } or { error }.
export function saveFile(name, text, replace = false) {
  const path = resolve(name.replace(/^~(?=$|[\\/])/, () => homedir()));
  try {
    writeFileSync(path, text.endsWith('\n') ? text : text + '\n', { flag: replace ? 'w' : 'wx' });
    return { path };
  } catch (e) {
    if (e.code === 'EEXIST') return { exists: true };
    return { error: { ENOENT: 'That folder does not exist', EACCES: 'You may not write there', EPERM: 'You may not write there', EROFS: 'That disk is read-only', EISDIR: 'That is a folder', ENOSPC: 'The disk is full' }[e.code] ?? `Cannot save: ${e.code ?? e.message}` };
  }
}

// ---- Terminal ------------------------------------------------------------------------------

export function start({ source, name, runtime }) {
  const { stdin, stdout } = process;
  let shown = [], closed = false;
  // Serial lines and some containers report a window of 0 by 0.
  const size = () => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
  const app = new App({ ...size(), source, name, runtime, onChange: () => draw(), onQuit: () => quit(0) });
  // Write only the rows that changed, as one update.
  function draw() {
    if (closed) return;
    const { rows, cursor } = app.frame();
    let out = '';
    rows.forEach((r, i) => { if (r !== shown[i]) out += `\x1b[${i + 1};1H${r}`; });
    shown = rows;
    stdout.write(`\x1b[?2026h\x1b[?25l${out}${cursor ? `\x1b[${cursor.y + 1};${cursor.x + 1}H\x1b[?25h` : ''}\x1b[?2026l`);
  }
  function restore() {
    if (closed) return;
    closed = true;
    app.close();
    if (stdin.isTTY) stdin.setRawMode(false);
    stdout.write('\x1b[?2004l\x1b[?25h\x1b[?1049l');
  }
  function quit(code) { restore(); process.exit(code); }

  process.on('exit', restore);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(signal, () => quit(code));
  process.on('uncaughtException', e => { restore(); console.error(e); process.exit(1); });
  stdin.on('end', () => quit(0));
  stdout.on('error', () => process.exit(1)); // the terminal is gone
  stdout.on('resize', () => { Object.assign(app, size()); shown = []; draw(); });
  // Alternate screen, so the shell's own screen comes back untouched; bracketed paste.
  stdout.write('\x1b[?1049h\x1b[2J\x1b[?2004h');
  stdin.setRawMode(true);
  emitKeypressEvents(stdin, { escapeCodeTimeout: 50 });
  stdin.on('keypress', (ch, key) => { app.key(ch, key); draw(); });
  draw();
}
