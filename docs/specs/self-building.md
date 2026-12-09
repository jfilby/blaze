# Blaze compiling Blaze

## Approach

1. Put in fixes for all known issues listed in this file, but do it
sequentially, so that tests can run for each fix independently.

2. When tests pass for all fixes run the self-build.

The reason for this approach is that self-builds take a long time to run, and
needs to be worth it.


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
   *Expected fix:* keep the loop the last slices used — minimise the rejected
   candidate to a Node-versus-C repro in `test/language-features.test.ts`
   (`agreesWithNode`), fix the site that mis-reads it, and re-run. The open
   class behind most of those candidates is the dynamic-to-typed crossing in
   the critical-bugs section below; it is fixed at
   the write or read site, keyed by the type the declaration names, never by a
   runtime-wide conversion of dynamic lists (the reverted bridge, below).
2. **Teach the machine backend closures.** `consoleReporter` builds or reads a
   closure, which the machine backend still refuses, so a self-build that
   targets machine code lowers the whole program with the C backend. Machine
   closures would shorten stage 1, but they are a performance slice rather than
   a correctness gate. *Expected fix:* give a closure the value the C backend
   already gives it — a code address beside its captures (`blaze_fn_capture_t`
   in `toolchain/ir-c.ts`) — and lower the invoke through that address in
   `toolchain/ir-machine.ts`, instead of refusing it (`:8267-8274`,
   `:11459-11463`). The fallback stays whole-program until closures share one
   calling convention across backends: a call shared between a machine-lowered
   and a C-lowered function hands over what only one convention carries
   (`compiler.ts:1426`, `:2242-2258`).
3. **Verify the native fixed point.** Once stage 1 builds stage 2, stage 2 must
   build stage 3. `test/fixed-point.test.ts` compares the IR text of
   representative compiler functions across the three stages. *Expected fix:*
   run the opt-in test (`BLAZE_FIXED_POINT=1`, eight-hour timeout) to
   completion on stage 2 to stage 3, not only stage 1 to stage 2; a stage that
   builds but answers differently is still a failed fixed point.
4. **Broaden the fixed-point comparison.** The test compares a build's exit
   status, stdout, stderr, the IR of representative functions and the delivered
   program's output on a source fixture, plus a deliberately refused source
   whose message and detail all three stages answer identically. The remaining
   comparison is the build records and selected candidates, and a wider fixture
   corpus. *Expected fix:* compare the `inspect` build records (status,
   selected candidate, backend and any backend fallback, engine stamp) with
   volatile fields — absolute paths, timestamps, durations — normalised away,
   and add one fixture per open audit finding (a project whose `blaze.toml`
   escapes a string, a spawn that fills both pipes, a file holding a zero
   byte, a wasm output), so a stage that agrees on the happy path but diverges
   on a finding is caught by the test rather than by the next audit.
5. **Close the remaining value-model residual.** A bare function reference in a
   program body (a code address rather than a closure) is not yet a value a
   machine-backend field can hold. It has not blocked the C self-build, so it
   follows fixed-point verification. *Expected fix:* the same value as slice
   2 with no captures — materialise a `functionRef` in the machine backend as
   the symbol's address (`lea`) where it is stored, instead of the zero
   `toolchain/ir-machine.ts:8098-8102` writes today, and invoke through the
   stored address. A reference zeroed on store must be refused where a field
   or slot can later read it, not silently held.

Exit criterion for rung 4: a Node-built `blaze-1` builds the compiler from a
clean checkout, `blaze-1` and `blaze-2` build the next stages, and the fixed-point
test agrees on stage 2 and stage 3.

## Critical bugs that prevent the fixed point

"Critical" below means one of three things: it stops a stage building the next,
it makes two stages agree on a wrong answer (which the fixed-point definition
above counts as a failure, not a pass), or it hides behind a switch the
self-build's own project turns off (`verifyProgram = false`,
`verifyCandidates = false` in `src/compiler/blaze.toml:12,17`) so the first
build that turns verification back on meets it. Findings are numbered as in the
audit that follows; each carries its expected fix there. This section is the
order to work them in.

