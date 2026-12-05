# Blaze compiling Blaze

## What it is

Today `blaze` is a TypeScript program run by Node: `src/compiler/cli.ts` and the
modules under it. Self-hosting means a `blaze` binary, produced by Blaze from
that same tree, that builds the next `blaze`. It is not a second compiler
written in another language and it is not a rewrite of the programs Blaze
compiles: the source of the compiler is the input, and the tests are the same
tests.

The definition of done is a fixed point:

1. The Node compiler builds `blaze-1` from `src/compiler`.
2. `blaze-1` builds `blaze-2` from the same tree.
3. `blaze-2` builds `blaze-3`, and `blaze-2` and `blaze-3` answer the same on
   the conformance corpus.

Byte-for-byte equality of the binaries is not required — a path, a timestamp or
a linker's own ordering may differ — but the build records, the selected
candidates, the IR text and the programs the compiler builds must agree. A
difference is either a bug in the native compiler or a non-determinism the Node
compiler still has, and both are worth fixing.

Two constraints follow from the goal.

- **No name is special.** A file is not compiled because it is the compiler's
  own file, and a function is not trusted because the compiler wrote it. The
  compiler that is running is an ordinary input to the compiler that is building.
- **The source is the specification.** Where the language and the compiler
  disagree, the frontend refuses the construct with a reason. It does not guess,
  and it does not replace source text with something that happens to work.

## The ladder

Self-hosting is reached in rungs, and each rung is a test that can be run before
the next one exists. The order is deliberate: every rung adds one host service
or one language capability that the rung below it does not need.

| rung | what runs | what it proves |
|---|---|---|
| 0 | `blaze --help`, `blaze projects` | argv, exit status, stdout and stderr, and reading a directory |
| 1 | `blaze ir` on a project | the frontend, the contract phase, the semantic IR and JSON |
| 2 | `blaze build` on a library | code generation, the assembler, the linker and spawning a toolchain |
| 3 | `blaze build` on a program | the program body, the runtime and running the delivered binary |
| 4 | `blaze build` on `src/compiler` | the whole compiler, including its own module graph |

## The pipeline

The sources are written as **erasable TypeScript**: `erasableSyntaxOnly` is on
in `src/compiler/tsconfig.json`, so no `enum`, `namespace`, parameter property
or `import =` carries runtime behaviour, and every `interface`, type alias,
generic, `as`, `satisfies` and `import type` can be erased rather than modelled.

| stage | module | what it does |
|---|---|---|
| frontend | `semantics/typescript.ts` | reads a module into declarations, bodies, types and imports |
| module graph | `semantics/module-graph.ts` | resolves imports, links types/values/signatures, rereads files with them |
| contract | `semantics/program.ts`, `semantics/contract.ts` | builds one contract per function, validates it and the body |
| semantic IR | `semantics/ir-function.ts`, `semantics/ir-validate.ts` | resolves a body into typed values, blocks and calls |
| object pass | `semantics/objects.ts`, `semantics/calls.ts` | lays out the objects, links every call to its symbol |
| backends | `toolchain/ir-c.ts`, `ir-machine.ts`, `ir-wasm.ts` | lower the IR to C, x86-64 machine code or WebAssembly |
| runtime | `runtime/abi.ts` | the host services every backend and the native adapter answer |

The self-build builds the compiler through the C backend and the C toolchain,
with the runtime in `runtime/abi.ts`. A native compiler binary is a program the
compiler builds from this tree with `src/compiler/blaze.toml`; the project maps
`#host/model` and `#host/platform` to the native adapters. Neither mapping needs
a model: a build with no `[model]`, no `--model` and no `AI_MODEL` runs the
rules alone, lowers the IR it resolved, verifies it and reviews nothing.
Provider review, replay included, is an optional input to a build and never a
prerequisite for self-building.

### The host boundary

`core/platform.ts` is the only host boundary the compiler sources name. It
re-exports `#host/platform`; `package.json` maps that to
`core/platform-node.ts` for the Node compiler, and `blaze.toml` maps it to
`core/platform-native.ts` for the self-build. The native adapter names no host
module and no host object: it is written in the subset and answers the same
names over the runtime ABI. The Node implementation is a host's implementation
and is not part of the binary.

The host crosses as functions, not as one `host` object: `hostArguments`,
`hostWriteOut`, `hostWriteError`, `hostCwd`, `hostAsk`, `hostSetExitCode`,
`hostBoundHeap`, `hostSpawnSupport`/`hostSpawn`, `hostOnExit`, `hostOnSignal`
and `hostRaiseSignal`. A module-level object annotated with a layout is held as
a shape in the file that writes it, and a compiled function in another module
has no environment to read it from; a function crosses as a link edge. Both
implementations answer the functions, so no source branches on the host.

The runtime carries the text command line the compiler needs: the C and Nim
drivers hand the runtime the host's `argv` texts beside the numeric arguments a
program reads (`blaze_rt_host_arguments_set`, `blaze_rt_host_argument_count`,
`blaze_rt_host_argument`), and `stdoutWrite` writes the output stream the way
`process.stderr.write` writes the error stream.

### The runtime ABI

The runtime is one ABI with one entry per service. `blaze_rt_file_write(path,
text, append)` answers 1, `blaze_rt_file_read(path, mode)` answers a managed
text, `blaze_rt_dir_make(path, parents)` takes the recursive flag, and
`blaze_rt_sleep_ms` answers 1 after the wait. Every entry is implemented on
every side of the boundary: the C runtime, the Nim adapter (`runtime/nim.ts`)
and the wasm host (`toolchain/wasm-host-runtime.ts`). A fixed point compares
what the hosts answer and not only what they accept, so the hosts answer the
same names and the same answers.

