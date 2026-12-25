# Strata language reference

A program is a list of functions. Execution starts at `fn main()`, which takes no parameters and returns nothing. Functions may be used before they are defined.

## Lexical rules

- Names: a letter or `_`, then letters, digits or `_`.
- Keywords: `fn let const if else while for break continue return true false new int float bool`.
- Integers: decimal, or hexadecimal with 1 to 8 digits (`0xff`). `0xffffffff` is -1. The literal `2147483648` is allowed only directly after a unary minus.
- Floats: `1.5`, `2e10`, `1.5e-3`. A digit is required on both sides of the point.
- Characters: `'a'` is an `int` literal holding the character code.
- Strings: `"..."` on one line. Escapes: `\n \t \r \0 \\ \" \'`.
- Comments: `// to end of line` and `/* block */`. Block comments do not nest.

The lexer takes the longest operator that matches, so `<<=` is one token.

## Grammar (EBNF)

`{ x }` means zero or more, `[ x ]` means optional. Terminals are in quotes. This follows `src/parser.js`.

```
program     = { function } ;
function    = "fn" name "(" [ params ] ")" [ ":" type ] block ;
params      = param { "," param } [ "," ] ;
param       = name ":" type ;
type        = ( "int" | "float" | "bool" ) { "[" "]" } ;

block       = "{" { statement } "}" ;
statement   = block
            | declaration ";"
            | if-statement
            | "while" "(" expr ")" block
            | "for" "(" [ for-init ] ";" [ expr ] ";" [ simple ] ")" block
            | "break" ";"
            | "continue" ";"
            | "return" [ expr ] ";"
            | simple ";" ;
if-statement = "if" "(" expr ")" block [ "else" ( if-statement | block ) ] ;
declaration = ( "let" | "const" ) name [ ":" type ] "=" expr ;
let-decl    = "let" name [ ":" type ] "=" expr ;
for-init    = let-decl | simple ;
simple      = expr ( "++" | "--" )           (* expr must be a target *)
            | expr assign-op expr            (* left expr must be a target *)
            | expr ;                         (* must be a function call *)
assign-op   = "=" | "+=" | "-=" | "*=" | "/=" | "%="
            | "&=" | "|=" | "^=" | "<<=" | ">>=" ;

expr        = unary { binary-op unary } ;    (* grouped by the table below *)
unary       = ( "-" | "!" | "~" ) unary | postfix ;
postfix     = primary { "[" expr "]" } ;
primary     = int-literal | float-literal | string | "true" | "false"
            | "(" expr ")"
            | "[" [ list ] "]"
            | "new" type "[" expr "]"
            | ( "int" | "float" ) "(" expr ")"
            | name "(" [ list ] ")"
            | name ;
list        = expr { "," expr } [ "," ] ;
```

A *target* is a variable or an index expression such as `a[i]` or `m[i][j]`. Assignment is a statement, not an expression, so `if (x = 1)` is an error. Bodies of `if`, `while` and `for` always need braces.

Binary operators, tightest first. All are left-associative.

| Level | Operators |
|---|---|
| 10 | `*` `/` `%` |
| 9 | `+` `-` |
| 8 | `<<` `>>` |
| 7 | `<` `<=` `>` `>=` |
| 6 | `==` `!=` |
| 5 | `&` |
| 4 | `^` |
| 3 | `\|` |
| 2 | `&&` |
| 1 | `\|\|` |

As in C, `&` binds more loosely than `==`. Write `(x & 1) == 0`.

## Types

| Type | Meaning |
|---|---|
| `int` | 32-bit signed integer |
| `float` | 64-bit IEEE 754 number |
| `bool` | `true` or `false` |
| `T[]` | reference to an array of `T`; `float[][]` is an array of arrays |

- `let x = 1;` infers the type. `let x: float = 1;` declares it. Every variable needs an initial value.
- `const` prevents assignment to the name. The elements of a `const` array can still be changed.
- An `int` is converted to `float` automatically where a `float` is needed. The other direction needs `int(...)`.
- A condition must be `bool`. An `int` is not a condition.
- `% & | ^ << >> ~` work on `int` only. `==` and `!=` work on numbers and `bool`, not on arrays.
- Arrays are references. Assigning or passing an array does not copy it.
- An inner scope may reuse a name from an outer scope. The same scope may not declare a name twice.
- A function with a return type must return on every path. The checker accepts `while (true)` without a `break` as not reaching the end.

## Built-in functions

| Call | Result |
|---|---|
| `print(a, b, ...)` | writes the values separated by spaces, then a newline |
| `write(a, b, ...)` | writes the values with nothing between or after them |
| `putc(code)` | writes one character, using the low 8 bits of `code` |
| `len(array)` | number of elements, `int` |
| `sqrt(x)` | square root, `float` |
| `abs(x)` | absolute value, same type as `x` |
| `int(x)` | converts a `float` or `bool` to `int` |
| `float(x)` | converts an `int` to `float` |

String literals can be used only as arguments of `print` and `write`. Floats always print with a point or exponent (`3.0`), and special values print as `inf`, `-inf` and `nan`.

## Semantics

**Integer arithmetic** wraps to 32 bits.

```
print(2147483647 + 1, -2147483648 / -1, abs(-2147483648));   // -2147483648 -2147483648 -2147483648
print(-7 / 2, -7 % 2);                                       // -3 -1
print(1 << 33, -8 >> 1);                                     // 2 -4
```

Division rounds toward zero and `%` takes the sign of the left operand. A shift uses only the low 5 bits of its count. `>>` keeps the sign.

**Float arithmetic** follows IEEE 754. `1.0 / 0.0` is `inf` and does not trap. `nan` is not equal to anything, including itself.

**`int(float)`** drops the fraction. Values out of range become the nearest `int`: `int(1e20)` is `2147483647`. `int(nan)` is `0`. This matches WebAssembly's `i32.trunc_sat_f64_s`. RISC-V's own `fcvt.w.d` gives the largest `int` for a NaN, so that backend adds three instructions to turn it into 0.

**Traps** stop the program and report the source line where one is known.

| Code | Trap |
|---|---|
| 1 | division by zero (`int` only, `/` and `%`) |
| 2 | array index out of bounds |
| 3 | array size is negative |
| 4 | out of memory (64 MB heap) |
| 5 | time limit reached (only where a limit is set) |
| 6 | stack overflow |

Output written before a trap is kept. The command line exits with status 3. Traps 4 and 6 depend on resources, so optimization may remove them.

**Evaluation order** is left to right.

- `&&` and `||` skip the right side when the left side decides the result.
- `print` and `write` evaluate all arguments before writing anything.
- `a[i] = e` evaluates `a`, `i`, then `e`. The bounds check comes after that.
- `a[i] += e` checks and reads the old `a[i]` first, then evaluates `e`, then stores.

**Arrays.** `new int[n]` is filled with `0`, `0.0` or `false`. `new int[][n]` is filled with empty arrays of length 0, so each row must be assigned before use. `[1, 2.5]` is a `float[]`. An empty `[]` is allowed only where the type is known, for example `let a: int[] = [];`.

## Limits

- At most 8 parameters per function.
- At most 200 levels of nested blocks or expressions.
- A 64 MB heap that is never freed.