| bug | what it prevents | expected fix |
|---|---|---|
| The dynamic-to-typed crossing (the `setFieldOn` slice, *Where the self-build stands*) | Stage 1 building stage 2: a list rebuilt through an untyped field write loses the element type its declared field names, so the program IR the native compiler holds is a dynamic array where the reader expects a compiled block of pointers (`semantics/optimize-ir.ts:65`, writes at `:801`, `:1377` and peers) | Convert at the site, by the declared field type: a write into a field declared `slice<ref<Named>>` grows the compiled block of those pointers, a write into an `any[]` field keeps the dynamic list. The broad runtime bridge that converted on any field write was reverted (`d1101b3`) because it changed legitimate `any[]` fields; the scoped version must not guess from contents. The read-side twins of the same class (a dictionary miss, a short-circuit arm, a cast field read) are fixed one shape at a time in `toolchain/ir-c.ts` (`expression(value, type)` where the use declares the type); expect the next stage-2 candidate to be another site of this class, and fix it the same way with a paired repro |
| 4 + 5: host roots are the cwd, and filesystem failures read as success | The exit criterion itself: a native compiler run from anywhere but `src/compiler` takes its fingerprint, object cache and vendored sources from the wrong tree, hashes an empty tree as a stable fingerprint, and reuses objects built before a runtime edit — or exits with status 2 where Node rejects into a catch | Stamp the install roots into the binary at build time (environment variables keep overriding), fail closed when no root is found instead of falling back to the cwd, and make the fingerprint's `unreadable:` guard reachable by giving the host adapter reads and writes that report failure as a catchable, Node-shaped error instead of raising in the runtime or dropping the runtime's 0/1 answer. Detail under findings 4 and 5 |
| 12: a command's input is written before its output is read | Any native build that verifies: a child that fills its output pipe before reading its input deadlocks against the parent's write, a child that exits early kills the compiler with SIGPIPE, and the timeout starts only after the write. The verifier hands a run request to the delivered program on stdin (`toolchain/verifier.ts:642`), which passes a pipe's capacity for a large function | Put the stdin write in the poll loop beside the reads, non-blocking, on both the C runtime (`runtime/abi.ts:8383-8437`) and its Nim mirror (`runtime/nim.ts:2795-2809`); ignore SIGPIPE for the duration, as `blaze_rt_process_run` already does (`runtime/abi.ts:10383`); start the deadline at spawn so it covers the write |
| 14: a text write stops at its first zero byte | Every WebAssembly module (`\0asm`…) and any file holding a zero byte, read back truncated or written truncated; a fixed point over a wider-than-TypeScript corpus cannot agree | Make the text services length-honest: write and append measure with `blaze_rt_text_length` (`runtime/abi.ts:4948`), not `strlen` (`:7887`, `:10316`), and the read side boxes with the length it already counted (`:7864-7873`) instead of re-measuring through `blaze_rt_box_string` (`:7446`). Mirror the Nim runtime; the wasm host's read decodes as UTF-8 (`toolchain/wasm-host-runtime.ts:2495`), which is lossy for the same bytes |
| 8: the TOML parser silently changes strings | A native compiler reading a project the Node compiler reads differently: `\u00e9` compiles as `u00e9`, `\b`/`\f` are mangled, duplicate keys and redefined tables are accepted, dotted keys and radix integers are refused, and `[__proto__]` mutates a prototype. The self-build parses its own `blaze.toml` with this parser (`#host/toml` in `src/compiler/blaze.toml:54`) | Implement every escape TOML defines (`\b`, `\f`, `\uXXXX`, `\UXXXXXXXX`) and refuse the rest with the offset, instead of dropping the backslash (`core/toml.ts:155-164`); refuse duplicate keys and redefined tables; read dotted keys and `0x`/`0o`/`0b` integers and multiline strings, or refuse each with a reason; look keys up as own properties and write them as own properties, so `__proto__` is data or a refusal, never a prototype write. Acceptance is a differential test against smol-toml, the Node oracle (`core/toml-node.ts:5`) |
| 9: child and command-line services answer differently | Parity rung by rung: the heap bound is unenforced and spawn output is unbounded (a runaway candidate OOMs the compiler that Node would have stopped), a signal is `"4"` where the verifier tests for `"SIGILL"` (`toolchain/verifier.ts:666`), every start failure is `ENOENT`, `hostAsk` reads a piped stdin Node would not touch, `parseArgs` silently drops an unknown option Node throws on, `mkdir` ignores its recursive flag, and `cpus()` puts the architecture in the object-cache key where Node puts the processor model (`runtime/standalone.ts:112-114`) | One parity pass over `core/platform-native.ts`, itemised under finding 9: reuse Node's `ulimit -d` wrapper for the bounded heap, enforce the spawn buffer cap in the runtime append, map signal numbers and errnos to their Node names, gate `hostAsk` on a TTY stdin, mirror `node:util`'s `parseArgs` (throw on unknown option or missing value, expand short clusters, match a short name only at length one), honour `mkdir`'s flag, and answer the CPU model from a host service |
| 11: `mkdtemp` nests the prefix under the temporary directory | Program verification on the native compiler: its one caller passes an absolute prefix (`toolchain/verify-program.ts:315`), every make fails under `/tmp/tmp/…`, and the function eventually answers a directory nothing made — files then fail silently through finding 5 | Treat the prefix as a path, as Node does: absolute stays absolute, relative resolves against the cwd, the suffix appends to the prefix itself, and exhaustion throws instead of returning an unmade path (`core/platform-native.ts:262-270`) |
| 13: a recursive remove follows a symbolic link | Clean builds: removing a build or state directory that is a link empties its target and leaves the link | `lstat`, and remove a link as a file. The correct walk already exists as `blaze_remove_tree` (`runtime/abi.ts:10198-10215`, used by `blaze_rt_path_remove`); make `blaze_rt_file_remove` (`:7944-7968`, still `stat`-based and reached through `fs.rmSync`) delegate to it, and mirror the link check in the Nim runtime (`runtime/nim.ts:2522-2535`) |
| 10: a native compiler cannot validate WebAssembly | `--output wasm` on a native compiler: a valid module is refused, or the fallback runs the blaze binary itself as if it were Node and reports its usage text as contract violations | Refuse the target at resolution time with a `TargetError` that names the missing engine, before any child is spawned (`toolchain/wasm.ts:180`, `:192`, `:201`); distinguish "no engine" from "engine answered" at the platform boundary instead of spelling absence as `undefined`, which lowers to the null handle (`:303-304`). A runtime validator is the longer fix; the refusal is the rung-4 fix |
| The fixed-point comparison is narrower than the bugs | Agreement on 4 functions' IR, one fixture and one refusal while build records, selected candidates and the findings above diverge unobserved | Slice 4's expected fix: compare build records and candidates across stages and add the per-finding fixtures named there |

