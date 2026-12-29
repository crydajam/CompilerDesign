import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, version } from '../tools/release.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = t => { const dir = mkdtempSync(join(tmpdir(), 'strata-release-')); t.after(() => rmSync(dir, { recursive: true })); return dir; };
const result = ({ stdout, stderr, status }) => ({ stdout, stderr, status });

test('the single file does the same as the source', async t => {
  const file = join(temporary(t), 'strata.mjs'), { 'strata.mjs': app } = await build();
  writeFileSync(file, app);
  const run = (program, ...args) => result(spawnSync(process.execPath, [join(root, program), ...args], { cwd: root, encoding: 'utf8' }));
  for (const args of [[], ['tui'], ['run', 'examples/tour.strata', '--via=riscv'], ['passes', 'examples/quicksort.strata'], ['asm', 'examples/pressure.strata', '--regs=4'],
    ['wat', 'examples/life.strata'], ['ast', 'examples/tour.strata'], ['run', 'examples/errors.strata'], ['stats', 'examples/queens.strata']]) {
    const single = result(spawnSync(process.execPath, [file, ...args], { cwd: root, encoding: 'utf8' }));
    assert.deepEqual(single, run('bin/strata.js', ...args), args.join(' '));
  }
});

test('a build is repeatable, and the launchers name exactly that file', async () => {
  const a = await build(), b = await build();
  assert.deepEqual(a, b);
  const sum = a.SHA256SUMS.split('  ')[0];
  for (const name of ['run.sh', 'run.ps1']) for (const part of [sum, `'v${version}'`, `/v${version}/strata.mjs'`]) assert.ok(a[name].includes(part), `${name}: ${part}`);
});

test('a released run.sh checks what it downloads', { skip: process.platform === 'win32' }, async t => {
  const site = temporary(t), temp = temporary(t);
  for (const [name, text] of Object.entries(await build({ base: pathToFileURL(site).href }))) writeFileSync(join(site, name), text);
  const run = () => result(spawnSync('sh', [join(site, 'run.sh'), 'run', join(root, 'examples/tour.strata')], { encoding: 'utf8', env: { ...process.env, TMPDIR: temp, STRATA_REF: '', STRATA_RUNTIME: '' } }));
  assert.deepEqual(run(), { stdout: 'total 26384\nsum to 1000 is 500500\n', stderr: '', status: 0 });
  appendFileSync(join(site, 'strata.mjs'), '\nconsole.log("changed");\n');
  const changed = run();
  assert.deepEqual([changed.status, changed.stdout], [1, '']);
  assert.match(changed.stderr, /Strata download does not match its checksum/);
  assert.deepEqual(readdirSync(temp), []);
});

test('the documents name the current version', () => {
  for (const file of ['README.md', 'docs/TERMINAL.md']) {
    const named = [...readFileSync(join(root, file), 'utf8').matchAll(/\bv(\d+\.\d+\.\d+)\b/g)].map(m => m[1]);
    assert.ok(file !== 'README.md' || named.length >= 2);
    assert.deepEqual(named.filter(v => v !== version), [], file);
  }
});
