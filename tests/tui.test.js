import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App, saveFile } from '../tui/app.js';
import { fit, width, wrap, clean } from '../tui/text.js';
import { SAMPLES } from '../src/samples.js';
import { inMain } from './helpers.js';

const strip = s => s.replace(/\x1b\[[\d;]*m/g, '');
const text = app => app.frame().rows.map(strip).join('\n');
const press = (app, ...keys) => { for (const k of keys) k.length === 1 ? app.key(k, { name: k === ' ' ? 'space' : k }) : app.key(undefined, { name: k }); };
const wait = ms => new Promise(r => { setTimeout(r, ms); });
// Every row must fill the window exactly and hold no control codes but colors.
function whole(app, what) {
  const { rows, cursor } = app.frame();
  assert.equal(rows.length, app.rows, what);
  rows.forEach((r, i) => { assert.equal(width(r), app.columns, `${what}, row ${i}: ${strip(r)}`); assert.doesNotMatch(strip(r), /[\x00-\x1f\x7f-\x9f]/, `${what}, row ${i}`); });
  if (cursor) assert.ok(cursor.x >= 0 && cursor.x < app.columns && cursor.y >= 0 && cursor.y < app.rows - (app.prompt ? 0 : 1), `${what}, cursor ${cursor.x},${cursor.y}`);
}

test('text is measured and cut by screen columns', () => {
  assert.equal(width('\x1b[1mab\x1b[22m漢e\u0301'), 5);
  assert.equal(strip(fit('漢字', 3)), '漢 ');
  assert.equal(strip(fit('漢字', 3, 1)), ' 字');
  assert.deepEqual(wrap('one two three', 7), ['one two', 'three']);
  assert.equal(clean('a\x1b[2Jb\r'), 'a·[2Jb·');
});

test('every stage of every program fits every window size', () => {
  for (const { source, name } of SAMPLES.filter(s => ['tour', 'pressure', 'quicksort', 'errors'].includes(s.id))) {
    for (const [columns, rows] of [[40, 12], [80, 24], [95, 30], [130, 40]]) {
      const app = new App({ columns, rows, source, name });
      for (const stage of '12345678') { press(app, stage); whole(app, `${name} ${stage} ${columns}x${rows}`); press(app, 'v', 'left', 'end'); whole(app, `${name} ${stage}v`); }
      for (const overlay of 'pt?') { press(app, overlay); whole(app, overlay); press(app, 'escape'); }
      press(app, 'tab', 'end'); whole(app, 'editor');
      app.close();
    }
  }
  const tiny = new App({ columns: 20, rows: 5 });
  whole(tiny, 'too small');
  tiny.close();
});

test('the stages show what they should', async () => {
  const app = new App({ columns: 130, rows: 60 });
  assert.match(text(app), /Algebra and strength, round 1/);
  press(app, 'right'); assert.match(text(app), /Value numbering, round 1/);
  press(app, 'left', 'left'); assert.match(text(app), /Constant propagation, round 1/);
  press(app, '1'); assert.match(text(app), /188 tokens/);
  press(app, '3', 'c'); assert.match(text(app), /for {2}65× {2}loop header/);
  press(app, 's', 's', 'b'); assert.match(text(app), /instructions executed/); assert.match(text(app), /▶/);
  press(app, '4', 'right'); assert.match(text(app), /Sweep 2/);
  press(app, '6'); for (let i = 0; i < 20; i++) press(app, '-'); assert.match(text(app), /2 registers, \d+ spilled/);
  press(app, '9'); assert.match(text(app), /Running/);
  for (let i = 0; i < 100 && /Running/.test(text(app)); i++) await wait(50);
  assert.match(text(app), /total 26384[\s\S]*-O2 .*[\d,]+/);
  app.close();
});

test('levels and passes can be changed', () => {
  const app = new App({ columns: 130, rows: 40 });
  press(app, 'o'); assert.match(text(app), /\[-O0\]/); assert.match(text(app), /Every pass is off/);
  press(app, 'right', 'left', ' ', '3', 'v', 's', '6'); whole(app, 'nothing optimized');
  press(app, 'o'); assert.match(text(app), /\[-O1\]/);
  press(app, 'o', 't', ' '); assert.match(text(app), /\[ \] Tail recursion/); assert.equal(app.level, null);
  press(app, 'escape', '5'); assert.match(text(app), /1 pass off/);
  app.close();
});

test('the program can be edited', () => {
  const app = new App({ columns: 100, rows: 30, source: 'fn main() {\n}' });
  press(app, 'tab', 'end', 'return');
  assert.deepEqual([app.source, app.row, app.col], ['fn main() {\n  \n}', 1, 2]);
  for (const c of 'print(x);q') press(app, c);
  press(app, 'backspace');
  assert.equal(app.lines[1], '  print(x);');
  assert.match(text(app), /'x' is not defined/); // at once, before the pause that starts a full compile
  whole(app, 'with an error');
  app.key('z', { name: 'z', ctrl: true }); assert.equal(app.lines[1], '  print(x);q');
  press(app, 'backspace');
  // Pasted text keeps its own indentation.
  app.key(undefined, { name: 'paste-start' });
  for (const c of ' // é漢') press(app, c);
  app.key('\r', { name: 'return' }); press(app, '}');
  app.key(undefined, { name: 'paste-end' });
  assert.equal(app.source, 'fn main() {\n  print(x); // é漢\n}\n}');
  press(app, 'home', 'backspace', 'left', 'delete', 'up', 'pagedown', 'escape');
  whole(app, 'after editing');
  assert.equal(app.focus, 'stage');
  app.close();
});

test('Ctrl+S saves one file, and asks before replacing another', t => {
  const dir = mkdtempSync(join(tmpdir(), 'strata-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const app = new App({ columns: 100, rows: 30, source: 'fn main() {\n}', save: (name, ...rest) => saveFile(join(dir, name), ...rest) });
  const save = () => app.key('\x13', { name: 's', ctrl: true }), last = () => strip(app.frame().rows.at(-1));
  const rename = name => { app.key('\x15', { name: 'u', ctrl: true }); press(app, ...name); };
  // Nothing is written without Enter, and keys go to the name instead of the app.
  save(); assert.match(last(), /^Save as: program\.strata/); press(app, 'q', '9'); assert.equal(app.S.stage, 'optimizer');
  whole(app, 'asking for a name');
  press(app, 'escape'); assert.match(last(), /^Not saved/); assert.deepEqual(readdirSync(dir), []);
  // A new file, then the same one again after an edit.
  save(); press(app, 'return'); assert.match(last(), /^Saved .*program\.strata/);
  assert.equal(readFileSync(join(dir, 'program.strata'), 'utf8'), 'fn main() {\n}\n');
  press(app, 'tab', 'end', ' '); save(); press(app, 'return'); assert.match(last(), /^Saved/);
  assert.equal(readFileSync(join(dir, 'program.strata'), 'utf8'), 'fn main() { \n}\n');
  // Somebody else's file needs a second Enter; changing the name takes that back.
  writeFileSync(join(dir, 'mine.txt'), 'keep');
  save(); rename('mine.txt'); press(app, 'return'); assert.match(last(), /It exists/); whole(app, 'asking to replace');
  press(app, 'x', 'backspace', 'return'); assert.match(last(), /It exists/);
  press(app, 'escape'); assert.equal(readFileSync(join(dir, 'mine.txt'), 'utf8'), 'keep');
  save(); rename('mine.txt'); press(app, 'return', 'return'); assert.match(last(), /^Saved/);
  assert.equal(readFileSync(join(dir, 'mine.txt'), 'utf8'), 'fn main() { \n}\n');
  save(); rename('no/such/folder'); press(app, 'return'); assert.match(last(), /That folder does not exist/);
  for (const columns of [40, 60]) { app.columns = columns; rename('a-very-long-name-'.repeat(8)); whole(app, `long name, ${columns}`); press(app, 'return'); whole(app, `after Enter, ${columns}`); }
  app.close();
  // An example is offered under its own name and never counts as already saved.
  const sample = new App();
  sample.key('\x13', { name: 's', ctrl: true }); assert.match(strip(sample.frame().rows.at(-1)), /^Save as: tour\.strata/);
  sample.close();
});

test('a program cannot send escape codes to the terminal', async () => {
  const app = new App({ columns: 100, rows: 30, source: inMain('putc(27); print("]0;title\\r"); print(1 / 0);') });
  press(app, 'r'); app.frame();
  for (let i = 0; i < 100 && !app.S.ran; i++) await wait(50);
  whole(app, 'output');
  assert.match(text(app), /·\]0;title·/);
  assert.match(text(app), /Runtime error: division by zero at line 2/);
  app.close();
});

test('run.sh uses this copy and leaves nothing behind; it clears only its own dead folders', { skip: process.platform === 'win32' }, t => {
  const root = fileURLToPath(new URL('..', import.meta.url)), temp = mkdtempSync(join(tmpdir(), 'strata-test-'));
  t.after(() => rmSync(temp, { recursive: true }));
  const folder = (name, pid) => { mkdirSync(join(temp, name)); if (pid) writeFileSync(join(temp, name, 'strata.pid'), String(pid)); };
  const dead = spawnSync('true').pid;
  folder('strata.deadrun1', dead);          // ours, left by a run that is gone
  folder('strata.liverun1', process.pid);   // ours, still running
  folder('strata.unmarked');                // same kind of name, but not marked as ours
  folder('other.deadrun1', dead);           // marked, but not our name
  folder('strata.garbled1', 'garbage');     // a damaged mark
  const run = (...args) => spawnSync('sh', [join(root, 'run.sh'), ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: temp } });
  assert.equal(run('run', join(root, 'examples/tour.strata')).stdout, 'total 26384\nsum to 1000 is 500500\n');
  assert.deepEqual(readdirSync(temp).sort(), ['other.deadrun1', 'strata.garbled1', 'strata.liverun1', 'strata.unmarked']);
  assert.equal(run('run', 'missing.strata').status, 2);
  assert.ok(existsSync(join(root, 'bin/strata.js')));
});