Not blockers, and not to be worked ahead of the table: machine closures and
the bare-function-reference residual (slices 2 and 5 — the C backend carries
both, and the whole-program C fallback at `compiler.ts:2242-2258` is the
documented cost); the one-worker generation limit (a host-memory constraint —
two full compiler graphs in one host were killed by the kernel — already
expressed as `workerProcesses = 1` and `hostSpawnSupport() = false`, not a
correctness bug); and `verifyProgram`/`verifyCandidates` being off in the
self-build's project, which are masking switches to turn back on per fixture
once findings 12 and 14 land, not bugs in themselves.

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
   *Expected fix:* stamp both roots into the delivered binary at build time —
   the build that writes the binary knows the package it built from — behind
   the existing `BLAZE_SOURCE_ROOT` / `BLAZE_DATA_ROOT` overrides, and fall
   back to searching upward from the executable's own path for the same trees
   (the markers are `src/compiler/blaze.toml` and a `deps/` directory).
   `configuredRoot` must refuse when neither answers, never substitute the
   cwd: a wrong root that is loud fails one run, a wrong root that is quiet
   poisons every fingerprint and cache entry it touches. The fingerprint then
   fails closed as `core/version.ts:148-155` and `:196-211` already intend,
   once finding 5 makes a missing tree reject instead of walking as empty.
   *Acceptance:* a stage-1 binary run from an unrelated directory — a
   fixed-point fixture under the temporary directory is the natural harness —
   answers the same engine stamp as the Node compiler run beside it, and
   editing `runtime/abi.ts` moves `compileFingerprint()` and misses the object
   cache, from any cwd.