## The next slices

What remains for rung 4:

1. **Finish the first native build on the compiler tree.** The native compiler
   reaches the contract phase; each self-build names the next rejected
   candidate. Each one is a compiler bug, not a reason to rewrite the source.
2. **Teach the machine backend closures.** `consoleReporter` builds or reads a
   closure, which the machine backend still refuses, so a self-build that
   targets machine code lowers the whole program with the C backend. Machine
   closures would shorten stage 1, but they are a performance slice rather than
   a correctness gate.
3. **Verify the native fixed point.** Once stage 1 builds stage 2, stage 2 must
   build stage 3. `test/fixed-point.test.ts` compares the IR text of
   representative compiler functions across the three stages.
4. **Broaden the fixed-point comparison.** The test compares a build's exit
   status, stdout, stderr, the IR of representative functions and the delivered
   program's output on a source fixture, plus a deliberately refused source
   whose message and detail all three stages answer identically. The remaining
   comparison is the build records and selected candidates, and a wider fixture
   corpus.
5. **Close the remaining value-model residual.** A bare function reference in a
   program body (a code address rather than a closure) is not yet a value a
   machine-backend field can hold. It has not blocked the C self-build, so it
   follows fixed-point verification.

Exit criterion for rung 4: a Node-built `blaze-1` builds the compiler from a
clean checkout, `blaze-1` and `blaze-2` build the next stages, and the fixed-point
test agrees on stage 2 and stage 3.

## What is not in scope for the first fixed point

- Compiling `test/` and `bench/`. They are not part of the binary and their
  oracle is `node:test`, which the native runtime does not need to carry.
- `blazeup` and `src/optimizer`. They are a separate package and a separate
  program.
- Every model provider. The native compiler needs no model transport at all:
  a build that compiles the compiler runs the rules alone. Provider review,
  including replay fixtures, stays an optional input to a build.
- Incremental builds, if a self-build can be made deterministic without them.
  They are a performance feature, not a correctness one, and the first fixed
  point may run with `--recompile`.
- Performance. The native compiler may be slower than Node at first. The goal is
  the same answer, not the same speed.

## How progress is measured

The measure that matters is a native compiler compiling the compiler.
`test/self-host.test.ts` and `test/self-host-ir.test.ts` are fast diagnostics
for that work: they report sources and constructs outside the subset and
contracts that do not resolve or lower, so a slice that breaks one function is
visible without a full build. Their counts are diagnostics, not targets or
budgets.

A source is not "supported" because a sample of it compiles. It is supported
when the whole module is read, its tests pass under the native build, and the
compiler still refuses the constructs it does not carry with the same message
it gave before.

## Decisions

- **The host is a boundary, not a branch.** `#host/platform` selects the Node
  adapter or the native one; no compiler source names a Node module outside the
  Node adapter. The host is a set of functions, not a shaped object, because a
  function is a link edge and a shaped module value is not yet a value a body
  can read.
- **One ABI answers both hosts.** The runtime carries every service a lowering
  passes, one definition per name, and the C, Nim and wasm hosts answer the same
  values.
- **Module values cross by getter or by inlining.** A written constant is
  inlined; state and constructed values are read through a getter; a re-export
  follows the chain to the declaring module. A whole object returned by a
  function keeps its declared fields and layout, including constant keys and
  `Object.hasOwn`.
- **Whole numbers are fixed-width.** `bigint` is a 64-bit whole until a file's
  literals pass it, then a 256-bit one; the contract evaluator holds it as a
  sign-and-magnitude value so the wraps, shifts and comparisons keep the sign
  the source gives them. A computed value of a narrower whole type beside a
  wide one is refused with the kernel's message; a written choice of numbers is
  widened in both arms. `BigInt(text)`, the wraps and signed comparisons, and
  `Number(bigint)` are answered by the C and machine backends; the wasm host
  still lacks a service for the last.
- **A bool is not a number in a contract.** `result == true`, not `result == 1`.
- **The text codecs are markers.** `TextEncoder`/`TextDecoder` are tracked at
  compile time; their values are the zero they hold and never a contract type.
- **Refusals are the queue.** A gap in the frontend or the IR is reported with
  a reason and a remedy. The report's count is a diagnostic for the queue, not
  a budget: progress is a native binary compiling the sources, not a smaller
  number in a table.

## Where the self-build stands

A native compiler has been delivered by the C self-build. It starts, prints its
usage, `init` writes a project file, and `build` reads the project's `output`,
`backend`, `runtime` and `mode`, resolves the engine fingerprint, reads the
host environment, and enters the contract phase over the compiler's own module
graph.

The smallest project now fails before the compiler tree is reached: a source
that is just `console.log(3)` stops in `ProgramParser` with
`blaze: a dictionary handle that the runtime did not create`. The debug run
shows `TypeScriptParser.tokens` holding a 64-byte token block, while
`ProgramParser` receives a zero-length token block, so the body parser reads
past the array it was given. The next slice is that program-body token array,
then the three-stage build.

The build generates the compiler's functions through the C emitter. Generation
uses two worker processes: three full compiler graphs exhaust this host's
memory and the kernel kills a worker. Workers write only their per-function
artifacts and spools; the parent owns the shared runtime manifest, build
records, linking and delivery.

`consoleReporter` still forces the C backend, so every function is compiled by
`gcc` one at a time. The fixed-point test (`test/fixed-point.test.ts`) is opt-in
with an eight-hour build timeout; the three-stage build is not yet green.
