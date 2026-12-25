# How Strata works: a study guide

Read this with the visualizer open, or run the commands as you go. Each section gives the idea, the textbook name, where the code is, a real example, and likely questions with short answers.

All examples are output of this compiler. Some show one or two passes on their own, so the effect is easy to see. `node bin/strata.js passes FILE` prints every step with its reason.

**One-minute summary.** Text becomes tokens, then a tree, then a typed tree. The tree becomes a control-flow graph of simple instructions. That graph is put into SSA form, where every value has exactly one definition. Ten passes improve it until nothing changes. Then SSA is removed, values get registers by graph colouring, and two backends emit WebAssembly and RISC-V.

## 1. Lexer

**Idea.** Group characters into tokens. **Name:** maximal munch scanner (a hand-written finite automaton). **Code:** `src/lexer.js`, `lex`.

`fn main() { print(1 + 2 * 3); }` gives this (line:column, type, text; part of the list):

```
1:13  ident        print
1:18  (            (
1:19  int-literal  1
1:21  +            +
```

**Q: What is maximal munch?** Always take the longest token that matches. `<<=` is one token, not `<`, `<`, `=`. The operator list is sorted longest first, so the first match is the longest.

**Q: Why is a lexer separate from the parser?** Tokens are a regular language, so a simple scanner is enough. The parser then never sees spaces or comments.

## 2. Parser

**Idea.** Build a tree that shows structure. **Names:** recursive descent for statements, precedence climbing for expressions, panic-mode error recovery. **Code:** `src/parser.js`; `parseExpr` is the climbing loop.

`1 + 2 * 3` becomes `Binary(+, 1, Binary(*, 2, 3))`, because `*` has level 10 and `+` has level 9.

**Q: How do you get left associativity?** After an operator of level `p`, the right side is parsed with minimum level `p + 1`. So a second operator of the same level cannot join the right side.

**Q: What happens at a syntax error?** The parser reports it, then skips to the next `;` or statement keyword and continues. One run can report several errors.

**Q: Is the grammar LL(1)?** It is almost LL(1). There is no left recursion, because binary operators use a loop. The parser looks two tokens ahead in two places: `[` `]` in a type, and a minus sign before `2147483648`.

## 3. Checker

**Idea.** Find what each name refers to and give each expression a type. **Names:** symbol table with nested scopes, type inference for `let`, coercion. **Code:** `src/checker.js`; `coerce` inserts conversions.

`let x: float = 1;` is stored in the tree as `Cast(float, 1)`. Later stages never convert by themselves.

From `examples/errors.strata`:

```
error: 'totl' is not defined
 --> examples/errors.strata:7:10
  |
7 |   return totl / len(values);
  |          ^^^^
  = help: did you mean 'total'?
```

**Q: Why does one mistake not cause ten errors?** A failed expression gets the type `error`. Any check that sees `error` stays silent.

**Q: How are missing returns found?** Each statement check returns whether control can continue past it. If the body of a non-void function can, that is an error.

## 4. Lowering to IR

**Idea.** Flatten the tree into three-address instructions grouped in basic blocks. **Name:** control-flow graph (CFG). **Code:** `src/lower.js`; the IR is defined in `src/ir.js`.

A basic block is a straight run of instructions. It is entered only at the top and left only at the end, by a `jmp`, `br`, `ret` or `unreachable`.

```
while (n > 0) { ... n--; }          while:
                                      %1 = gt %n, 0
                                      br %1 ? while.body : while.end
```

An array read becomes three instructions: `len`, `check`, `load`. Because the check is a separate instruction, the optimizer can delete it.

**Q: How is `&&` compiled?** With branches, not with an `and` instruction, because the right side must not run when the left side is false. See `condition` and `shortCircuit`.

**Q: Why use an IR at all?** Each optimization is written once and serves both backends. It is also much simpler than either the tree or the target code.

## 5. Data-flow analysis

**Idea.** Compute facts for each block by repeating equations until nothing changes. **Name:** iterative data-flow analysis to a fixed point. **Code:** `src/analysis.js`, `solveDataflow` and `liveness`.

| Problem | Direction | Meet | Question |
|---|---|---|---|
| Live variables | backward | union | may this value still be read? |
| Reaching definitions | forward | union | which assignments may have made this value? |
| Available expressions | forward | intersection | is this already computed on every path? |

