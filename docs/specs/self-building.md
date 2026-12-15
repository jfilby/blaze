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
   *Expected fix:* keep the loop the last slices used — minimise the rejected
   candidate to a Node-versus-C repro in `test/language-features.test.ts`
   (`agreesWithNode`), fix the site that mis-reads it, and re-run. The open
   class behind most of those candidates is the dynamic-to-typed crossing in
   the critical-bugs section below; it is fixed at
   the write or read site, keyed by the type the declaration names, never by a
   runtime-wide conversion of dynamic lists (the reverted bridge, below).
   *Standing at `5bf2a48`:* the crossing sites fixed since `bab26be` are the
   typed-list box and field write (`a795ec5`), a field read of an awaited
   record (`250a016`), a live literal record's handle, an unshaped `ref<any>`
   field's word and an array argument's length binding (`780c618`), a record's
   number and truth fields boxed as handles and the driver's text builtins
   reading raw text (`64dffc9`, partly reverted — see the optional-number
   decision below), and a rest-signature function value called at the arity
   the source wrote (`5bf2a48`). No stage-build result is recorded since
   `a795ec5`, so the next candidate is still unnamed; expect it to be
   another site of this class, and fix it the same way with a paired repro.
2. **Teach the machine backend closures.** `consoleReporter` builds or reads a
   closure, which the machine backend still refuses, so a self-build that
   targets machine code lowers the whole program with the C backend. Machine
   closures would shorten stage 1, but they are a performance slice rather than
   a correctness gate. *Expected fix:* give a closure the value the C backend
   already gives it — a code address beside its captures (`blaze_fn_capture_t`
   in `toolchain/ir-c.ts`) — and lower the invoke through that address in
   `toolchain/ir-machine.ts`, instead of refusing it (`:8267-8275`,
   `:11459-11463`, unchanged at `5bf2a48`). The fallback stays whole-program
   until closures share one calling convention across backends: a call shared
   between a machine-lowered and a C-lowered function hands over what only
   one convention carries (`compiler.ts:2242-2258`). One narrower fallback
   exists since `5bf2a48`: the offline benchmark (`offline-build.ts`) builds
   a function the machine backend refuses as the C object an ordinary build
   keeps, so its driver's references resolve — a benchmark convenience, not
   the shared calling convention.
3. **Verify the native fixed point.** Once stage 1 builds stage 2, stage 2 must
   build stage 3. `test/fixed-point.test.ts` compares the IR text of
   representative compiler functions across the three stages. *Expected fix:*
   run the opt-in test (`BLAZE_FIXED_POINT=1`, eight-hour timeout) to
   completion on stage 2 to stage 3, not only stage 1 to stage 2; a stage that
   builds but answers differently is still a failed fixed point.
