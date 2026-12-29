// Builds the files of a release into dist/ (or --out=DIR):
//
//   strata.mjs        the command line and terminal app in one file, for Node.js 22 or newer
//   run.sh, run.ps1   the launchers, with this version and the checksum of strata.mjs filled in
//   SHA256SUMS
//
// --base=URL changes where the launchers download from, for testing.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
export const version = JSON.parse(read('package.json')).version;

// Joins the ES modules that `entry` needs. Each becomes a function that returns
// its exports, so names in different files cannot clash. It understands the
// import and export forms this project uses, and stops at any other.
export async function bundle(entry) {
  const order = [], state = new Map(), builtins = new Map();
  const id = file => `$${file.replace(/\.js$/, '').replace(/\W/g, '_')}`;
  const visit = async file => {
    if (state.get(file) === 'done') return;
    if (state.has(file)) throw new Error(`import cycle through ${file}`);
    state.set(file, 'open');
    const needs = [];
    const from = spec => {
      if (spec.startsWith('node:')) { builtins.set(spec, id(spec)); return id(spec); }
      const target = posix.join(posix.dirname(file), spec);
      needs.push(target);
      return id(target);
    };
    const code = read(file)
      .replace(/^#!.*\n/, '')
      .replace(/^import \{([^}]*)\} from '([^']+)';/gm, (_, names, spec) => `const {${names.replace(/ as /g, ': ')}} = ${from(spec)};`)
      .replace(/await import\('([^']+)'\)/g, (_, spec) => from(spec))
      .replace(/^export \{[^}]*\};\n/gm, '')
      .replace(/^export (?=const |function |class |async function )/gm, '');
    const odd = /^(?:import|export)\b.*|\bimport\(.*|\bimport\.meta\b.*/m.exec(code);
    if (odd) throw new Error(`tools/release.js cannot bundle this line of ${file}: ${odd[0]}`);
    for (const f of needs) await visit(f);
    // Ask the module itself what it exports. The entry is a program, so it is never loaded here.
    const names = file === entry ? null : Object.keys(await import(pathToFileURL(join(root, file))));
    order.push(names ? `// ---- ${file}\nconst ${id(file)} = (() => {\n${code}\nreturn { ${names.join(', ')} };\n})();` : `// ---- ${file}\n${code}`);
    state.set(file, 'done');
  };
  await visit(entry);
  const head = [...builtins].map(([spec, name]) => `import * as ${name} from '${spec}';`).join('\n');
  return `#!/usr/bin/env node\n// Strata ${version}, built by tools/release.js. Do not edit.\n${head}\n\n${order.join('\n\n')}`;
}

// Fills in a line such as `RELEASE=''`. The line must exist exactly once.
function fill(text, name, value) {
  const line = new RegExp(`^(\\s*\\$?${name} ?= ?)''$`, 'gm');
  if ((text.match(line) ?? []).length !== 1) throw new Error(`expected one line that sets ${name}`);
  return text.replace(line, (_, start) => `${start}'${value}'`);
}

export async function build({ base = `https://github.com/crydajam/CompilerDesign/releases/download/v${version}` } = {}) {
  const sha = s => createHash('sha256').update(s).digest('hex');
  const app = await bundle('bin/strata.js'), values = [`v${version}`, `${base}/strata.mjs`, sha(app)];
  const launcher = (file, names) => names.reduce((text, name, i) => fill(text, name, values[i]), read(file));
  const files = {
    'strata.mjs': app,
    'run.sh': launcher('run.sh', ['RELEASE', 'RELEASE_URL', 'RELEASE_SUM']),
    'run.ps1': launcher('run.ps1', ['release', 'releaseUrl', 'releaseSum']),
  };
  files.SHA256SUMS = Object.entries(files).map(([name, text]) => `${sha(text)}  ${name}\n`).join('');
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const out = option('out') ?? join(root, 'dist');
  mkdirSync(out, { recursive: true });
  for (const [name, text] of Object.entries(await build({ base: option('base') }))) {
    writeFileSync(join(out, name), text);
    console.log(`${name.padEnd(12)} ${(Buffer.byteLength(text) / 1024).toFixed(0).padStart(4)} KB`);
  }
}