5. **A filesystem failure reads as success.** `core/platform-native.ts:178` and
   `:198` drop what the runtime answers where Node rejects or throws: a read of
   a directory is the runtime's empty text (`runtime/abi.ts:7845-7873` — `fopen`
   succeeds on a directory and the first `fread` answers nothing), and
   a missing or unreadable file is worse - `blaze_rt_file_read` raises
   (`:7847`) and a raise prints and exits with status 2 (`:7179-7183`), so a
   missing project, source or replay file ends the native compiler where Node
   rejects into a caller's catch. `writeFile`, `appendFile`, `mkdir`, `copyFile`,
   `rename`, `rm` and `syncFile` (`:183-285`) drop the runtime's 0/1 answer
   (`runtime/abi.ts:7883-7891`, `:10312-10320`, `:10368-10377`), so a
   record write or an artifact copy can report success with nothing on disk and
   the next build reads stale state; `stat` (`:247`) answers a missing path with
   `size: -1` (`runtime/abi.ts:7899-7902`) and `readdir` (`:213`) with an empty list
   — the adapter's loop over a count of `-1` (`runtime/abi.ts:8031-8034`) is
   simply a loop that never runs. It also disarms the fingerprint's own guard:
   `fingerprintSources` catches a walk that throws
   (`core/version.ts:148-155`), and a native walk of a missing directory does
   not throw, so it hashes the empty tree and reports that hash as the engine.
   *Expected fix:* report failure at the boundary, in the shape the callers
   already handle. Add a status-returning read to the runtime ABI (the file
   services at `runtime/abi.ts:7876-7891` already state the rule — every entry
   answers a value and raises nothing — so the read the host adapter uses
   should carry its status beside its text instead of raising); in
   `core/platform-native.ts` check every 0/1 answer the adapter currently
   drops and throw or reject with the path and a Node-shaped `code`
   (`ENOENT`, `EISDIR`, `EACCES`), reject `stat` where the kind is 0, and
   reject `readdir`/`readdirEntries` where the count is `-1`. `mkdir` also
   takes its `recursive` option here (finding 9): the runtime already answers
   the parents flag (`blaze_rt_dir_make`, `runtime/abi.ts:7922`). Mirror the
   entries in the Nim runtime and the wasm host, which raises the same
   "file not found" today (`toolchain/wasm-host-runtime.ts:2490-2500`).
   *Acceptance:* a program compiled through the C backend that reads, writes,
   stats and lists missing paths gets catchable rejections with the same
   codes Node gives, a write to an unwritable path rejects instead of
   reporting success, and `fingerprintSources` on a missing root returns the
   `unreadable:` fingerprint rather than the hash of nothing.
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
   *Expected fix:* complete `core/toml.ts` against the oracle it must match —
   smol-toml, which the Node adapter re-exports (`core/toml-node.ts:5`) and
   which a native build cannot carry. In `readString` (`:145-171`) implement
   `\b`, `\f` and `\uXXXX` / `\UXXXXXXXX` (validating the code point: no
   surrogates, nothing above `0x10FFFF`) and `fail()` on any other escape
   instead of keeping the letter; in `parse` (`:42`) and `readInlineTable`
   (`:221`) refuse a key the table already holds as an own property; in
   `readTable` refuse a final component that redefines an existing non-array
   table (`:105-111`); read dotted keys in assignments by building the nested
   tables the dotted path names, instead of failing at the `.`; read
   `0x` / `0o` / `0b` integers in `readNumber` (`:173-186`) under their radix;
   and read multiline basic and literal strings, or refuse a triple quote with
   a reason rather than misreading it as an empty string followed by text.
   For safety, `fieldOf` / `setFieldOn` (`:10-16`, used at `:42`, `:93`,
   `:107`, `:221`) look up with `Object.hasOwn` and write with
   `Object.defineProperty` semantics, so `[__proto__]` is an own data key or
   a refusal — never a prototype mutation, and never an inherited value read
   as a table the document wrote. *Acceptance:* a new `test/toml.test.ts`
   that differentially parses a corpus — every escape, an invalid escape, a
   duplicate key, a redefined table, dotted keys, radix integers, multiline
   strings, `[__proto__]` — through both this parser and smol-toml, and
   asserts the same value or the same refusal on both sides.
