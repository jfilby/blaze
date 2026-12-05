# Self-build audit: critical findings

A read-only audit of the native path, run beside the existing self-build work.
The frontend and IR diagnostics are green (`test/self-host.test.ts` reads
109/109 sources, `test/self-host-ir.test.ts` resolves and validates every
contract), so the findings here are what those diagnostics cannot see: code
generation, the C runtime and the native host adapter.

Each finding says how it was confirmed. "Verified" means a real build was run:
the compiler's own program verifier compared the source's output against the
compiled program's, or the generated C was read.

## 1. A counted loop's bound and step are hoisted out of the loop [verified]

`toolchain/ir-c.ts:1352-1357` lifts every bound and step that is not a name or a
literal into a local above the `for`, and tests the loop against that local
(`:1375`). The source language re-evaluates the bound and step on every turn, so
a body that changes anything the bound reads changes the trip count.

```ts
// source prints 5
let total = 0;
for (let i = 0; i < 10 - total; i += 1) total += 1;
console.log(total);
```

The compiled C tests the hoisted `blaze_to_1 = 10 - total` once and prints 10.
`toolchain/ir-machine.ts:7258` already answers this case correctly: it re-reads
a bound the body writes (`reread`), and the C backend should do the same. The
same hoist also lifts a *call* in a bound out of the loop, so a bound with
effects would run once instead of every turn.

Impact: accepted source with silently different meaning. With `verifyProgram =
false` (the self-build's project) nothing catches it; a compiler function whose
loop bound reads a name the body writes would be miscompiled and the fixed point
would diverge. Fix: hoist only when the body writes none of the names the bound
or step reads and neither contains an effectful call; otherwise keep them in the
loop test.

## 2. A for-of length is read once [verified]

`toolchain/ir-c.ts:1387` hoists the length whenever it is not a name or a
literal, and `toolchain/ir-machine.ts:7654` holds it unconditionally. A `for
(const x of list)` in the source re-reads `list.length` every turn, so elements
appended by the body are visited; the compiled loop stops at the first length.

```ts
// source prints 4, the compiled program prints 3
const items: number[] = [1, 2, 3];
const seen: number[] = [];
for (const item of items) {
  seen.push(item);
  if (item === 1) items.push(4);
}
console.log(seen.length);
```

`push` on a list is already inside the subset, so this is accepted source. Fix:
re-read the length for a buffer the body can grow or shrink, or refuse a walk
that mutates the buffer it walks.

## 3. A reduction over a double is marked exact and lowered to OpenMP [verified]

`semantics/parallel.ts:265-321` decides a reduction from the values combined
(`valueIsWhole`) and never from the accumulator's type. `SemanticReduction.exact`
is set to `true` everywhere (`parallel.ts:318`, `ir-text.ts:626`) and nothing
reads it; the IR comment in `core/semantic-ir.ts` says a reduction over doubles
"carries that condition", but the condition is not carried.

So `let sum = 0; for (...) sum += i + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1;` is marked
and the C backend writes `#pragma omp parallel for reduction(+:sum)` on a
`double`. Grouping the additions by thread is not the same number as adding
them in source order once the total passes 2^53:

```
source:  20000001467108864
program: 20000001500000000
```

The result also depends on the number of threads OpenMP chooses, so it is not
stable across hosts. Fix: refuse a reduction whose accumulator is `f32`/`f64`
unless the bound proves the total stays within 2^53, or make `exact` the proof
and check it before the pragma is written.

## 4. The native host roots default to the process's current directory

`core/platform-native.ts:352-366` answers `compilerSourceRoot`,
`compilerDataRoot` and `configuredRoot` from `BLAZE_SOURCE_ROOT` /
`BLAZE_DATA_ROOT`, then `process.cwd()`. The Node adapter computes both from the
package location (`core/platform-node.ts:221-236`), independent of cwd, and
nothing in the tree sets the two variables.

- `PACKAGE_ROOT` (`core/version.ts:35`) is `compilerSourceRoot()`. The engine
  stamp and the object-cache compile fingerprint are hashes of that tree. Run
  the native compiler from a project directory and the "engine" becomes the
  user's project: editing a program reports "Engine changed" and discards the
  stored candidates. Run it from the repository root and `compileFingerprint`
  (`core/version.ts:196-211`) reads `<cwd>/runtime/abi.ts`,
  `<cwd>/core/toolchain.ts` and the rest — files that are under
  `src/compiler/`. Native `readFile` answers `""` for a missing file (finding 5),
  so every one of them hashes as empty and the fingerprint never changes.
  `objectCache = true` in the self-build project then reuses objects built
  before a runtime, assembler or toolchain edit, and links them into the new
  compiler.
- `compilerDataRoot()` is the directory the vendored `deps/facil.io` and
  `deps/sqlite3` are read from (`runtime/facil.ts:103`,
  `runtime/sqlite-build.ts:35`). From a project directory those do not exist, so
  a native compiler cannot build an HTTP or SQLite program in the repository
  layout, and there is no single cwd that satisfies both roots here.

Fix: locate the installed source and data roots from the binary's own path (or
carry them into the binary at build time), keep the environment override, and
document it. The fixed-point test only agrees today because it runs every stage
with cwd `src/compiler`, which happens to equal the Node package root.