4. **Broaden the fixed-point comparison.** The test compares a build's exit
   status, stdout, stderr, the IR of representative functions and the delivered
   program's output on a source fixture, plus a deliberately refused source
   whose message and detail all three stages answer identically. *Landed
   (`d37d1dd`):* the `inspect` build records are compared with volatile fields
   (the clock, durations and absolute paths) normalised away, and a fixture
   whose file holds a zero byte is built and run by every stage. *Expected
   fix, remaining:* snapshot each stage's record where its build finishes —
   the comparison as written reads the one record the last build left in
   `src/compiler/.blaze` three times (`inspectProject` reads the stored
   record, `compiler.ts:3628-3637`), so the three records agree by
   construction and catch nothing; capture the normalised record from
   `delivered()` after each build instead. One fixture per remaining audit
   residual still to add (a project whose `blaze.toml` escapes a string, a
   spawn that fills both pipes, a wasm output on an engineless host), so a
   stage that agrees on the happy path but diverges on a finding is caught
   by the test rather than by the next audit. The fixture comparisons,
   which inspect right after each stage's own fixture build, do not have
   the snapshot defect.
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
| The dynamic-to-typed crossing (the `setFieldOn` slice, *Where the self-build stands*) — the named slice landed, the class is still the standing stage-2 risk | Stage 1 building stage 2: a list rebuilt through an untyped field write loses the element type its declared field names, so the program IR the native compiler holds is a dynamic array where the reader expects a compiled block of pointers (`semantics/optimize-ir.ts:65` is still the plain dynamic write, writes at `:801`, `:1377` and peers) | *Landed (`a795ec5`):* the declared element type decides the box at the crossing — a named reference or block boxes as handles (`blaze_rt_box_sequence` kind 3, `runtime/abi.ts:7652-7657`, chosen in `toolchain/ir-c.ts:2321-2338`), an unshaped reference as the word it already is (kind 4), and the field write lays a dynamic list back down as the block of pointers a `slice<ref<Named>>` field names (`blaze_rt_field_lays_pointers`, `runtime/abi.ts:5927-5936`), while an `any[]` field keeps the dynamic list; never guess from contents (the reverted broad bridge, `d1101b3`). Read-side twins keep landing one shape at a time (dictionary miss, short-circuit arm, cast and awaited-record field reads, a live record's handle, a number field boxed at the crossing). Expect the next stage-2 candidate to be another site of this class, and fix it the same way with a paired repro. Do not revive the reverted optional-number dynamic union for it (see Decisions) |
| 4 + 5: host roots are the cwd, and filesystem failures read as success — mostly landed (`a3dfe72`, `fd6b188`), residuals below | A native compiler run from anywhere but `src/compiler` took its fingerprint, object cache and vendored sources from the wrong tree and reused stale objects; a missing file still exits with status 2 where Node rejects into a catch | *Landed:* roots are found by walking up from the running program for their markers (`core/version.ts` for the source tree, `deps` for vendored data), the environment still overrides, and a directory without a marker answers the empty text rather than being taken as a root (`core/platform-native.ts:372-416`); every dropped 0/1 answer is now checked and a `0` is a loud refusal (`refused`, `:178-181`), which also makes the fingerprint's `unreadable:` guard reachable on a missing tree. *Remaining:* the roots are not stamped into the binary, and the data marker is still any `deps` ancestor of the cwd when the binary was copied away from its tree; a read of a missing file still raises in the runtime (`blaze_rt_file_read`, `runtime/abi.ts:7877`) and ends the process instead of a catchable rejection, the refusal error carries no Node-shaped `code`, and `open().sync()` still drops its answer (`core/platform-native.ts:318-327`). Detail under findings 4 and 5 |
| 12: a command's input is written before its output is read — C landed (`d2758e7`), residuals below | Any native build that verifies: a child that fills its output pipe before reading its input deadlocks against the parent's write, a child that exits early kills the compiler with SIGPIPE, and the timeout starts only after the write. The verifier hands a run request to the delivered program on stdin (`toolchain/verifier.ts:642`), which passes a pipe's capacity for a large function | *Landed in C:* the write is a third poll fd beside the reads, SIGPIPE is ignored for the run, and a closed pipe ends the write (`runtime/abi.ts:8430-8517`). *Remaining:* the stdin fd is blocking and each turn writes the whole remainder in one `write` (`:8479`), so a large input still blocks the turn while the child blocks writing output — set the fd non-blocking and write a bounded chunk per turn; the deadline starts after the blocking exec-pipe read (`:8440`, `:8451-8452`), not at spawn; and the Nim mirror is untouched, still write-whole-then-poll with no SIGPIPE ignore (`runtime/nim.ts:2800-2814`) |
| 14: a text write stops at its first zero byte — C landed (`d2758e7`), mirrors remain | Every WebAssembly module (`\0asm`…) and any file holding a zero byte, read back truncated or written truncated; a fixed point over a wider-than-TypeScript corpus cannot agree | *Landed in C:* write, append and the read box measure with the length the text carries (`blaze_rt_text_length`, `runtime/abi.ts:7917`, `:10393`ff; the read boxes by count at `:7900-7903`), and a fixture in the fixed-point test holds every stage to it. *Remaining:* the Nim runtime's file services cross `cstring` and lose the same bytes (`runtime/nim.ts:2303-2309`, `:2477`), the wasm host's read still decodes the file as UTF-8 (`toolchain/wasm-host-runtime.ts:2495`), and a command's stdin is still measured with `strlen` (`runtime/abi.ts:8432`), so input holding a zero byte is truncated on the C path too |
| 8: the TOML parser silently changes strings — mostly landed (`32e04e6`), residuals below | A native compiler reading a project the Node compiler reads differently: `\u00e9` compiled as `u00e9`, `\b`/`\f` mangled, duplicate keys and redefined tables accepted, dotted keys and radix integers refused. The self-build parses its own `blaze.toml` with this parser (`#host/toml` in `src/compiler/blaze.toml:54`) | *Landed:* every escape TOML defines is read and the rest refused with the offset (`core/toml.ts:195-230`), duplicate keys and redefined tables are refused (`:59`, `:96-100`, `:329`), dotted keys, radix integers and multiline strings are read (`:45-60`, `:248-265`), and lookups are own-property (`:47`, `:317`). *Remaining:* an intermediate dotted `__proto__` is neither data nor refusal — `__proto__.x = 1` replaces the target's prototype (`:45-56`, `:315-326` refuse only the final component, `:142-144`), where smol-toml answers an own data key; a `[table]` header after a dotted key defined its parent is accepted where smol-toml refuses a redefinition; underscores are stripped anywhere in a number (`:260`, `:274`). Acceptance still owed: the corpus in `test/toml.test.ts` asserts hand-stated values, not a differential run against smol-toml, the Node oracle (`core/toml-node.ts:5`) — add the oracle side so a residual like these is a failing test, not an audit note |
| 9: child and command-line services answer differently — mostly landed (`32e04e6`, `64dffc9`), residuals below | Parity rung by rung: the heap bound was unenforced, spawn output unbounded, a signal `"4"` where the verifier tests for `"SIGILL"` (`toolchain/verifier.ts:666`), every start failure `ENOENT`, `hostAsk` reading a piped stdin, `parseArgs` dropping an unknown option, `mkdir` ignoring its flag, `cpus()` answering the architecture in the object-cache key (`runtime/standalone.ts:112-114`) | *Landed:* the `ulimit -d` wrapper, the runtime output cap answering `ENOBUFS`, signal and errno names, the TTY gate on `hostAsk`, `mkdir`'s flag, the CPU model from `/proc/cpuinfo`, and `parseArgs` throwing on an unknown option, a value given to a boolean, and a missing value (`core/platform-native.ts:541-673`, `:706-709`, `:822-833`). *Remaining:* `parseArgs` does not expand a short cluster or take an attached short value (`-vo x` and `-ox` throw where `node:util` accepts both, verified against Node), and a value-taking option consumes a following option token as its value where Node refuses; the errno and signal tables stop part-way (`E<num>` / `SIG<num>` past them, `:541-577`); the Nim runtime's `blaze_rt_command_max_output` only answers the handle (`runtime/nim.ts:2732-2735`), so the cap is a C-runtime service today; and no platform-boundary probe test exercises these services through a compiled program yet |
| 11: `mkdtemp` nests the prefix under the temporary directory — landed (`a3dfe72`) | Program verification on the native compiler: its one caller passes an absolute prefix (`toolchain/verify-program.ts:315`), every make failed under `/tmp/tmp/…`, and the function answered a directory nothing made — files then failed silently through finding 5 | *Landed:* the prefix is the path, as Node reads it — the suffix appends to the prefix itself with no `tmpdir()` join, and exhaustion is a refusal (`core/platform-native.ts:273-284`). No dedicated test; the acceptance exercise is a C-compiled `mkdtemp` probe beside the SQLite verification caller |
| 13: a recursive remove follows a symbolic link — C landed (`a3dfe72`), Nim remains | Clean builds: removing a build or state directory that is a link emptied its target and left the link | *Landed in C:* `blaze_rt_file_remove` asks `lstat` (`runtime/abi.ts:7974-8000`), so a link is removed as a file at any depth of the walk, with a paired repro on both backends (`test/language-features.test.ts`, "a recursive remove unlinks a symbolic link"). *Remaining:* the duplicate walk was patched in place rather than delegated to `blaze_remove_tree`, so the two remove services can still drift; and the Nim mirror still tests `dirExists`, which follows the link into `removeDir` (`runtime/nim.ts:2522-2535`) |
| 10: a native compiler cannot validate WebAssembly — refusal landed (`32e04e6`), placement remains | `--output wasm` on a native compiler: a valid module is refused, or the fallback runs the blaze binary itself as if it were Node and reports its usage text as contract violations | *Landed:* `hostWasmFallback()` distinguishes "engine answered" from "no engine" at the platform boundary (false native, true Node), and `buildWasm` refuses where neither exists instead of spawning `process.execPath` as Node (`toolchain/wasm.ts:180-190`). *Remaining:* the refusal stands after `wat2wasm` has already been spawned (`:161`) and is an `AssemblyError` (`wasmError`, `:102-104`), not the `TargetError` at target resolution the audit asked for — move the check to resolution, before any child, so the refusal kind and timing are the three stages' common answer. A runtime validator is the longer fix; the refusal is the rung-4 fix |
| The fixed-point comparison is narrower than the bugs — records landed with a snapshot defect (`d37d1dd`) | Agreement on 4 functions' IR, fixtures and one refusal while build records, selected candidates and the findings above diverge unobserved — or appear to agree by construction | Slice 4's expected fix, remaining half: snapshot each stage's build record after its own build (today all three `inspect` calls read the last build's record), and add the per-finding fixtures named there |

