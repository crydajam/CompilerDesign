# Strata

Strata is a small, statically typed language with an optimizing compiler. It was built for a Compiler Design course. You can follow a program through every stage in the browser and step through each optimization. The compiler is plain JavaScript with no dependencies. It has two backends, WebAssembly and RISC-V (RV32IMD), and it keeps every intermediate stage so you can look at it.

![The optimizer view: a map of the compiler stages, the program, and one optimization step with its reasons](docs/images/optimizer.png)

```
fn main() {
  let data = new int[5];
  for (let i = 0; i < len(data); i++) { data[i] = i * i; }
  print("last", data[4]);
}
```

## Run it without installing anything

One command starts Strata as a terminal app. When you quit, everything it downloaded is deleted. Press `Ctrl+S` first if you want to keep a program you typed.

Linux, macOS and WSL:

```bash
curl -fsSL https://github.com/crydajam/CompilerDesign/releases/download/v1.1.0/run.sh | sh
```

Windows PowerShell:

```powershell
irm https://github.com/crydajam/CompilerDesign/releases/download/v1.1.0/run.ps1 | iex
```

**While this repository is private**, those addresses answer "not found". Use the [GitHub CLI](https://cli.github.com), signed in to an account with access:

```bash
gh release download v1.1.0 -R crydajam/CompilerDesign -p run.sh -O - | sh
```

```powershell
(gh release download v1.1.0 -R crydajam/CompilerDesign -p run.ps1 -O -) -join "`n" | iex
```

Each command names one [release](https://github.com/crydajam/CompilerDesign/releases) and checks what it downloads, so it keeps running the same version.

If you have the project already, `sh run.sh` or `.\run.ps1` does the same with your copy. The [terminal app guide](docs/TERMINAL.md) lists the keys and says exactly what is downloaded.

![The terminal app: the program on the left, one optimizer pass on the right](docs/images/terminal.png)

## Quick start

With Node.js 22 or newer (the register allocator uses `Set.prototype.union`) there is nothing else to install.

```
npm start          # visualizer on http://localhost:8080
npm run tui        # the same stages in the terminal
npm test           # test suite
npm run fuzz       # random programs, every level and backend compared
```

The [visualizer tour](docs/VISUALIZER.md) explains each view.

The command line does the same work as text:

```
node bin/strata.js run    examples/tour.strata               # compile and run
node bin/strata.js run    examples/tour.strata --via=riscv   # run in the RISC-V simulator
node bin/strata.js passes examples/tour.strata               # what each pass did, and why
node bin/strata.js opt    examples/tour.strata -O1           # IR after optimization
node bin/strata.js asm    examples/pressure.strata --regs=4  # RISC-V with 4 registers
node bin/strata.js stats  examples/tour.strata               # compare -O0, -O1, -O2
node bin/strata.js run    examples/errors.strata             # error messages
```

Other commands are `tokens`, `ast`, `ir`, `wat` and `wasm`. Run `node bin/strata.js` for the full list.

## Pipeline

| Stage | File | Method |
|---|---|---|
| Lexer | `src/lexer.js` | hand-written, maximal munch |
| Parser | `src/parser.js` | recursive descent, precedence climbing, panic-mode recovery |
| Checker | `src/checker.js` | nested scopes, static types, implicit `int` to `float` |
| Lowering | `src/lower.js`, `src/ir.js` | three-address code in a control-flow graph |
| Analysis | `src/analysis.js` | dominators, loops, liveness, iterative data flow |
| SSA | `src/ssa.js` | pruned phi placement, renaming, parallel copies |
| Optimizer | `src/optimizer.js`, `src/passes/` | ten passes, repeated until nothing changes (at most 6 rounds) |
| Registers | `src/regalloc.js` | Chaitin-Briggs graph colouring |
| WebAssembly | `src/wasm.js` | structured control flow from the dominator tree, binary encoder |
| RISC-V | `src/riscv.js` | assembly printer and simulator |

`src/interp.js` runs the IR directly. It is the reference the other backends are compared with. `src/compiler.js` connects the stages.

## Effect of optimization

`node bin/strata.js stats examples/quicksort.strata`:

```
level  RISC-V instrs  memory ops  est. cycles  wasm bytes
-O0          1475801      437483      2268270        1044
-O1          1466333      422481      2190441        1014
-O2          1101624      207508      1606310         903
```

These are executed instructions, not program size. **The cycle counts come from a simple cost model** (`CYCLES` in `src/riscv.js`): most instructions cost 1, loads and stores 2, `mul` 3, `div` 20, and a taken jump 1 more. There is no cache, pipeline or branch predictor. Use the numbers to compare levels, not to predict real hardware.

## Testing

The unoptimized program, run by the IR interpreter, is the reference. Every level and backend must match it.

- `npm test` checks each stage and pass, and all examples on every backend.
- `npm run fuzz` does the same with random programs, and shrinks any failure to a few lines.
- `npm run verify:riscv` assembles the RISC-V output with clang and runs it in the Unicorn emulator, so the backend is not only tested by its own simulator. It needs Python 3, clang, lld and `pip install unicorn`.

## Limits

- No strings as values, no structs, no global variables, no modules, no function pointers.
- Memory is never freed. The heap limit is 64 MB. There is no garbage collector.
- A function takes at most 8 parameters. Code can be nested at most 200 levels deep.
- Very large functions compile slowly: about 2 seconds for one with 1500 statements.
- Optimization does not always help. `queens` barely changes. On `sieve`, `-O1` is slightly slower than `-O0` in the cost model. One reason is that a constant folded into a loop test has to be loaded into a register again on each iteration.
- `-O0` still uses the graph-colouring register allocator, so it is not a naive baseline.
- Inlining and loop optimizations have fixed limits and no cost model. There is no instruction scheduling, vectorization or alias analysis beyond element types.
- The optimizer keeps output and arithmetic traps. It may remove a resource error: a tail call that no longer grows the stack, or an unused array that no longer runs out of memory. The recursion depth at which the stack overflows differs between backends.
- `run` has no time limit, so an endless loop runs until you stop it.
- A `.wasm` file from the `wasm` command needs a host that provides the `env` print functions. String text is held by the host, not in the file.

## Documentation

| Document | Contents |
|---|---|
| [Visualizer tour](docs/VISUALIZER.md) | what each view shows, with screenshots |
| [Terminal app](docs/TERMINAL.md) | keys, and what the one-line launcher does to your computer |
| [Language reference](docs/LANGUAGE.md) | grammar, types and exact semantics |
| [How it works](docs/HOW_IT_WORKS.md) | each stage and pass explained, with likely viva questions |
| [Development](docs/DEVELOPMENT.md) | layout, testing, adding a pass or an operator |
| [Examples](examples/README.md) | what each sample program is for |