## 5. A filesystem failure is indistinguishable from success

`core/platform-native.ts` maps the runtime's answers to the Node shapes without
looking at them:

- `readFile`/`readFileSync` (`:178`, `:198`) call `readTextFile`, and the runtime
  returns the empty text when the read fails (`runtime/abi.ts:10047-10053`).
  Node rejects or throws. A missing project, source or replay file therefore
  becomes an empty string, and the diagnostic says "must define language" /
  "not valid JSON" instead of naming the file.
- `writeFile`, `appendFile`, `mkdir`, `copyFile`, `rename`, `rm` and `syncFile`
  (`:183-285`) drop the runtime's 0/1 answer, which is the failure bit
  (`runtime/abi.ts:7617`, `:7639`, `:7656`). Node rejects. `storeWrite` can
  report a record written when the rename failed, and `copyDelivered` can record
  an artifact that is not there; the next build then reads stale state.
- `stat` (`:247`) answers `{size: -1, isFile: false, isDirectory: false}` for a
  missing path where Node rejects, and `readdir` (`:213`) answers `[]` for an
  unreadable directory.

This also turns the fingerprint's own guard into dead code: `fingerprintSources`
(`core/version.ts:148-155`) catches a walk that throws, but a native walk of a
missing or unreadable directory succeeds with no entries.

Fix: reject or throw on 0/failure, and let `stat`/`readdir` report a missing path
the way the Node adapter does.

## 6. `randomUUID()` is deterministic in the native runtime

`core/platform-native.ts:416` calls `crypto.randomUUID()`, lowered to
`blaze_rt_random_uuid` (`toolchain/ir-c.ts:305`), which fills its bytes from
`rand()` (`runtime/abi.ts:7836-7851`). No `srand` exists anywhere, so glibc
seeds with 1 and every process gets the same UUID sequence.

`toolchain/verifier.ts:109-119` derives the random-vector seed from that UUID, so
every native run verifies candidates against the same vectors while the Node
compiler draws fresh ones. A candidate that passes the fixed vectors is always
accepted, and one that fails them is always refused. A compiled program that
calls `crypto.randomUUID()` also repeats across runs.

Fix: seed from the host's random source (`getrandom`, `/dev/urandom`) in the
runtime.

## 7. A duplicate declaration in a function body is accepted, and the native adapter relies on it

The program-body parser refuses `const x` twice in the same block, but the
function-body parser does not; the IR keeps both declarations and the last one
wins. JavaScript and TypeScript refuse the program (`SyntaxError: Identifier 'x'
has already been declared`, TS2451).

`core/platform-native.ts:530-531` declares `const timedOut` twice. The file is
excluded from `tsconfig.json`, so `tsc --noEmit` never sees it, and Node never
loads it. The self-build compiles it only because of this hole. The two
expressions are currently identical, so the accident has no effect today, but
any edit that makes them differ silently changes what the native compiler does,
and no test would notice.

Fix: refuse a declaration whose name is already declared in the same block, in
the function-body parser as the program parser already does; delete the
duplicate line.

## 8. The native TOML parser silently changes strings