Not blockers, and not to be worked ahead of the table: machine closures and
the bare-function-reference residual (slices 2 and 5 — the C backend carries
both, and the whole-program C fallback at `compiler.ts:2242-2258` is the
documented cost); the one-worker generation limit (a host-memory constraint —
two full compiler graphs in one host were killed by the kernel — already
expressed as `workerProcesses = 1` and `hostSpawnSupport() = false`, not a
correctness bug); and `verifyProgram`/`verifyCandidates` being off in the
self-build's project, which are masking switches to turn back on per fixture
now that the C sides of findings 12 and 14 have landed (their residuals —
the blocking stdin write, the Nim and wasm-host mirrors — are not exercised
by a C self-build), not bugs in themselves.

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
Since the audit was re-read at `bab26be`, findings 4, 5, 8, 9, 10, 11, 12, 13
and 14 have landed on the C and native-adapter path (`a3dfe72`, `d2758e7`,
`32e04e6`, with `64dffc9` for `parseArgs` and `fd6b188` refining findings 4
and 5); each carries a *Status at
`5bf2a48`* note below naming what its landing left behind — mostly the Nim
and wasm-host mirrors the C self-build does not exercise, and a few C
residuals worth a paired repro each. A status note is a source re-read plus
the unit tests named there, not a stage build.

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
   *Status at `5bf2a48`:* the second half of the expected fix landed
   (`a3dfe72`) and the first did not. `compilerSourceRoot` /
   `compilerDataRoot` look from the running program upward, then from the cwd
   upward, for their markers — `core/version.ts` for the source tree, `deps`
   for vendored data — and answer the empty text where neither is found
   (`core/platform-native.ts:372-416`); `PACKAGE_ROOT` is
   that answer (`core/version.ts:35`), so a missing tree reaches
   `fingerprintSources` as the empty root and fails closed through finding
   5's refusals. The source marker was strengthened after the first landing
   (`fd6b188`): a project directory holding a `blaze.toml` is no longer taken
   for the installed package. Still owed: stamping the roots into the binary,
   and the same strengthening for the data root, where any `deps` ancestor
   of the cwd still qualifies for a copied-away binary. The acceptance
   exercise (an unrelated cwd, an edited `runtime/abi.ts`) has no fixture yet.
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
   *Status at `5bf2a48`:* the 0/1 half landed (`a3dfe72`). Every answer the
   adapter used to drop is checked — `writeFileSync`, `appendFile`,
   `syncFile`, `mkdir` (now honouring `recursive`), `copyFile`, `rename`,
   `rm`, plus `stat` at kind 0 and `readdir`/`readdirEntries` at count −1 —
   and a directory read is refused before it is attempted
   (`core/platform-native.ts:178-299`); on a missing root the fingerprint
   walk now throws into its own `unreadable:` guard. Still owed, and the
   larger half: a read of a missing file still goes through
   `blaze_rt_file_read`, which raises and exits with status 2
   (`runtime/abi.ts:7877`), where Node rejects into a catch — add the
   status-returning read the expected fix describes, since `compileFingerprint`'s
   catch (`core/version.ts:201-207`) can never run against a raise. The
   refusal thrown today is a plain `Error(operation)` with the path only on
   stderr (`:178-181`), not the Node-shaped `code`; `open().sync()` still
   drops its answer (`:318-327`); and the Nim and wasm-host mirrors of the
   checked answers are unexamined. Two answers the checked regime initially
   got wrong were fixed after the landing (`fd6b188`): a forced `rm` of a
   missing path succeeds, as Node's does (`:300-304`), and an empty append
   answers through whether the file is there after, not through its zero
   byte count (`:200-205`).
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
   *Status at `5bf2a48`:* landed (`32e04e6`) except the differential half of
   the acceptance. Escapes are complete and refused with the offset
   (`core/toml.ts:195-230`), dotted keys build their tables in assignments
   and inline tables (`:45-60`, `:315-330`), radix integers and multiline
   strings are read (`:248-265`, `:176-184`), duplicate keys refuse by own
   property and redefined table headers by a defined-set (`:59`, `:96-100`),
   and a final `__proto__` component refuses (`:142-144`, in table headers
   every component, `:104`). `test/toml.test.ts` covers that corpus against
   hand-stated values and passes. Residuals, each verified against smol-toml
   itself: an intermediate dotted `__proto__` (`__proto__.x = 1` in an
   assignment or inline table) writes through `setFieldOn` and replaces the
   target's prototype — neither the own data key smol-toml answers nor the
   refusal the final component gets; `[a]` after `a.b = 1` is accepted where
   smol-toml refuses the redefinition, because only headers are recorded as
   defined; and number underscores are stripped anywhere (`1__2`, `0x_10`
   read as numbers smol-toml refuses). The differential test against the
   oracle is the fix that keeps this list from regrowing.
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
   *Status at `5bf2a48`:* landed (`32e04e6`; the `parseArgs` refusals in
   `64dffc9`). The bounded heap is Node's `/bin/sh` + `ulimit -d` wrapper,
   missing programs included (`core/platform-native.ts:653-673`, read back
   through the `missing` prefix at `core/process.ts:112-117`); the spawn cap
   is a runtime service answering `ENOBUFS` past it (`exec.maxOutput`,
   `:626`; `runtime/abi.ts` command append); signals and errnos map to
   names (`:541-577`); `hostAsk` is TTY-gated (`:706-709`); `mkdir` passes
   its flag as Node reads it — recursive only where the caller asked —
   (`:268-270`); and `cpus()` reads `/proc/cpuinfo` (`:424-438`). Residuals:
   `parseArgs` still throws on a short cluster (`-vo x`) and an attached
   short value (`-ox`) that `node:util` accepts, and takes a following
   option token as a string value where Node refuses it (verified against
   Node's parser); signals past `SIGTSTP` and errnos past the table answer
   `SIG<n>` / `E<n>`; the Nim runtime's cap entry is a stub that answers the
   handle (`runtime/nim.ts:2732-2735`), so the cap binds only on the C
   runtime. The acceptance probe does not exist yet — no compiled-program
   test exercises the bounded heap kill, the cap, a signalled child or
   `hostAsk` over a pipe.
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
    *Status at `5bf2a48`:* landed as a refusal (`32e04e6`), with two
    placement residuals. `hostWasmFallback()` answers the question at the
    boundary (false in the native adapter, true in Node's,
    `core/platform.ts` re-export), and `buildWasm` throws where no engine
    and no fallback child exists, before `inspectInChild` can spawn
    `process.execPath` (`toolchain/wasm.ts:180-190`); `boundaryProblems`
    still reads `globalThis.WebAssembly` and answers null without one
    (`:308-313`), which is what routes to the refusal. The premise of the
    expected fix has also moved: `hostExecPath()` now answers the running
    program's path (`core/platform-native.ts:736-738`, for finding 4), so
    on a native binary it names the blaze binary itself — the fallback
    boolean, not an empty exec path, is what keeps it from being spawned as
    Node. Residuals: the refusal is raised only after `wat2wasm` has run
    (`:161`) and is an `AssemblyError` from `wasmError` (`:102-104`), not a
    `TargetError` at target resolution; move it before the first child so
    the kind and timing match Node's refusal. A program reading
    `globalThis.WebAssembly` still receives null, and no fixed-point
    fixture carries the refusal yet.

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
    *Status at `5bf2a48`:* landed (`a3dfe72`). The suffix appends to the
    prefix itself, absolute or relative, with no `tmpdir()` join, and after
    256 attempts the refusal throws rather than answering an unmade path
    (`core/platform-native.ts:273-284`; the `return prefix` after the
    refusal is unreachable). A relative prefix is used as written, which
    the process's directory resolves — the outcome Node gives without
    routing through the adapter's `resolve`. No compiled-program probe
    covers it yet; the SQLite verification caller (`verify-program.ts:315`)
    is the exercise that would have caught the old nesting.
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
    *Status at `5bf2a48`:* the C runner landed (`d2758e7`) with two of the
    four expected-fix clauses still open. Stdin is a third poll fd written
    beside the reads, SIGPIPE is ignored for the run and restored after,
    and `POLLERR`/`POLLHUP` on stdin stops the write
    (`runtime/abi.ts:8429-8517`). Still owed in C: the fd is never made
    non-blocking and each turn writes the whole remainder in one `write`
    (`:8479`) — on a blocking fd that write waits for the child to drain,
    which is the original deadlock with the poll in front of it, for input
    larger than a pipe's capacity; and the deadline's start is taken after
    the blocking exec-pipe read (`:8440`, `:8451-8452`), so it still covers
    neither the fork nor the handshake. The input length is `strlen`
    (`:8432`), finding 14's residual on this path. The Nim mirror is
    untouched: it writes the whole input, closes stdin, then polls, with
    the deadline taken after the write and no SIGPIPE ignore
    (`runtime/nim.ts:2800-2814`). No runtime probe covers the three
    acceptance shapes yet; the verifier's stdin request
    (`toolchain/verifier.ts:642`) is the real exercise.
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
    *Status at `5bf2a48`:* landed in C by the in-place patch the expected
    fix argued against (`a3dfe72`): `blaze_rt_file_remove` asks `lstat`
    (`runtime/abi.ts:7980`), so a link — at the top or nested in the walk,
    where the recursion re-enters the same entry (`:7992`) — is removed as
    a file, and the adapter checks the answer (finding 5). The duplicate
    walk was kept rather than delegated to `blaze_remove_tree`, so the two
    remove services can drift again; delegating is still the tidy fix.
    The acceptance probe exists and passes on both backends ("a recursive
    remove unlinks a symbolic link and keeps its target",
    `test/language-features.test.ts`). The Nim mirror still follows the
    link: `dirExists` sends a linked directory to `removeDir`
    (`runtime/nim.ts:2526-2532`).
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
    *Status at `5bf2a48`:* landed in C (`d2758e7`). The write and append
    measure with `blaze_rt_text_length` (`runtime/abi.ts:7917`, `:10393`ff),
    the read boxes by the count it read through a registered string
    (`:7900-7903`), `blaze_rt_file_read_text` re-registers the counted bytes
    (`:10402`ff), a boxed text's length answers its box count
    (`blaze_rt_length`), and the read and write open binary. The probe
    exists and passes ("a file holding a zero byte is read and written
    whole", `test/language-features.test.ts`), and the fixed-point test's
    zero-byte fixture holds every stage to the same length. Still owed:
    the Nim runtime's file read and write cross `cstring` and stop at the
    same zero (`runtime/nim.ts:2303-2309`, `:2477`); the wasm host's read
    still decodes the file as UTF-8 text, lossy for a module's header
    (`toolchain/wasm-host-runtime.ts:2495`); and a command's stdin input is
    measured with `strlen` on the C path (`runtime/abi.ts:8432`). The
    wasm-module acceptance leg cannot run on the native compiler until
    finding 10's refusal is lifted by a runtime validator.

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
  values. That is the standard the mirrors are held to, not yet the fact for
  every entry: findings 9, 12, 13 and 14 name the services where a mirror
  still answers differently (the Nim output cap, command runner, remove and
  text services; the wasm host's file read).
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
- **A number has no absent value.** `number | undefined` is the number, and an
  optional number field an object did not write reads as its zero — the arm
  that writes nothing leaves the zero, where Node reads `undefined`. A text
  is otherwise: `text | undefined` is the dynamic value, because the empty
  text is a value and the null an absent text needs is no string at all.
  Making the number union dynamic was tried (`64dffc9`) and reverted
  (`1215189`): it turned a cached truth into a dynamic word and broke a
  whole-number `+=` in the compiler's own IR, and the equality guard that
  read a dynamic absence as unequal to zero then made a module's
  initialized flag look set (`4ff83e8`). Compiler sources therefore never
  read absence from a number's zero; the conditional-spread repro states
  the model instead of comparing against Node. If a stage-2 candidate ever
  needs a number's absence told from its zero, the fix is a representation
  for the fields that declare the absence — not a runtime-wide rule.
- **The roots belong to the running program.** `compilerSourceRoot` and
  `compilerDataRoot` are found from the executable's own path (any ancestor
  holding the marker), then from the cwd's, with `BLAZE_SOURCE_ROOT` /
  `BLAZE_DATA_ROOT` overriding; a directory without a marker is never taken
  for a root. Stamping the roots into the binary at build time remains the
  stronger form (finding 4).
- **An engineless host refuses wasm.** A host with no WebAssembly engine and
  no child with one answers `hostWasmFallback() = false`, and a wasm build
  is refused rather than spawning the compiler binary as its own Node
  (finding 10). A runtime validator replaces the refusal when one exists.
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
`expression`). A field read of an awaited record likewise asks for no handle
(`250a016`). One host fix named above has landed since: a command is no
longer asked to `chdir` to an empty directory
(`core/platform-native.ts:621-623`).

The typed `setFieldOn(record, field, list)` slice named above has landed in
the form the crossing allows (`a795ec5`). The helper the optimizer rewrites
through is still the plain dynamic write (`semantics/optimize-ir.ts:65`), so
no typed helper was added; instead the declared element type decides the box
where a typed list crosses into the dynamic value — a named reference or a
block boxes as handles, an unshaped reference as the word it already is, a
number, text or truth as itself (`toolchain/ir-c.ts:2321-2338`,
`runtime/abi.ts:7649-7657`) — and the field write lays a dynamic list back
down as the block of pointers its declared `slice<ref<Named>>` names
(`runtime/abi.ts:5927-5936`), while an `any[]` field keeps the dynamic list.
The paired repro ("a typed list written through a dynamic field is the block
its declaration names") passes against Node. Two more sites of the same
class landed with it in spirit (`780c618`): a record the runtime allocated
for a literal registers as a handle when a dynamic value first names it, a
`ref<any>` field is read as the dynamic word it holds rather than followed
as a pointer, and an array argument's length is bound in the call that
carries it, so an untaken conditional arm binds nothing.

One crossing shape was tried at the type level and reverted, and the record
of it matters because the next candidate will tempt it again (`64dffc9`,
reverted in part by `1215189` and `4ff83e8`). Making `number | undefined`
and every optional number field the dynamic value — so absence and zero are
different words, as they are for a text — broke the compiler's own IR: a
cached truth became a dynamic word and a whole-number offset could not be
written with `+=`. The parts of that commit that were not the type rule
remain: a record's number and truth fields cross to a dynamic reader as the
boxed handles they are (`runtime/abi.ts`, `blaze_rt_object_get_from_handle`),
the program driver's text builtins (`JSON.parse`, `JSON.stringify`,
`Number`, the HTTP host name) read the raw text a parameter of no type would
otherwise box (`toolchain/driver.ts`), and `parseArgs` throws where Node
throws. The decision it settled is recorded under **A number has no absent
value** above. A later call-shape fix in the same class: a member read
through a cast naming a rest signature is now called at the arity the
source wrote, keeping every argument, where it dropped all but the stated
ones (`5bf2a48`, `semantics/typescript.ts`).

The audit findings were re-read against the sources at `bab26be`, and again
at `5bf2a48` for this revision, line references updated, and each finding
given the expected fix and then its landing status recorded under it. The
standing is: findings 1, 2, 3, 6 and 7 fixed (the duplicate `const timedOut`
is gone — the one `timedOut` declaration in the spawn path is at
`core/platform-native.ts:632` — the random source is seeded from
`/dev/urandom` in `blaze_rt_initialize`, `runtime/abi.ts:4664-4674`, and a
double accumulator is no longer marked a reduction at
`semantics/parallel.ts:318-328`); findings 4, 5, 8, 9, 10, 11, 12, 13 and 14
landed on the C and native-adapter path in `a3dfe72`, `d2758e7` and
`32e04e6`, each with the residuals its status note names — a missing-file
read that still exits by raising, roots found by marker rather than stamped,
a blocking stdin write and a deadline taken late, a `strlen` command input,
an intermediate dotted `__proto__`, short clusters `parseArgs` refuses, a
wasm refusal raised late and as the wrong kind, and the Nim and wasm-host
mirrors throughout. Work them in the critical-bugs table's order. The
fixed-point test gained the build-record comparison and a zero-byte fixture
(`d37d1dd`); its record comparison snapshots nothing yet (slice 4). No stage
build was run for this revision: the evidence is a source re-read at
`5bf2a48` and the unit tests named under each landing (`test/toml.test.ts`,
`test/semantic-dynamic.test.ts`, and the `language-features` repros for the
typed list, the symlink remove, the zero byte and the conditional spread —
all passing). The first stage-2 build after this revision either confirms
the order candidate by candidate or adds the next crossing site to it.

## Status at `7dd47d2`

The full suite is green at 2528 passing tests. Three native-only findings
landed on the way to the stage-2 attempt:

- The inliner wrote a pure callee's body in front of its call, even when the
  call sat in the right arm of `&&`, a select arm or a while condition. The
  body ran on the turn the source skipped, and the compiler's own
  `unknownReference(type)` read a field of the null the guard had already
  refused (`4d260ad`). Such a call is left where the source wrote it, and the
  regression is the guarded field read.
- A native build asks for a runtime cache entry before making it. The native
  `stat` raised on the missing path, and the compiler's own `try/catch` does
  not catch a host raise, so the first cache miss ended the build. The
  boundary now carries `statOrNull` (`a46510c`), and the platform test holds
  the absence answer.
- A module value read after its cell was initialized was boxed and unboxed
  through the dictionary reader. A table of rows answered the handles the
  box held rather than the row pointers, so the second read of the
  compiler's own `BINARY_LEVELS` indexed an empty row (`73011da`, `f07d19c`).
  The cell keeps the block's handle, the read asks for the pointer behind
  it, and a wide value stays boxed exactly once. The regression reads a
  module table of rows twice on the C backend.

The native stage 1 builds from this tree (`96a0fee8…`) and prints a text
literal (`console.log("a")`) with the project's own name; `console.log("")`
prints the empty line. It still faults on a program body that declares a local
text (`const s = "a"`), a template literal, or a boolean. A debug link of the
stage's own objects puts the fault in `ProgramResolver_declaration`'s text
branch: the text `parts` are read through the dynamic list reader, but the
program parser lays them down as a compiled block of part records. The reader
takes the first record's `k` text for a pointer to the record and the join
reads `0x18a0` as the part's value. The same shape is reached for a local
text, a template and a boolean because each declaration carries a text part.

The next fix is to keep the parts as a dynamic array of boxed parts (so the
reader answers pointers), or to read the compiled block at its record stride.
The first is the smaller change to the parser's layout; either needs a
native repro before the next stage build. The native `ir` command's no-flag
path also still prints the raw `${...}` refusal text instead of the values,
which is a separate presentation bug on the same declaration path. The fixed
point has not reached stage 2.

## Status at `2a2a70e`

The text-part layout landed as a typed push of the named part record, so a
slice of parts is a block of pointers rather than a dynamic list of handles.
A text list written through a dynamic field is laid down as the block of its
text pointers, and a union arm written inside another object is built at the
union's layout, where its reader looks. A throw reads the expression it raises
and reports the message its constructor wrote: the built-in errors name it
first, and a class of one names it by the constructor parameter `message`. An
optional parameter declares the shorter arity, its default is read at the
parameter's type, and a private wrapper called from a throw is reached by the
call and qualified with its base symbol.

The self-host IR check is green: every compiler contract resolves into IR and
validates (73 s). The next attempt is stage 2. The build's storage is the
fixed-point hazard: one compiler build left a 29 GB work tree and 7 GB
aggregate records, and the 2 GiB JSON reader cannot read the aggregates back.
The work tree and the aggregates are regenerable and are removed between
stages, so the three builds fit the disk.

## Status at `850fa8a`

The native frontend now resolves a program body. A debug link of the stage-1
objects with the current runtime and validator builds `console.log("a")` and
`console.log(true)`, and the truth program prints `true`; the text program
reached the HTTP needs scan, whose part read is fixed here. The fixes that got
there:

- `blaze_rt_clone` answers a boxed text, and every non-record handle, as the
  value itself; asking every handle for a record refused a text a part held.
- The validator says the entry by block id rather than by pointer: the native
  tree holds a copy of the entry block.
- The HTTP needs scan reads a text part through its dynamic word, which is the
  boxed text the native part holds.
- An empty `--function` value is the absence the `ir` command reads, so `ir`
  with no flags prints the program body.
- The fixed-point test removes the work tree and the aggregate records between
  stages, which is what makes three builds fit the disk.

The next stage-1 build tests the five smoke programs end to end.

## Status at `81bf47f`

The compiler's own runtime source was the next native-only text fault: the
generated `blaze_rt.c` was spliced at a quote, so `blaze_rt_field_lays_texts`
ended inside a C string and the runtime did not build. A semantic text part's
literal was a dynamic word in the one field the value arm also used; a native
reader took the boxed text for the pointer it is not. The literal now has its
own `text` field and the interpolated value its own `value` field, and every
backend, the printer and the parser read the arm they name. The IR text form is
unchanged. 398 focused tests across the C, machine and wasm backends, the
optimizer, repair, liveness and the program driver pass.

At `f1d8e4e` the value arm's field is `of` rather than `value`. The value
field shared the `{ k, value }` shape with the Python frontend's text part, and
the layout pass merged them: a Python text value was typed as a semantic value
and the host C compiler refused the Python closure. The frontend text parts
keep `value`; the semantic IR states `text` and `of`. 398 focused tests pass.

At `eaef233` the object layout fallback is type-aware. A literal the object
pass did not register was matched by field names alone, so a Python text part
`{ k, value }` took a semantic part layout whose value is `ref<SemanticValue>`;
the host C compiler refused the Python closure with an incompatible pointer.
The fallback now requires the layout's fields to hold the literal at their
types, a started object to contain the fields rather than start with them, and
a `ref<any>` element to hold any list element. Self-host IR resolves every
compiler contract (83 s); 109 semantic IR and C backend tests pass.

The next stage-1 build tests the five smoke programs end to end; the stage-2
attempt follows a green set.

The stage-1 build from `eaef233` still stops in the Python frontend. The
compiler's own `__closure_python_23` writes a `{ k, value }` object whose
layout is a semantic part shape with `value: ref<SemanticValue>` while the
literal holds a bool, and gcc refuses the field. The IR resolves and the
self-host check is green; the collision is in the C layout. The object pass
merges `{ k, value }` shapes by field names across the PyValue, the draft text
part and the semantic value. The next fix is to keep those shapes apart — a
distinct field name per frontend type, as the semantic part already uses `text`
and `of` — and then rerun the smoke set.


## Status at the slice-4 fixtures

The fixed-point harness now carries the remaining audit-residual fixtures on
top of the zero-byte and refusal fixtures: a project whose `blaze.toml` spells
its source file, output and backend with escapes; a program whose child fills
both output pipes before reading stdin while the compiler feeds it more than a
pipe holds; and a wasm target on an engineless native host, where stages 1, 2
and 3 must answer the same `TargetError` refusal. The build-record snapshot was
already taken from each stage when that stage finished (`9052d41`).

The both-pipes fixture exposed the same finding 12 shape on the program
`runCommand` path (`runtime/abi.ts:blaze_rt_process_run`), which the earlier
audit had only fixed in the command services. It now takes the text's length
rather than `strlen`, makes stdin non-blocking, writes bounded chunks beside the
output reads, starts the deadline before the fork, ignores SIGPIPE only for the
parent run and restores the child's default disposition. The paired C-program
regression is in `test/language-features.test.ts` ("a command whose child fills
both pipes completes on the program path"), and `runtime.test.ts`,
`wasm-program.test.ts`, `tsc --noEmit` and the focused language-feature cases
pass.

The wasm host's file services now carry dynamic text as raw bytes and return
file bytes without a UTF-8 round trip, so a file holding bytes that are not
UTF-8 is read, measured and written back byte for byte; the paired regression is
in `test/wasm-program.test.ts` ("a file holding bytes that are not UTF-8 is read
and written whole"). The Nim adapter's template carried a duplicated host
service block that would have defined half its exported procs twice; the stale
copy is removed and `runtime.test.ts` now asserts each exported Nim proc is
defined once.

Still open: the Nim command runner's bounded-input/deadline/cap mirror,
stamping the host roots into a delivered binary, and the next stage-1
build/fixed-point run. The Python `{k,value}` layout blocker recorded at
`4dbf1fc` was answered by the named-reference layout fold (`42878eb`) and its
boolean/named-reference regression (`5addbf7`); no stage-1 build has been run
since that change and the subsequent critical-bug fixes, so the next stage-1
failure is still unnamed.

## Status at the `7de9781` stage-1 binary

The Node compiler built stage 1 from `7de9781` (`sha256
502c7f0893eaba89ce2e0fe88a0f03375ec603b7c444beb814b8f972dd97be74`). The
Python-layout blocker and the `Walk_statement` record-list cast are gone: a
`fieldOf` list cast now keeps the element layout that wrote the list. The
paired repro reads a dynamic `type` field through the declared record layout
and prints `11` on both backends.

The stage-1 binary still does not build the smallest projects end to end. The
repros and the new stopping points are:

- `t1` (`const values: number[] = []; values.push(x);`) and `t2` (several
  local numbers) still fault, now in `semantics_ir_resolve_ts__readValue` from
  `walkReadStatements`: the `value` it is handed is null where a declaration
  should carry one.
- `const x = 1; console.log(x);` and `console.log(1);` reach "Program IR: the
  program is resolved and validated", then stop with "a dictionary handle that
  the runtime did not create" while writing the build record.
- `const a: number[] = []; console.log(a.length);` stops with "a typed array
  cannot be used as f64" before the program IR.
- `function f(): number { return 1; } console.log(f());` stops with `"f" reads
  a name the scope around it does not hold`.

These are the next four compiler bugs for the stage-1 loop. The `ir` command
with no `--function` also still reads an empty path on this binary.