9. **The child and command-line services answer differently.** `hostBoundHeap`
   (`core/platform-native.ts:546-551`, `:625-628`) ignores the byte count, where
   Node wraps the program in `ulimit -d` (`core/platform-node.ts:365-382`), so
   `GENERATED_HEAP_BYTES = 2 GiB` (`core/process.ts:77`) is not enforced and a
   runaway candidate can exhaust the machine. `spawnSync` ignores
   `_maxBufferBytes` (`:517`) and the runtime's output buffer grows without a
   limit (`runtime/abi.ts:8198-8210`, doubling on every append and raising
   out-of-memory only when `realloc` fails), so unbounded output OOMs the compiler
   where Node stops it. A signal is reported as its number (`"4"`, `:535`) where
   Node answers `"SIGILL"`, so the verifier's target hint
   (`toolchain/verifier.ts:666`) never fires, and every start failure is
   `ENOENT` (`:540-542`), so `EACCES` reads as a missing program. `hostAsk`
   (`:583-588`) reads stdin unconditionally, where Node answers `""` without
   reading off a TTY (`core/platform-node.ts:313-327`), so a piped rebuild
   consumes the next line or blocks. `parseArgs` (`:653-708`) drops an unknown
   option (`:693`), ignores a missing value, takes a following option as a value and does
   not expand short clusters; `-undefined` matches the first option without a
   short name, because `String(undefined)` is compared at `:686`. `mkdir` always passes the recursive flag (`:257-259`), and `cpus()`
   answers the architecture as the CPU model (`:379-382`), which is part of the
   runtime object cache key (`runtime/standalone.ts:112-114`).
   *Expected fix:* one parity pass over `core/platform-native.ts`, each item
   against its Node adapter line. `boundedCommand` returns the same
   `/bin/sh` + `ulimit -d` wrapper `platform-node.ts:366-382` returns — the
   wrapper is data the boundary carries, so no host service is missing.
   `spawnSync` passes `_maxBufferBytes` into the runtime command and the
   append in `runtime/abi.ts:8198-8210` stops at the cap, records the
   overflow the process-run answer already spells (`:10379`), and kills the
   child, so the adapter answers the error Node answers at the cap instead of
   a buffer that grows until `realloc` fails. Signal numbers map to names
   (`SIGILL` for 4, and the rest of the table) and errnos to Node codes
   (`EACCES`, `ENOTDIR`, …) in the adapter, from the real errno the runtime
   already returns (`blaze_rt_command_errno`, `runtime/abi.ts:8465-8468`).
   `hostAsk` answers `""` without reading when stdin is not a TTY, using the
   stream service it already uses for stdout (`:558-561`). `parseArgs` mirrors
   `node:util`'s `parseArgs` (`core/platform-node.ts:142`): an unknown option
   and a missing string value are thrown (the CLI's top-level catch reports
   them, `cli.ts:458-462`, where the native parser today silently continues),
   a short cluster expands per character, a value-taking short consumes the
   rest of its token or the next argument, and a short name matches only a
   declared one-character short. `mkdir` passes `options?.recursive === false
   ? 0 : 1` and checks the answer (finding 5). `cpus()` answers the processor
   model from a host service (the runtime reads `/proc/cpuinfo` on Linux) in
   the form `os.cpus()` gives it, so a Node-built and a native-built stage
   key the object cache alike. *Acceptance:* a platform-boundary probe
   compiled through the C backend exercising each service — bounded heap
   kill, spawn output past the cap, a signalled child, a non-executable
   command, `hostAsk` over a pipe, and a differential `parseArgs` corpus
   against `node:util` — answers what the Node adapter answers.