For live variables: `out[B] = ∪ in[S]` over successors, `in[B] = gen[B] ∪ (out[B] − kill[B])`.

**Q: Why does it stop?** The sets only grow (union) or only shrink (intersection), and they are finite.

**Q: Why do available expressions start with everything?** The meet is intersection and the loop is solved from an optimiztic start. Starting from the empty set would lose every fact that has to travel round a loop.

**Q: What is a dominator?** A dominates B if every path from the entry to B passes through A. `dominators` uses the iterative algorithm of Cooper, Harvey and Kennedy.

## 6. SSA form

**Idea.** Give every assignment its own name. Where paths meet, a *phi* chooses the value by the edge that was taken. **Name:** static single assignment, built with the algorithm of Cytron et al. **Code:** `src/ssa.js`, `buildSSA`.

```
before                          after
entry:                          entry:
  %x = 1                          %x.1 = 1
while.body:                     while.body:
  br ... ? then : endif           br ... ? then : endif
then:                           then:
  %x = 2                          %x.3 = 2
endif:                          endif:
  ...                             %x.4 = phi [while.body: %x.2], [then: %x.3]
```

There are two steps. First, place phis on the *iterated dominance frontier* of each variable's assignments. That is where an assignment stops dominating, so another value may arrive. Second, walk the dominator tree and rename, with one stack of versions per variable.

**Q: Why SSA?** Each name has one definition, so "which value is this?" needs no analysis. If two instructions use `%x.2`, they use the same value. Constant propagation, value numbering and dead code elimination all become simpler.

**Q: What does "pruned" mean?** A phi is placed only where the variable is live. A phi that nobody reads is waste.

**Q: How do you know SSA is valid?** `verify` checks that every register has one definition, that the definition dominates each use, and that each phi has exactly one input per predecessor.

### Leaving SSA

Real machines have no phi. `destroySSA` replaces each phi with copies at the end of the predecessors. Two problems need care.

**Critical edges.** An edge is critical if its source has several successors and its target has several predecessors. A copy at the end of the source would also run on the other path. A copy at the start of the target would also run for other predecessors. So the edge is split: a new block is put on it, and the copy goes there (`splitEdge`; you see these blocks as `edge` in the assembly).

**The swap problem.** All phis of a block read their inputs at the same moment. This loop swaps `a` and `b`:

```
for:
  %a.2 = phi [entry: 0], [for.body: %b.2]
  %b.2 = phi [entry: 1], [for.body: %a.2]
```

Writing `%a.2 = %b.2` and then `%b.2 = %a.2` would lose the old `%a.2`. `sequentialize` treats the copies as one parallel copy and breaks the cycle with a temporary:

```
  %2 = %a.2
  %a.2 = %b.2
  %b.2 = %2
```

**Q: What is the lost-copy problem?** A phi result is still needed after the loop, but the copy for the next iteration has overwritten it. Splitting critical edges prevents it here, because the copy runs only on the path back into the loop.

## 7. The optimizer

`src/optimizer.js` runs the passes in order and repeats, for at most 6 rounds, until none changes anything. Passes help each other: inlining exposes constants, constants remove branches, removed branches leave dead code. `-O1` runs only CFG cleanup, constant propagation, algebra and dead code. Tail recursion and inlining run once.

**Q: Why repeat?** No single order is best. This is the *phase-ordering problem*. Repeating catches most chances that a later pass creates for an earlier one.

**Q: What must a pass preserve?** The output and the arithmetic traps. A pass may not add a division by zero that the program did not have.

### Tail recursion

**Idea.** A call that is the last thing a function does can reuse the current stack frame. **Name:** tail-call elimination (self calls only). **Code:** `src/passes/calls.js`, `tailRecursion`.

```
before                            after
  %4 = call sumTo(%2, %3)         top:
  ret %4                            %n.1 = phi [entry: %n], [endif: %2]
                                    %acc.1 = phi [entry: %acc], [endif: %3]
                                    ...
                                    jmp top
```

**Q: Is `return n * fact(n - 1)` a tail call?** No. The multiplication happens after the call returns. An accumulator parameter makes it one.

### Inlining