`core/toml.ts:155-163` understands `\n`, `\t`, `\r`, `\"` and `\\`, and for every
other escape it drops the backslash and keeps the letter:

```toml
source = "console.log(\"caf\u00e9\")"
```

is `cafu00e9` to the native parser and `café` to smol-toml. A project that writes
its source inline therefore compiles a different program under the native
compiler, with no error. `\b` and `\f` are mangled the same way.

The same parser rejects TOML that smol-toml accepts (multiline strings,
hex/octal/binary integers, dotted keys) and accepts TOML it refuses (duplicate
keys, redefined tables). Table and key lookup uses plain property access
(`:93`, `:105`), so a `[__proto__]` table mutates a prototype instead of making
an entry.

Fix: implement the escapes TOML defines and reject the rest, and use
`Object.hasOwn` for lookups.

## 9. The native child and command-line services differ from Node's

- `hostBoundHeap` (`core/platform-native.ts:545-550`, `:624-627`) ignores the
  byte count. Node wraps the program in `ulimit -d` (`core/platform-node.ts:365-
  382`); native runs it bare, so `GENERATED_HEAP_BYTES = 2 GiB`
  (`core/process.ts:77`) is not enforced and a runaway candidate can exhaust the
  machine.
- `spawnSync` ignores `_maxBufferBytes` (`:517`). The runtime's output buffer
  grows without a limit (`runtime/abi.ts:9904-9917`), so a child that prints
  without bound OOMs the compiler where Node stops it at `maxBuffer`.
- `spawnSync` answers a signal as its number (`"4"`, `:534`) where Node answers
  `"SIGILL"`; `toolchain/verifier.ts:666` special-cases the name to explain a
  target mismatch, and the native compiler never takes that branch. Every start
  failure is reported as `ENOENT` (`:539`), so `EACCES` is reported as a missing
  program.
- `hostAsk` (`:582-587`) writes the question and reads stdin unconditionally.
  Node answers `""` without reading when stdin is not a TTY
  (`core/platform-node.ts:313-327`). With stdin redirected, the native engine-
  changed prompt consumes the next line and a scripted rebuild is silently
  cancelled; with an empty pipe it blocks.
- `parseArgs` (`:652-707`) silently drops an unknown option, silently ignores a
  missing value, accepts a following option as a value, ignores a value on a
  boolean and does not expand short clusters. `-undefined` matches the first
  option that has no short name, because a missing `short` stringifies to
  `"undefined"`. Node's `parseArgs` is strict and refuses all of these.
- `mkdir` always passes the recursive flag (`:258`); `cpus()` reports the
  architecture as the CPU model (`:379-382`), which is part of the runtime object
  cache key.

Fix: answer the Node values, not just the Node names: enforce the heap and
buffer bounds, report signal and errno names, check the TTY, and reject what
Node rejects.

## 10. A native compiler cannot validate WebAssembly output

`webAssemblyEngine()` answers null (`core/platform-native.ts:420-428`), which is
the interface's "no engine" answer. But the fallback spells "no engine" as
`undefined` (`toolchain/wasm.ts:299-305`), and an undefined literal lowers to the
null handle, so the check is true and the child path is taken. That path runs
`process.execPath` with Node-only flags (`toolchain/wasm.ts:200-207`,
`toolchain/ir-wasm.ts:5305`). In a self-built binary `process.execPath` is the
blaze binary, which answers "unknown command" and prints its usage; that stderr
is then reported as the module's contract violations. `--output wasm` therefore
refuses valid modules with a bogus diagnostic, and a program that reads
`globalThis.WebAssembly` receives null.

Fix: carry an engine check in the runtime, or refuse a wasm target with a clear
message instead of spawning the compiler itself.

## What the audit confirmed is sound

- Number-to-text formatting matches V8 on `0.1 + 0.2`, `1e21`, `1e-7`, `1e20`,
  `5e-324`, `1.7976931348623157e308`, `1/3`, `-0`, `9007199254740993`,
  `2 ** 53`, and decimal exponents either side of the full-form range.
- Module-level state survives calls: a module `Map`, a module `let` counter and
  an array's length all keep their identity and values across function calls in
  a compiled C program.
- The whole-number, `u256`/`i256`, structural-hash and format-number unit tests
  pass (50 tests).
