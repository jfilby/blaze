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

## What an audit of the native path found

An audit of the half the green diagnostics cannot see — code generation, the C
runtime and the native host adapter — found the following. A finding marked
*verified* was reproduced by a real build and caught by the program verifier
comparing what the source prints against what the delivered program prints; the
rest are read off the sources and the ABI. They are a correctness queue in the
same sense as the refusals above: a fixed point that agrees while one of them is
open is agreeing on the wrong answer. Findings 1, 2, 3, 6 and 7 are fixed: the
C loop reads its bound and step every turn and its serial walk re-reads the
length, the machine walk refuses a body that writes the list it walks, a
reduction is marked only when its combined value is a whole number, the random
source is seeded from the host, and a block refuses a duplicate declaration.

### Lowering

1. **A counted loop's bound and step are hoisted out of the loop** *verified, fixed*.
   `toolchain/ir-c.ts:1352-1357` lifts every bound or step that is not a name or
   a literal into a local above the `for` and tests the loop against that local
   (`:1375`). The source re-evaluates both every turn, so a body that changes
   anything the bound reads changes the trip count: `for (let i = 0; i < 10 -
   total; i += 1) total += 1;` prints 5 in the source and 10 from the compiled
   program. The same hoist lifts an effectful call in a bound out of the loop.
   `toolchain/ir-machine.ts:7258` already answers the changed name by re-reading
   the bound; the C backend has to do the same, and neither may hoist a call
   with effects. With `verifyProgram = false` (the self-build's project) nothing
   catches a compiler function that reaches this shape.
2. **A for-of length is read once** *verified, fixed*. `toolchain/ir-c.ts:1387` hoists
   the length whenever it is not a name or a literal, and
   `toolchain/ir-machine.ts:7654` holds it unconditionally. The source re-reads
   `list.length` every turn, so elements a body appends are visited: a walk that
   pushes one element prints 4 from the source and 3 from the program. A walk
   that mutates the buffer it walks has to re-read the length or be refused.
3. **A reduction over a double is marked exact and lowered to OpenMP**
   *verified, fixed*. `semantics/parallel.ts:265-321` decides a reduction from the
   values combined and never from the accumulator's type, and
   `SemanticReduction.exact` is `true` everywhere and read nowhere
   (`parallel.ts:318`, `ir-text.ts:626`) — the condition the IR comment says a
   reduction over doubles carries is not carried. `let sum = 0; for (...) sum +=
   i + 1 + ...;` is marked, and the C backend writes `#pragma omp parallel for
   reduction(+:sum)` on a `double`; grouping by thread stops being the same
   number once the total passes 2^53 (20000001467108864 against
   20000001500000000), and the answer depends on the team the host chooses. A
   double accumulator must be refused unless the bound proves the total stays
   exact, or `exact` must be the proof the pragma checks.

### The native host

4. **The host roots are the process's current directory.**
   `core/platform-native.ts:352-366` answers `compilerSourceRoot`,
   `compilerDataRoot` and `configuredRoot` from `BLAZE_SOURCE_ROOT` /
   `BLAZE_DATA_ROOT`, then from `process.cwd()`; the Node adapter computes both
   from the package location (`core/platform-node.ts:221-236`) and nothing in the
   tree sets the variables. `PACKAGE_ROOT` (`core/version.ts:35`) drives the
   engine stamp and the object-cache fingerprint, so run from a project directory
   the "engine" is the user's project and an edited program reports "Engine
   changed"; run from the repository root, `compileFingerprint`
   (`core/version.ts:196-211`) reads `runtime/abi.ts` and the rest under the
   wrong root, and finding 5 makes each missing file hash as the empty text, so
   the fingerprint never moves and `objectCache = true` reuses objects built
   before a runtime or toolchain edit. `compilerDataRoot()` is where the vendored
   `deps/facil.io` and `deps/sqlite3` are read from
   (`runtime/facil.ts:103`, `runtime/sqlite-build.ts:35`), so a native compiler
   cannot build an HTTP or SQLite program from a project directory in this
   layout, and no single cwd satisfies both roots. The roots belong to the
   installation and should be found from the binary's own path (or embedded at
   build time); the fixed-point test agrees today only because every stage runs
   with cwd `src/compiler`, which happens to equal the Node package root.