**Idea.** Replace a call with the body of the function. **Name:** procedure integration, bottom-up over the call graph. **Code:** `src/passes/calls.js`, `inlineCalls`.

```
main:17  square is small (2 instructions), so its body replaces the call
square   nothing calls square any more, so it is removed
```

**Q: What is the main benefit?** Not the saved call. The body can now be optimized with the caller's constants.

**Q: Why not inline everything?** Code grows, and a recursive function would never finish. The limits are 32 instructions for the callee and 600 for the caller. Recursive functions are skipped.

### CFG cleanup

**Idea.** Remove unreachable blocks, skip blocks that only jump, merge a block with its only successor, and remove phis whose inputs are all the same. **Names:** unreachable code elimination, jump threading of empty blocks, block merging. **Code:** `src/passes/cleanup.js`, `simplifyCfg` and `trivialPhis`.

```
for.step.2 always follows for.body.2, so they become one block
```

**Q: Why does it matter if it only removes jumps?** Longer blocks give other passes more to see. Load elimination, for example, forgets everything at a join.

### Constant propagation

**Idea.** Prove that values are constant and that branches go one way, both together. **Name:** sparse conditional constant propagation (SCCP), Wegman and Zadeck. **Code:** `src/passes/sccp.js`.

```
let x = 1;
while (n > 0) { if (x != 1) { x = 2; } n--; }
return x;

before                                    after
  %x.2 = phi [entry: %x.1], [endif: %x.4]   (phi, test and x = 2 are gone)
  ...                                       ...
  ret %x.2                                  ret 1
```

Each register starts as *no evidence yet*, may become one *constant*, and may then become *varies*. It only moves in that direction, so each register changes at most twice.

**Q: Why solve values and branches together?** In the example, `x` is constant only if the `if` never runs, and the `if` never runs only if `x` is constant. SCCP assumes both and finds no contradiction. Two separate passes would never prove either.

**Q: Does it fold `1 / 0`?** No. `evaluate` returns `undefined`, the value becomes *varies*, and the trap stays in the program.

### Algebra and strength reduction

**Idea.** Use identities and cheaper instructions. **Names:** peephole optimization, algebraic simplification, strength reduction. **Code:** `src/passes/instcombine.js`, `rewrite`.

```
x / 8        %2 = shr %x, 31        x % 2 == 0      %1 = and %x, 1
             %3 = and %2, 7                         %2 = eq %1, 0
             %4 = add %x, %3
             %1 = shr %4, 3
```

**Q: Why is `x / 8` not just `x >> 3`?** A shift rounds down, division rounds toward zero. `-9 >> 3` is -2 but `-9 / 8` is -1. Adding 7 to negative values first corrects this.

**Q: Why are float rules restricted?** Many integer identities are false for floats.

- `x + 0.0` is not `x` when `x` is `-0.0`. The result is `0.0`.
- `x * 0.0` is not `0.0` when `x` is NaN or infinity.
- `x - x` is not `0.0` when `x` is NaN or infinity.
- `(a + b) + c` and `a + (b + c)` can round differently.
- `!(a < b)` is not `a >= b` when one side is NaN.

Allowed rules include `x * 1.0`, `x - 0.0`, and dividing by a power of two. `x / 4.0` becomes `fmul %x, 0.25`, which is exact because 0.25 has an exact binary form.

### Value numbering

**Idea.** If the same computation already ran on every path here, reuse its result. **Name:** global value numbering (GVN), dominator-tree version with a scoped hash table. **Code:** `src/passes/redundancy.js`, `gvn`.

```
before                           after
  %4 = shl %i.2, 9                 %4 = shl %i.2, 9
  %5 = shl %i.2, 9                 %6 = add %4, %4
  %6 = add %4, %5
```

**Q: Why walk the dominator tree?** A result may be reused only where its definition dominates. The table for a block holds exactly the expressions from its dominators.

**Q: Why can a repeated `check` or division be removed, although it can trap?** If the first one had trapped, the second would never run. If it passed, the second passes too, because SSA operands do not change.

### Load elimination

**Idea.** A value just stored in or loaded from a slot does not need to be read again. **Names:** store-to-load forwarding, redundant load elimination. **Code:** `src/passes/redundancy.js`, `loadElimination`.

