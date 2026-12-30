# Working on Strata

You need Node.js 22 or newer. The compiler, tests and visualizer have no dependencies and no build step.

## Layout

```
bin/strata.js       command line
run.sh, run.ps1     launchers that install nothing (Linux and macOS, Windows)
src/                the compiler (runs in Node and in the browser)
  compiler.js       connects the stages; start reading here
  passes/           optimizer passes
  explore.js        stage texts and replay logic shared by both visualizers
  samples.js        the example programs
web/                the visualizer
  app.js            one function per stage in VIEWS, plus editing and routing
  graphs.js         flow graph and interference graph drawing
tui/                the terminal app
  app.js            state, keys, editor, drawing
  views.js          one function per stage in VIEWS
  text.js           colors, and measuring and cutting styled text
tests/              node:test suites
tools/              server, fuzzer, RISC-V verifier, example export, release builder
examples/           the programs from src/samples.js as files
docs/               documentation
```

The files in `src/` follow the order of the pipeline. The [README](../README.md#pipeline) lists which file does what.

## Commands

| Command | What it does |
|---|---|
| `npm start` | serves the visualizer on port 8080 (`PORT=3000 npm start` to change it) |
| `npm run tui` | starts the terminal app |
| `npm test` | runs every test |
| `npm run fuzz -- 1000 42` | compares 1000 random programs, starting from seed 42 |
| `npm run release` | builds the files of a release into `dist/` |
| `npm run examples` | rewrites `examples/` from `src/samples.js` |
| `npm run verify:riscv` | checks the RISC-V output in an emulator |

`verify:riscv` also needs Python 3, clang, lld and `pip install unicorn`.

The *Tests* check runs `npm test` on every pull request.

To work without installing anything, open the repository in a GitHub Codespace. `.devcontainer/` sets up Node.js 22 and opens the visualizer after `npm start`.

## How correctness is checked

One idea does most of the work: **the unoptimized program, run by the IR interpreter, is the reference**. Everything else must give the same output and the same runtime error on the same line.

| Check | Catches |
|---|---|
| Unit tests | one stage or pass doing the wrong thing |
| SSA verifier (`verify` in `src/ssa.js`) | a pass that breaks the IR. Runs after every pass when `compile` is given `check: true` |
| Example tests | disagreement between interpreter, WebAssembly and RISC-V simulator, at every level |
| Fuzzer | the same, on random programs. It shrinks a failing program to a few lines |
| RISC-V verifier | assembly that only works in our own simulator. It uses clang and the Unicorn emulator |

Running out of memory or stack is not compared, because optimization may remove the cause. The [language reference](LANGUAGE.md#semantics) says so too.

After any change to `src/`, run `npm test` and then `npm run fuzz -- 500` with a new seed. If the fuzzer finds a bug, add the shrunk program as a test before you fix it.

## Adding an optimizer pass

1. Write a function `(fn, note)` in `src/passes/`. Change `fn` in place. Call `note(text, line)` for each change; the visualizer shows these as the reasons.
2. Add an entry to `PASSES` in `src/optimizer.js` with an `id`, a `name`, a sentence for `about`, and `run`. Position in the list is the order of execution. `-O2` includes every pass.
3. Add a test in `tests/optimizer.test.js`. `optimized(source, 'your-id')` runs only that pass, with the verifier on, and checks that the output did not change.

Both visualizers pick up the new pass by themselves.

Rules a pass must keep:

- Every register has one definition, and that definition dominates every use.
- A phi has exactly one input for each predecessor.
- The graph stays reducible. The WebAssembly backend cannot express a jump into the middle of a loop.
- Do not remove or move an instruction that can trap, print, store or call unless you can prove it is safe. `isPure` and `isRemovable` in `src/ir.js` answer the common cases.

## Adding an operator

1. `src/lexer.js`: add it to `OPERATORS`, longer operators first.
2. `src/parser.js`: add its level to `PRECEDENCE`.
3. `src/checker.js`: give its type rules in `binary`.
4. `src/lower.js`: map it to an IR operation in `BINARY`.
5. `src/ir.js`: define its result in `evaluate`, which the constant folder and interpreter share. Add it to `PURE`, and to `COMMUTATIVE` if that applies.
6. `src/riscv.js` and `src/wasm.js`: emit it.
7. Extend the generator in `tools/fuzz.js` and update [LANGUAGE.md](LANGUAGE.md).

## Changing the launchers

`run.sh` must stay plain POSIX `sh`, and `run.ps1` must work in PowerShell 5.1. Only one function in each deletes a folder (`wipe`, `Remove-Ours`), and it refuses anything that is not a folder the launcher made. Keep it that way.

The *Launchers* check on pull requests runs both without an installed Node.js on Linux, Alpine, macOS and Windows, and fails if a folder is left behind.

## Making a release

1. In a pull request, raise `version` in `package.json` and the version in the README commands. A test fails if they differ.
2. Merge it. The *Release* workflow sees a version without a release, runs the tests, builds the files and publishes them. Then it runs the published launchers on Linux and Windows.

`tools/release.js` joins the modules into `strata.mjs` itself, so there is no bundler to install. It understands only the import and export forms the project uses now, and stops with the line it cannot handle. The same source always gives the same file.

## The website

The *Website* workflow publishes `index.html`, `web/` and `src/` to GitHub Pages when a change to them reaches `main`. The page is plain files with relative addresses, so there is no build step. It shows the newest `main`, not the last release.

## Adding an example

Add it to `src/samples.js`, then run `npm run examples`. A test fails if the two differ.