5. **A filesystem failure reads as success.** `core/platform-native.ts:178` and
   `:198` drop what the runtime answers where Node rejects or throws: a read of
   a directory is the runtime's empty text (`runtime/abi.ts:10271-10277`), and
   a missing or unreadable file is worse - `blaze_rt_file_read` raises
   (`:7797`) and a raise prints and exits with status 2 (`:7148-7152`), so a
   missing project, source or replay file ends the native compiler where Node
   rejects into a caller's catch. `writeFile`, `appendFile`, `mkdir`, `copyFile`,
   `rename`, `rm` and `syncFile` (`:183-285`) drop the runtime's 0/1 answer, so a
   record write or an artifact copy can report success with nothing on disk and
   the next build reads stale state; `stat` (`:247`) answers a missing path with
   `size: -1` and `readdir` (`:213`) with an empty list. It also disarms the
   fingerprint's own guard: `fingerprintSources` catches a walk that throws
   (`core/version.ts:148-155`), and a native walk of a missing directory does
   not.
6. **`randomUUID()` is deterministic.** *fixed*. `core/platform-native.ts:416` calls
   `crypto.randomUUID()`, lowered to `blaze_rt_random_uuid`
   (`toolchain/ir-c.ts:305`), which fills its bytes from `rand()`
   (`runtime/abi.ts:7836-7851`). No `srand` exists, so glibc seeds with 1 and
   every process draws the same sequence. `toolchain/verifier.ts:109-119` builds
   the random-vector seed from it: every native run verifies against the same
   vectors while Node draws fresh ones, so a candidate that passes them always
   passes. A compiled program calling `crypto.randomUUID()` repeats too. The
   seed belongs to the host's random source.
7. **A duplicate declaration in a function body is accepted.** *fixed*. The program-body
   parser refuses `const x` twice in one block, the function-body parser does
   not, and the IR keeps both with the last winning; JavaScript and TypeScript
   refuse the program. `core/platform-native.ts:530-531` declares `const
   timedOut` twice. The file is excluded from `tsconfig.json`, so `tsc` never
   sees it, and Node never loads it; the self-build compiles it only because of
   this hole. The two expressions are identical today, so the accident is
   invisible, but an edit that makes them differ would silently change the native
   compiler. The function parser needs the refusal the program parser already
   makes, and the duplicate line should go.
8. **The TOML parser silently changes strings.** `core/toml.ts:155-163`
   understands `\n`, `\t`, `\r`, `\"` and `\\`; every other escape loses its
   backslash and keeps the letter, so an inline `source = "...\u00e9..."`
   compiles `u00e9` where smol-toml reads `é`, with no error; `\b` and `\f` are
   mangled the same way. It also rejects TOML smol-toml accepts (multiline
   strings, hex/octal/binary integers, dotted keys), accepts TOML it refuses
   (duplicate keys, redefined tables), and looks keys up through inherited
   properties (`:93`, `:105`), so `[__proto__]` mutates a prototype. The escapes
   TOML defines should be implemented and the rest refused, with `Object.hasOwn`
   for the lookup.
9. **The child and command-line services answer differently.** `hostBoundHeap`
   (`core/platform-native.ts:545-550`, `:624-627`) ignores the byte count, where
   Node wraps the program in `ulimit -d` (`core/platform-node.ts:365-382`), so
   `GENERATED_HEAP_BYTES = 2 GiB` (`core/process.ts:77`) is not enforced and a
   runaway candidate can exhaust the machine. `spawnSync` ignores
   `_maxBufferBytes` (`:517`) and the runtime's output buffer grows without a
   limit (`runtime/abi.ts:9904-9917`), so unbounded output OOMs the compiler
   where Node stops it. A signal is reported as its number (`"4"`, `:534`) where
   Node answers `"SIGILL"`, so the verifier's target hint
   (`toolchain/verifier.ts:666`) never fires, and every start failure is
   `ENOENT` (`:539`), so `EACCES` reads as a missing program. `hostAsk`
   (`:582-587`) reads stdin unconditionally, where Node answers `""` without
   reading off a TTY (`core/platform-node.ts:313-327`), so a piped rebuild
   consumes the next line or blocks. `parseArgs` (`:652-707`) drops an unknown
   option, ignores a missing value, takes a following option as a value and does
   not expand short clusters; `-undefined` matches the first option without a
   short name. `mkdir` always passes the recursive flag (`:258`), and `cpus()`
   answers the architecture as the CPU model (`:379-382`), which is part of the
   runtime object cache key.