10. **A native compiler cannot validate WebAssembly.** `webAssemblyEngine()`
    answers null (`core/platform-native.ts:426-428`), but the fallback spells
    "no engine" as `undefined` and an undefined literal lowers to the null
    handle (`toolchain/wasm.ts:299-305`), so the child path runs
    `process.execPath` with Node-only flags (`toolchain/wasm.ts:199-207`,
    `:192`, and the runner `toolchain/ir-wasm.ts:5305` uses). In a self-built
    binary `process.execPath` is the blaze binary, whose "unknown command" and
    usage text are then reported as the module's contract violations.
    `--output wasm` refuses valid modules, and a program reading
    `globalThis.WebAssembly` receives null. The engine check belongs in the
    runtime, or the target should be refused with a clear message.
    *Expected fix:* refuse early and distinctly, in the order that fails fast.
    Ask the platform boundary whether an engine exists (`webAssemblyEngine()`
    returning null is the answer; the `globalThis` read at
    `toolchain/wasm.ts:303` must not be the native path to it), and where none
    exists raise a `TargetError` naming the remedy — validate the module with
    a host that has an engine — at target resolution, before
    `inspectInChild` (`:180`, `:199-207`) or the runner (`:192`) can spawn
    `process.execPath` as if it were Node. A child is spawned only where
    `hostExecPath()` names a JavaScript engine, which the native adapter
    answers as empty today (`core/platform-native.ts:610-613`). The longer
    fix is a validator the runtime carries — `moduleServices` already
    hand-parses a module's imports (`toolchain/wasm.ts:243-287`); what an
    engine adds in `boundaryProblems` (`:299-336`) is full validation and the
    typed import/export lists — but rung 4 needs the refusal, and a refusal the three
    stages answer identically is itself a fixed-point fixture. *Acceptance:*
    a native-compiled probe asking for a wasm build answers the refusal with
    the same kind and stage Node gives a module it cannot validate, and no
    path in `toolchain/wasm.ts` spawns the compiler binary as its own
    validator.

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
    *Expected fix:* treat the prefix as the path Node's `fs.mkdtemp` treats
    it as (`core/platform-native.ts:261-270`): an absolute prefix is used
    as-is, a relative one resolves against the process's directory through
    the adapter's own `resolve` (`:88-90`) — never `join(tmpdir(), …)` — the
    suffix appends to the prefix itself, and after the retries the function
    throws (finding 5's shape) instead of returning a path nothing made.
    *Acceptance:* a C-compiled program calling `mkdtemp` with an absolute
    prefix creates the directory under that prefix, with a relative prefix
    beside the caller, and the SQLite verification path
    (`toolchain/verify-program.ts:315`) creates its directory on a native
    build.
12. **A command's input is written before its output is read.**
    `runtime/abi.ts:8383-8393` writes the whole of `command->input` into the
    child's stdin and only then starts the poll loop that drains its output
    (`:8397-8437`). The Node child does not have that shape, and it costs three
    things. A child that exits before it reads all of its input closes the pipe,
    and SIGPIPE is not ignored on this path - `blaze_rt_process_run` does it
    (`:10383`) and this does not - so the write kills the compiler. A child that
    fills its output pipe before it reads its input blocks in `write` while the
    parent blocks in `write` too: neither side runs. And the deadline is taken
    after the write (`:8402-8404`), so the timeout covers neither of those. The
    verifier hands a run request to the delivered program on stdin
    (`toolchain/verifier.ts:642`), and a request for a large function can pass
    the pipe's capacity. The write belongs in the poll loop beside the reads,
    with SIGPIPE ignored for the duration.
    *Expected fix:* restructure the one runner both runtimes carry. In C
    (`runtime/abi.ts:8382-8437`) and in its Nim mirror (`runtime/nim.ts:2794-2809`,
    same write-then-poll shape, deadline taken after the write at `:2809`):
    ignore SIGPIPE for the run, as `blaze_rt_process_run` already does
    (`runtime/abi.ts:10383`); set the stdin pipe non-blocking and add it to
    the poll set with `POLLOUT` while input remains, writing a bounded chunk
    per turn beside the stdout/stderr reads; treat `POLLERR`/`POLLHUP` on
    stdin and an `EPIPE` write as "the child is gone", stop writing, and let
    the exit status say so; and take the deadline's start before the fork, so
    it covers the write, the exec handshake and the drain alike — the kill on
    expiry at `:8440-8443` then bounds the whole run. *Acceptance:* a runtime
    probe whose child writes more than a pipe's capacity before reading
    anything, fed more than a pipe's capacity of input, completes; a child
    that exits at once against a large input leaves the compiler alive to
    report its status; and a child that neither reads nor exits is killed at
    the deadline the caller set.
13. **A recursive remove follows a symbolic link into its target.**
    `runtime/abi.ts:7944-7968` (`blaze_rt_file_remove`) asks `stat` (`:7948`),
    which follows a link, and recurses into the directory it names before
    removing the path. The compiler's `rm` (`core/platform-native.ts:283-285`)
    is lowered to `fs.rmSync` and so to this entry (`toolchain/ir-c.ts:293`,
    `toolchain/ir-machine.ts:233`). Node's `rm` on a symbolic link removes the
    link and not what it names: a build directory or a state directory that is a
    link has its target emptied and the link left. The walk should ask `lstat`
    and remove a link as a file, which is what `blaze_rt_path_remove` already
    does through `blaze_remove_tree` (`:10198-10215`, used at `:10368-10372`).
    *Expected fix:* delete the duplicate walk, do not patch it in place —
    make the recursive arm of `blaze_rt_file_remove` delegate to
    `blaze_remove_tree`, which already `lstat`s (`:10200`) and removes a
    non-directory, link included, as a file, so the two remove services
    cannot drift apart again. Mirror the link check in the Nim runtime,
    whose `dirExists` follows the link into `removeDir`
    (`runtime/nim.ts:2522-2535`): test for the link first and remove the
    link, as its non-directory arm already does for a file. The answer still
    has to be checked by the adapter (finding 5), so a failed remove reports
    instead of reading as success. *Acceptance:* a runtime probe that makes
    a directory with a file in it, links to it, and removes the link
    recursively through `fs.rmSync` in a C-compiled program: the link is
    gone, the target and its file are intact, and removing a real directory
    recursively still empties and removes it.
14. **A text write stops at its first zero byte.** The runtime carries a text
    with its length (`blaze_rt_text_length`, `runtime/abi.ts:4948-4955`), but
    the file services measure it with `strlen`: the write (`:7887`), the
    append (`:10316`) and the box a read answers with (`blaze_rt_box_string`,
    `:7446`, reached from `blaze_rt_file_read` at `:7873` — the read loop
    itself counts the bytes correctly at `:7864-7872` and then hands them to
    a box that re-measures them). A file holding a zero byte is read as the
    text before it and written as the text before it. A WebAssembly module
    begins with `\0asm`, so this is every module:
    `toolchain/ir-wasm.ts:5235` and `:5274` write the module bytes through
    `writeFile`, and `toolchain/wasm.ts:178` reads one back as a text.
    *Expected fix:* take the length the text carries, which is the smaller
    change and keeps one ABI answering both hosts as the runtime section
    above requires. The write and append measure with
    `blaze_rt_text_length(text)` (registry length for a managed text,
    `strlen` only for a compile-time literal, which is the fallback at
    `:4954`). The read side boxes by count: a length-carrying box built on
    `blaze_dyn_text(value, length)` with `count` set to the same length (the
    shape `blaze_rt_box_string` already has at `:7447-7448`, with the length
    given instead of measured), used by `blaze_rt_file_read` with the `len`
    it counted; and `blaze_rt_file_read_text` (`:10321-10328`) answers a
    registry-length text over the counted bytes rather than the bare
    `char*`. Mirror both entries in the Nim runtime, where a `cstring`
    boundary loses the same bytes, and in the wasm host, whose read decodes
    the file as UTF-8 text (`toolchain/wasm-host-runtime.ts:2495`) — lossy
    for any byte that is not valid UTF-8, which a module's header is not.
    The alternative — a byte service for binary callers — stays the fallback
    if a text's bytes ever stop being the file's bytes, but the two callers
    above need no new service once the text services are length-honest.
    *Acceptance:* a C-compiled program writes a text holding a zero byte
    through `writeFileSync` and reads it back at full length, byte for byte;
    a WebAssembly module written at `toolchain/ir-wasm.ts:5235` and read back
    at `toolchain/wasm.ts:178` validates; and the same probe on the Nim
    runtime answers the same length.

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

Since the `setFieldOn` paragraph above, the same crossing has been fixed one
shape at a time, each with a paired Node-versus-C repro in
`test/language-features.test.ts`: a dictionary key a record does not hold
answers the null handle instead of a NaN a source can hold
(`runtime/abi.ts`, `blaze_rt_dict_get`), a short circuit reads its deciding
arm at the type the operator declares, and a field read of a cast written
where it is used reads the pointer the record is rather than the double the
dynamic word is carried in (`toolchain/ir-c.ts`, `objectPointer` through
`expression`). The helper the optimizer rewrites through is still the plain
dynamic write (`semantics/optimize-ir.ts:65`), so the typed
`setFieldOn(record, field, list)` slice above remains the standing stage-2
blocker, and the next stage-2 run is expected to name the next site of the
same class rather than a new one. One host fix named above has landed since:
a command is no longer asked to `chdir` to an empty directory
(`core/platform-native.ts:522-524`).

The audit findings were re-read against the sources at `bab26be` for this
revision, line references updated, and each open finding given the expected
fix recorded under it. The standing is: findings 1, 2, 3, 6 and 7 fixed (the
duplicate `const timedOut` is gone — one declaration remains at
`core/platform-native.ts:532` — the random source is seeded from
`/dev/urandom` in `blaze_rt_initialize`, `runtime/abi.ts:4661-4674`, and a
double accumulator is no longer marked a reduction at
`semantics/parallel.ts:324-327`); findings 4, 5, 8, 9, 10, 11, 12, 13 and 14
open, in the order the critical-bugs table above works them. No stage build
was run to re-derive that order: it is the audit's, re-checked against the
sources, and the first stage-2 build after this revision either confirms it
candidate by candidate or adds the next crossing site to it.