```
a[i] = 7; return a[i] + a[i];    store int %a[%i], 7
                                 %6 = add 7, 7
```

**Q: What is aliasing?** Two names for the same memory. A store to `b[j]` may change `a[i]`. So a store forgets every known slot with the same element type, and a call forgets everything. An `int` store cannot change a `float` array.

### Bounds-check elimination

**Idea.** Delete a check that can never fail. **Name:** array bounds-check elimination, using dominating branches and induction over phis. **Code:** `src/passes/redundancy.js`, `boundsChecks`.

```
for (let i = 0; i < len(a); i++) { a[i] = x * y; }

before                           after
  check %i.2 in 0..%1              store int %a[%i.2], %3
  store int %a[%i.2], %3
```

**Q: Why does it need both sides?** The check means `0 <= i` and `i < n`. The loop test gives only `i < n`. An `i` of -5 passes that test and is still out of bounds. The lower side is proved separately, by induction: `i` starts at 0, and `i + 1` is not negative if `i` is not negative.

**Q: Could `i + 1` overflow and become negative?** In general, yes. The pass accepts `i + 1` only where a branch shows `i` is less than some other `int`. Then `i` is not the largest `int`, so adding 1 is safe.

**Q: The backend uses one compare for both sides. How?** `bgeu i, n` compares as unsigned. A negative `i` looks like a very large number, so it fails too.

### Loop-invariant code motion

**Idea.** Work that gives the same result on every iteration moves in front of the loop. **Name:** LICM, on natural loops, into a preheader. **Code:** `src/passes/redundancy.js`, `licm`.

```
before                           after
for:                             entry:
  %1 = len %a                      %1 = len %a
  ...                              %3 = mul %x, %y
for.body:                          jmp for
  %3 = mul %x, %y
```

**Q: What is a natural loop?** For a back edge `n -> h`, where `h` dominates `n`, it is `h` plus every block that can reach `n` without passing `h`.

**Q: What can be moved?** Only pure instructions that cannot trap and whose operands are defined outside. The loop may run zero times, so moving `a / b` could add a trap. Division by a non-zero constant is safe. Loads are not moved.

### Dead code elimination

**Idea.** Delete results nobody uses. **Name:** mark and sweep DCE. **Code:** `src/passes/cleanup.js`, `deadCode`.

Start from instructions with effects (stores, prints, calls, checks) and terminators. Mark everything they need. Remove the rest.

**Q: Why not just delete values with zero uses?** A counter that only feeds itself through a phi has a use: itself. Marking from the roots never reaches it, so it goes.

## 8. Register allocation

**Idea.** Give many values a few registers. Two values that are live at the same time *interfere* and need different registers. That is graph colouring with K colours. **Name:** Chaitin-Briggs. **Code:** `src/regalloc.js`, `allocate`.

| Phase | What it does |
|---|---|
| Build | walk each block backward with the live set; a definition interferes with everything live after it |
| Coalesce | merge the two sides of a copy, so the copy disappears |
| Simplify | remove a node with fewer than K neighbours and push it on a stack; it can always be coloured later |
| Potential spill | if every node has K or more neighbours, push the one with the lowest cost divided by degree |
| Select | pop nodes and give each a colour no neighbour has |
| Spill | a node with no free colour lives in the stack frame |

The cost of a value is its number of uses and definitions, each weighted by 10 for every loop around it.

`node bin/strata.js stats examples/pressure.strata`, `-O2` row, with different `--regs`:

| Registers | Instructions | Memory ops | Est. cycles |
|---|---|---|---|
| 15 | 1928 | 26 | 2190 |
| 8 | 2938 | 434 | 3608 |
| 4 | 3972 | 2066 | 6274 |
| 2 | 5194 | 3294 | 8724 |

**Q: What did Briggs add to Chaitin?** *Optimiztic colouring.* Chaitin spills as soon as simplify gets stuck. Briggs pushes the node anyway, because its neighbours may share colours and leave one free. With 8 registers, `mix` in this example has four potential spills (`p`, `q`, `r`, `s`) but only two real ones (`p`, `q`).

**Q: Why is coalescing "conservative"?** A merged node has more neighbours and might not be colourable. Briggs' test merges only if the result has fewer than K neighbours of degree K or more.