10. **A native compiler cannot validate WebAssembly.** `webAssemblyEngine()`
    answers null (`core/platform-native.ts:420-428`), but the fallback spells
    "no engine" as `undefined` and an undefined literal lowers to the null
    handle (`toolchain/wasm.ts:299-305`), so the child path runs
    `process.execPath` with Node-only flags (`toolchain/wasm.ts:200-207`,
    `toolchain/ir-wasm.ts:5305`). In a self-built binary `process.execPath` is
    the blaze binary, whose "unknown command" and usage text are then reported
    as the module's contract violations. `--output wasm` refuses valid modules,
    and a program reading `globalThis.WebAssembly` receives null. The engine
    check belongs in the runtime, or the target should be refused with a clear
    message.

11. **A temporary directory is made under the temporary directory, whatever
    the prefix says.** `core/platform-native.ts:262-270` joins `tmpdir()` with
    `${prefix}${pid}-${attempt}`. Node's `mkdtemp` appends its suffix to the
    prefix itself: an absolute prefix names an absolute path, and a relative one
    is made relative to the process's directory. The compiler's only caller
    passes an absolute one, `mkdtemp(join(tmpdir(), "blaze-sqlite-"))`
    (`toolchain/verify-program.ts:315`), so the path asked for is
    `/tmp/tmp/blaze-sqlite-...`: the parent is not there, every make fails, and
    after 256 attempts the function answers `/tmp/tmp/blaze-sqlite-`, which
    nothing made. Every file written under it then fails through finding 5's
    dropped answers, and a relative prefix is put in the temporary directory
    where Node puts it beside the caller. The prefix is a path, not a name.
12. **A command's input is written before its output is read.**
    `runtime/abi.ts:8334-8343` writes the whole of `command->input` into the
    child's stdin and only then starts the poll loop that drains its output
    (`:8349`). The Node child does not have that shape, and it costs three
    things. A child that exits before it reads all of its input closes the pipe,
    and SIGPIPE is not ignored on this path - `blaze_rt_process_run` does it
    (`:10333`) and this does not - so the write kills the compiler. A child that
    fills its output pipe before it reads its input blocks in `write` while the
    parent blocks in `write` too: neither side runs. And the deadline is taken
    after the write (`:8353`), so the timeout covers neither of those. The
    verifier hands a run request to the delivered program on stdin
    (`toolchain/verifier.ts:642`), and a request for a large function can pass
    the pipe's capacity. The write belongs in the poll loop beside the reads,
    with SIGPIPE ignored for the duration.
13. **A recursive remove follows a symbolic link into its target.**
    `runtime/abi.ts:7894-7918` asks `stat` (`:7898`), which follows a link, and
    recurses into the directory it names before removing the path. The
    compiler's `rm` (`core/platform-native.ts:284`) is lowered to `fs.rmSync`
    and so to this entry (`toolchain/ir-c.ts:293`,
    `toolchain/ir-machine.ts:233`). Node's `rm` on a symbolic link removes the
    link and not what it names: a build directory or a state directory that is a
    link has its target emptied and the link left. The walk should ask `lstat`
    and remove a link as a file, which is what `blaze_rt_path_remove` already
    does through `blaze_remove_tree` (`:10150`).
14. **A text write stops at its first zero byte.** The runtime carries a text
    with its length (`blaze_rt_text_length`, `runtime/abi.ts:4947-4956`), but
    the file services measure it with `strlen`: the write (`:7833-7841`), the
    append (`:10262-10269`) and the box a read answers with (`:7409-7416`, from
    `:7823`). A file holding a zero byte is read as the text before it and
    written as the text before it. A WebAssembly module begins with `\0asm`, so
    this is every module: `toolchain/ir-wasm.ts:5235` and `:5274` write the
    module bytes through `writeFile`, and `toolchain/wasm.ts:178` reads one back
    as a text. Either the file services take the length the text carries, or
    binary bytes are written and read through a byte service rather than a text
    one.

What the audit found sound: number-to-text formatting matches V8 on `0.1 + 0.2`,
`1e21`, `1e-7`, `1e20`, `5e-324`, `1.7976931348623157e308`, `1/3`, `-0`,
`9007199254740993`, `2 ** 53` and the decimal exponents either side of the
full-form range; module-level `Map`, `let` counter and list state keep their
identity across calls in a compiled C program; and the whole-number,
`u256`/`i256`, structural-hash and format-number unit tests pass.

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

The smallest project now reaches the program-body parser with the token block
the scanner wrote. The parser's token list is a list of the `Token` layout, not
an unshaped handle, and `values[values.length] = value` grows it the way the
source does.

The native build now advances through the module graph. Its `ModuleAnalysis`
fields cross the dynamic bridge as the pointers their declaration names, and
`readModuleGraph` no longer reads a handle where it expects a class table.

The smallest project now reads its body, reaches the contract phase and walks
the program lowering. The frame stack grows the `BlockFrame` pointers its
declaration names.

The print-value crossing is resolved. A dynamic list read at a list of named
references is laid down as the pointers behind its words, and a statement list
grown through a name that aliases a field is written back to the field. The
native compiler reads the smallest project's body, validates its contract,
resolves its semantic IR and enters the program-IR optimizer. It also compiles
its own region analysis: a nested callback keeps the enclosing parameters and
answers its own result rather than inheriting the void of the walker around it.

The region service now names a base by the loop's enter call site: a loop's
next turn rewinds the base it set, while a different loop or a call into
another function starts a base at the current cursor. A callee can no longer
free a block the caller allocated before the call. The runtime probe opens two
regions from two functions and checks that the first function's block survives
the second's rewind.

A callback parameter over a named record is now the pointer the caller
passes. A record expanded from an interface or a union alias carries the
declaration name, and the arrow hints built for a function-typed argument use
it; the general type conversion is unchanged. The interface and union repros
agree with Node on both backends, and the compiler's own IR and subset checks
read all 109 sources.

A marked loop's region now spans one invocation: the C emitter begins it
before the loop, rewinds it at the top of every turn, and finishes it where the
loop is left, and the runtime keeps a stack of invocation bases. Two calls of
one helper each begin their own base. The runtime probe grows a block twice and
checks the first call's block survives the second.

The native compiler's diagnostics place the change precisely: immediately after
`resolveProgram` the program entry's `statements` is a valid compiled block, and
by `markRegionLoops` it is a dynamic array. The optimizer's passes rebuild a
block's statements through a local of `fieldOf(block, "statements")`. The local
is typed `SemanticStatement[]`, but `SemanticStatement` is a name the frontend
does not hold in that module, so the list is dynamic and the field's compiled
reader finds a dynamic array. A push through a name aliasing the field now uses
the field's declared element, which is not the write this pass makes.

A broad runtime bridge that laid a dynamic list down as a compiled block when it
was written into a slice field made the native program IR resolve and validate
and the build reach the C toolchain. It also changed legitimate `any[]` fields,
and five language programs failed, so it was reverted. The host fixes it needed
remain: a command is not asked to `chdir` to an empty directory, and a spawn
result's absence is tested for truth rather than against `undefined`, which the
native record cannot tell from an empty word. The next slice is a typed
`setFieldOn(record, field, list)`: when the record's declared field is a list of
names, the write grows the compiled block of those pointers, while an `any[]`
field keeps the dynamic list it is. The three-stage build follows that.

The build generates the compiler's functions through the C emitter. Generation
uses one worker process on this host: two full compiler graphs exhaust its
memory and the kernel kills the build, so the parent generates in-process.
Workers, where a host has the memory, write only their per-function artifacts
and spools; the parent owns the shared runtime manifest, build records, linking
and delivery. The permanent object cache keeps a rebuild cheap when only one
function's C changed.

`consoleReporter` still forces the C backend, so every function is compiled by
`gcc` one at a time. The fixed-point test (`test/fixed-point.test.ts`) is opt-in
with an eight-hour build timeout; the three-stage build is not yet green.