**Q: How does this differ from the textbook?** The textbook rewrites spilled values with loads and stores and starts again. Strata keeps scratch registers (`t0`-`t2`, `ft0`-`ft2`) free for spilled values, so one run is enough. The price is fewer registers for the allocator.

**Q: What about calls?** A value live across a call may only use a callee-saved register (`s1`-`s11`, `fs0`-`fs11`).

## 9. RISC-V

**Idea.** Translate each IR instruction to a few machine instructions. **Name:** instruction selection by macro expansion, plus compare-and-branch fusion. **Code:** `src/riscv.js`; `fuseBranches` is in `src/regalloc.js`.

```
%2 = lt %i.2, 9                  li       t1, 9
br %2 ? for.body : for.ret       bge      t4, t1, main.fill.ret
```

The condition is inverted (`lt` became `bge`) because the loop body is the next block. The code falls through into it without a jump.

**Q: What is in a stack frame?** Spilled values, the callee-saved registers this function uses, and the return address `ra` if it calls anything. `sp` stays aligned to 16 bytes.

**Q: Why is there a `li` for the constant 9?** RISC-V branches compare two registers. They have no immediate form.

**Q: Why test for division by zero?** RISC-V does not trap on it. `div` gives -1. The language promises a trap, so the compiler emits `beqz` first.

## 10. WebAssembly

**Idea.** Rebuild nested blocks and loops from the graph, then encode bytes. **Name:** Ramsey, "Beyond Relooper" (2022), a translation driven by the dominator tree. **Code:** `src/wasm.js`; `tree`, `within` and `branch`.

```
loop
  local.get $i
  i32.const 5
  i32.lt_s
  if
    ...
    br 1          ;; back to the loop
  else
    ...
    return
  end
end
```

**Q: Why does Wasm need structured control flow?** It has no goto. `br n` can only leave the n-th enclosing block or restart an enclosing loop. This lets a browser validate code in one pass, and guarantees that every loop has a single entry.

**Q: How are the blocks placed?** A loop header becomes `loop`. A block where several forward edges meet is placed just after a `block` in its dominator, so a branch out of that `block` lands on it. Any other block is written in place, where its only predecessor branches to it.

**Q: What if the graph is irreducible (a loop with two entries)?** This method cannot handle it. It cannot occur here, because the language has only structured statements.

**Q: Wasm is a stack machine. Where do variables go?** In typed locals. The same colouring, without a register limit, lets values share locals. A value used once in its block can stay on the operand stack.

**Q: Does Wasm division behave like Strata division?** Not fully. `i32.div_s` traps on `-2147483648 / -1`, but Strata wraps. The helper `__div` handles -1 separately and reports division by zero with a line number.

## 11. Is it correct?

The IR interpreter (`src/interp.js`) can run the program before and after any pass, in or out of SSA. The fuzzer (`tools/fuzz.js`) generates random programs and compares every level and backend with the unoptimized IR.

**Q: Does that prove the compiler correct?** No. Testing can show a bug, not its absence. A proof needs a verified compiler such as CompCert.

## Extension exercises

1. **Multiply by 2^k + 1 or 2^k - 1.** Turn `x * 9` into a shift and an add. File: `src/passes/instcombine.js`, `case 'mul'` in `rewrite`. Use `emit` as `case 'div'` does. Check negative `x` and overflow.
2. **Better bounds checks.** `nonNegative` accepts only steps of 1. Accept `i += 2` when a branch shows `i < n` for a constant `n` small enough to rule out overflow. File: `src/passes/redundancy.js`, `boundsChecks`, `case 'add'`.
3. **Fourth data-flow problem.** Add very busy expressions (backward, intersection). File: `src/analysis.js`: add an entry to `DATAFLOW` and compute `gen` and `kill` in `solveDataflow`. Exit blocks have no successors, so the solver already gives them an empty set.
4. **Another spill heuristic.** Replace cost divided by degree with cost alone, or with degree squared. Compare `stats --regs=4` on `pressure` and `matrix`. File: `src/regalloc.js`, the `maybeSpill` branch in `allocate`.
5. **Dead store elimination.** Remove a store that is overwritten by a later store to the same slot in the same block, with no load, call, print or check between them. File: add the function to `src/passes/redundancy.js`, then add one line to `PASSES` in `src/optimizer.js`.
