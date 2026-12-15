/**
 * What the C the compiler lowers a function's IR into computes.
 *
 * A build that asks for `c`, `asm` or `machine` is this file and nothing else:
 * the model wrote the IR, and the C below is what the target compiler reads.
 * These lower hand-written IR, build it against a driver and a callee that
 * counts how many times it was called, and run it, so a lowering that does not
 * compile, that runs a value twice, or that answers something other than what
 * the IR states fails here rather than in a candidate's verification.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { semanticFunctionProblems } from "../semantics/ir-validate.ts";
import { contractText } from "../semantics/contract.ts";
import { validateCSource } from "../toolchain/csource.ts";
import { generateFunctionC } from "../toolchain/ir-c.ts";
import { buildStandaloneRuntime } from "../runtime/standalone.ts";
import { cLiteral, cSymbolName } from "../toolchain/c-names.ts";
import { PROMISE_REJECT, PROMISE_RESOLVE } from "../semantics/builtins.ts";
import { run } from "../core/process.ts";
import type { FunctionContract, FunctionSignature, ObjectLayout } from "../core/types.ts";
import type { SemanticBlock, SemanticCall, SemanticFunction, SemanticSlot, SemanticType, SemanticValue } from "../core/semantic-ir.ts";
import { scratch } from "./scratch.ts";

const F64: SemanticType = { kind: "primitive", name: "f64" };
const USIZE: SemanticType = { kind: "primitive", name: "usize" };
const BOOL: SemanticType = { kind: "primitive", name: "bool" };
const TEXT: SemanticType = { kind: "text" };
const PTR: SemanticType = { kind: "ptr", of: F64 };
const VOID: SemanticType = { kind: "void" };
const POINT: SemanticType = { kind: "ref", of: null, name: "Point" };

function subject(returns: SemanticType, entry: SemanticBlock, params: SemanticSlot[] = [], objects: Record<string, ObjectLayout> = {}): SemanticFunction {
  return {
    name: "subject",
    symbol: "subject",
    params,
    returns,
    requires: [],
    ensures: [],
    effects: [],
    allocates: false,
    prints: false,
    readsArgv: false,
    objects,
    calls: [],
    entry,
  };
}

/** A body that hands one value back. */
function handsBack(value: SemanticValue): SemanticBlock {
  return { id: "entry", statements: [], releases: [], terminator: { k: "return", value } };
}

/** A body that runs statements and hands back nothing. */
function runs(statements: SemanticBlock["statements"]): SemanticBlock {
  return { id: "entry", statements, releases: [], terminator: { k: "next" } };
}

const local = (name: string, type: SemanticType = F64): SemanticValue => ({ k: "local", type, name });

test("the C code makes a directory and moves a file", async () => {
  const directory = await scratch("blaze-c-make-");
  const nested = join(directory, "a/b/c");
  const make = subject(
    F64,
    handsBack({
      k: "call",
      type: F64,
      call: {
        callee: "makeDir",
        builtin: true,
        signature: { name: "makeDir", symbol: "makeDir", params: [{ name: "path", type: "ptr<u8>" }], returns: "f64" },
        args: [literal(nested)],
        argTypes: [TEXT],
        returns: F64,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  assert.equal(await lowered(make, (name) => `printf("%.17g", ${name}());`), "1");
  assert.ok(await stat(nested).then((info) => info.isDirectory()).catch(() => false), "the nested directory exists");

  const from = join(directory, "from.txt");
  const to = join(directory, "to.txt");
  await writeFile(from, "x");
  const move = subject(
    F64,
    handsBack({
      k: "call",
      type: F64,
      call: {
        callee: "renamePath",
        builtin: true,
        signature: {
          name: "renamePath",
          symbol: "renamePath",
          params: [{ name: "from", type: "ptr<u8>" }, { name: "to", type: "ptr<u8>" }],
          returns: "f64",
        },
        args: [literal(from), literal(to)],
        argTypes: [TEXT, TEXT],
        returns: F64,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  assert.equal(await lowered(move, (name) => `printf("%.17g", ${name}());`), "1");
  assert.equal(await readFile(to, "utf8"), "x");
});

test("the C code reads a file as a text and flushes it", async () => {
  const directory = await scratch("blaze-c-read-");
  const path = join(directory, "data.txt");
  await writeFile(path, "hello");
  const read = subject(
    TEXT,
    handsBack({
      k: "call",
      type: TEXT,
      call: {
        callee: "readTextFile",
        builtin: true,
        signature: {
          name: "readTextFile",
          symbol: "readTextFile",
          params: [{ name: "path", type: "ptr<u8>" }, { name: "mode", type: "ptr<u8>" }],
          returns: "ptr<u8>",
        },
        args: [literal(path), literal("utf8")],
        argTypes: [TEXT, TEXT],
        returns: TEXT,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  assert.equal(await lowered(read, (name) => `printf("%s", ${name}());`), "hello");

  const sync = subject(
    F64,
    handsBack({
      k: "call",
      type: F64,
      call: {
        callee: "syncFile",
        builtin: true,
        signature: { name: "syncFile", symbol: "syncFile", params: [{ name: "path", type: "ptr<u8>" }], returns: "f64" },
        args: [literal(path)],
        argTypes: [TEXT],
        returns: F64,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  assert.equal(await lowered(sync, (name) => `printf("%.17g", ${name}());`), "1");
});

test("the C code names the platform it runs on", async () => {
  const name = (callee: string): SemanticFunction =>
    subject(
      TEXT,
      handsBack({
        k: "call",
        type: TEXT,
        call: {
          callee,
          builtin: true,
          signature: { name: callee, symbol: callee, params: [], returns: "ptr<u8>" },
          args: [],
          argTypes: [],
          returns: TEXT,
          effects: [],
          ownership: "none",
          retain: false,
        },
      }),
    );
  assert.equal(await lowered(name("hostPlatformName"), (called) => `printf("%s", ${called}());`), process.platform);
  assert.equal(await lowered(name("hostArchName"), (called) => `printf("%s", ${called}());`), process.arch);
});

test("the C code reads an environment variable", async () => {
  const fn = subject(
    TEXT,
    handsBack({
      k: "call",
      type: TEXT,
      call: {
        callee: "envGet",
        builtin: true,
        signature: { name: "envGet", symbol: "envGet", params: [{ name: "name", type: "ptr<u8>" }], returns: "ptr<u8>" },
        args: [literal("PATH")],
        argTypes: [TEXT],
        returns: TEXT,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  const printed = await lowered(fn, (name) => `printf("%s", ${name}());`);
  assert.equal(printed, process.env.PATH ?? "");
});

test("the C code runs a command and reads its streams", async () => {
  const invoked = (command: string, input: string, timeout: number, cwd: string): SemanticFunction =>
    subject(
      TEXT,
      handsBack({
        k: "call",
        type: TEXT,
        call: {
          callee: "runCommand",
          builtin: true,
          signature: {
            name: "runCommand",
            symbol: "runCommand",
            params: [
              { name: "command", type: "ptr<u8>" },
              { name: "input", type: "ptr<u8>" },
              { name: "timeout", type: "f64" },
              { name: "cwd", type: "ptr<u8>" },
            ],
            returns: "ptr<u8>",
          },
          args: [literal(command), literal(input), { k: "const", type: F64, text: String(timeout) }, literal(cwd)],
          argTypes: [TEXT, TEXT, F64, TEXT],
          returns: TEXT,
          effects: [],
          ownership: "none",
          retain: false,
        },
      }),
    );
  const echo = await lowered(invoked("printf hello", "", 0, ""), (name) => `printf("%s", ${name}());`);
  assert.match(echo, /"code":0/);
  assert.match(echo, /"stdout":"hello"/);

  const failed = await lowered(invoked("echo bad >&2; exit 3", "", 0, ""), (name) => `printf("%s", ${name}());`);
  assert.match(failed, /"code":3/);
  assert.match(failed, /"stderr":"bad\\u000a"/);

  const stopped = await lowered(invoked("sleep 5", "", 100, ""), (name) => `printf("%s", ${name}());`);
  assert.match(stopped, /"timedOut":1/);

  const lines = await lowered(invoked("cat", "hi", 0, ""), (name) => `printf("%s", ${name}());`);
  assert.match(lines, /"stdout":"hi"/);

  const elsewhere = await lowered(invoked("pwd", "", 0, "/tmp"), (name) => `printf("%s", ${name}());`);
  assert.match(elsewhere, /"stdout":"\/tmp\\u000a"/);
});

test("the C code sets the status the process leaves with and reads its input", async () => {
  const call = (callee: string, args: SemanticValue[], returns: SemanticType): SemanticCall => ({
      callee,
      builtin: true,
      signature: {
        name: callee,
        symbol: callee,
        params: args.map((argument, at) => ({ name: `argument${at}`, type: argument.type.kind === "text" ? "ptr<u8>" : "f64" })),
        returns: returns.kind === "text" ? "ptr<u8>" : "f64",
      },
      args,
      argTypes: args.map((argument) => argument.type),
      returns,
      effects: [],
      ownership: "none",
      retain: false,
  });
  const set = call("setExitCode", [{ k: "const", type: F64, text: "3" }], F64);
  const get = call("exitCode", [], F64);
  const fn = subject(F64, {
    id: "entry",
    statements: [{ k: "call", call: set, line: 1 }],
    releases: [],
    terminator: { k: "return", value: { k: "call", type: F64, call: get } },
  });
  const printed = await lowered(
    fn,
    (name) => `extern double blaze_rt_exit_code(void); double result = ${name}(); printf("%.17g %.17g", result, blaze_rt_exit_code());`,
  );
  assert.equal(printed, "3 3", "the builtin returns the status it set and the process records it");

  const tty = await lowered(
    subject(F64, handsBack({ k: "call", type: F64, call: call("streamIsTTY", [{ k: "const", type: F64, text: "1" }], F64) })),
    (name) => `printf("%.17g", ${name}());`,
  );
  assert.equal(tty, "0", "the test's output is a pipe, not a terminal");

  const line = await lowered(
    subject(TEXT, handsBack({ k: "call", type: TEXT, call: call("readLine", [], TEXT) })),
    (name) => `printf("[%s]", ${name}());`,
    "",
    "hello\n",
  );
  assert.equal(line, "[hello]", "the line the process was given is what readLine answers");
});

test("the C code asks the host where it runs and who it is", async () => {
  const named = (callee: string, returns: SemanticType): SemanticFunction =>
    subject(
      returns,
      handsBack({
        k: "call",
        type: returns,
        call: {
          callee,
          builtin: true,
          signature: { name: callee, symbol: callee, params: [], returns: returns.kind === "text" ? "ptr<u8>" : "f64" },
          args: [],
          argTypes: [],
          returns,
          effects: [],
          ownership: "none",
          retain: false,
        },
      }),
    );
  const cwd = await lowered(named("cwdPath", TEXT), (name) => `printf("%s", ${name}());`);
  assert.equal(cwd, process.cwd());
  const pid = await lowered(named("processId", F64), (name) => `printf("%.17g", ${name}());`);
  assert.ok(Number(pid) > 0, `the process has an id: ${pid}`);
  const cpus = await lowered(named("cpuCount", F64), (name) => `printf("%.17g", ${name}());`);
  assert.ok(Number(cpus) > 0, `the host has processors: ${cpus}`);
});

test("the C code removes a tree and copies a file", async () => {
  const directory = await scratch("blaze-c-remove-");
  const tree = join(directory, "tree");
  await mkdir(join(tree, "sub"), { recursive: true });
  await writeFile(join(join(tree, "sub"), "file.txt"), "x");
  const call = (callee: string, args: SemanticValue[]): SemanticFunction =>
    subject(
      F64,
      handsBack({
        k: "call",
        type: F64,
        call: {
          callee,
          builtin: true,
          signature: {
            name: callee,
            symbol: callee,
            params: args.map((_, at) => ({ name: `argument${at}`, type: at === 1 && callee === "removePath" ? "f64" : "ptr<u8>" })),
            returns: "f64",
          },
          args,
          argTypes: args.map((_, at) => at === 1 && callee === "removePath" ? F64 : TEXT),
          returns: F64,
          effects: [],
          ownership: "none",
          retain: false,
        },
      }),
    );
  const one: SemanticValue = { k: "const", type: F64, text: "1" };
  const remove = call("removePath", [literal(tree), one]);
  assert.equal(await lowered(remove, (name) => `printf("%.17g", ${name}());`), "1");
  assert.equal(await stat(tree).then(() => "there").catch(() => "gone"), "gone");

  const from = join(directory, "from.txt");
  const to = join(directory, "to.txt");
  await writeFile(from, "hello");
  const copy = call("copyPath", [literal(from), literal(to)]);
  assert.equal(await lowered(copy, (name) => `printf("%.17g", ${name}());`), "1");
  assert.equal(await readFile(to, "utf8"), "hello");

  const appended = call("appendPath", [literal(to), literal(" again")]);
  assert.equal(await lowered(appended, (name) => `printf("%.17g", ${name}());`), "6");
  assert.equal(await readFile(to, "utf8"), "hello again");
});

test("the C code asks the host to list a directory", async () => {
  const directory = await scratch("blaze-c-dir-");
  await writeFile(join(directory, "a.txt"), "x");
  await writeFile(join(directory, 'a"b.txt'), "x");
  await writeFile(join(directory, "a\\b.txt"), "x");
  await mkdir(join(directory, "sub"));
  const fn = subject(
    TEXT,
    handsBack({
      k: "call",
      type: TEXT,
      call: {
        callee: "dirList",
        builtin: true,
        signature: { name: "dirList", symbol: "dirList", params: [{ name: "path", type: "ptr<u8>" }], returns: "ptr<u8>" },
        args: [literal(directory)],
        argTypes: [TEXT],
        returns: TEXT,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  const printed = await lowered(fn, (name) => `printf("%s", ${name}());`);
  // A name is escaped as JSON escapes it: the quote and the backslash of the
  // names beside the plain one are written as the strings they are.
  assert.equal(
    printed,
    `[{"name":"a\\"b.txt","kind":1},{"name":"a.txt","kind":1},{"name":"a\\\\b.txt","kind":1},{"name":"sub","kind":2}]`,
  );
});

test("a candidate reaching for inline assembly is refused however it spells it", () => {
  // The C a candidate delivers is compiled by the C compiler, which reads
  // `asm`, `__asm` and `__asm__` as the same keyword and takes whitespace before
  // its parenthesis. A scan for one spelling let the others through to the
  // compiler, which is the one thing the subset exists to keep out.
  const contract: FunctionContract = {
    version: "1",
    numeric: { floatingPoint: "ieee754", rounding: "nearest", fastMath: false },
    function: { name: "f", symbol: "blaze_f", params: [{ name: "x", type: "f64" }], returns: "f64" },
    optimize: { primary: "latency", secondary: "size" },
    effects: [],
    memory: { reads: [], writes: [], aliasing: [] },
    requires: [],
    ensures: [],
    definition: { statements: [], objects: {}, allocates: false, prints: false, readsArgv: false, calls: [] },
  };
  for (const spelling of [
    `asm ("nop");`,
    `asm("nop");`,
    `asm volatile ("nop");`,
    `__asm ("nop");`,
    `__asm__("nop");`,
  ]) {
    const source = `double blaze_f(double x) { ${spelling} return x; }`;
    assert.throws(
      () => validateCSource(source, contract),
      (error: unknown) => {
        assert.match((error as { detail?: string }).detail ?? "", /inline assembly is not allowed/);
        return true;
      },
      `"${spelling}" must be refused`,
    );
  }
  validateCSource("double blaze_f(double x) { return x + 1; }", contract);
});

/** A call to `f`, which the driver counts, so a value written twice shows. */
const counted = (): SemanticValue => ({
  k: "call",
  type: F64,
  call: {
    callee: "f",
    builtin: false,
    signature: { name: "f", symbol: "f", params: [{ name: "v", type: "f64" }], returns: "f64" },
    args: [local("v")],
    argTypes: [F64],
    returns: F64,
    effects: [],
    ownership: "none",
    retain: false,
  },
});

/** A call to `g`, which counts as well and hands back a pointer. */
const countedPointer = (): SemanticValue => ({
  k: "call",
  type: PTR,
  call: {
    callee: "g",
    builtin: false,
    signature: { name: "g", symbol: "g", params: [{ name: "v", type: "f64" }], returns: "ptr<f64>" },
    args: [local("v")],
    argTypes: [F64],
    returns: PTR,
    effects: [],
    ownership: "none",
    retain: false,
  },
});

const literal = (text: string): SemanticValue => ({ k: "text", type: { kind: "text" }, parts: [{ k: "text", text: text }] });

/** One text followed by another, which is what `+` is over text. */
const joined = (left: SemanticValue, right: SemanticValue): SemanticValue => ({
  k: "arith",
  type: { kind: "text" },
  op: "concat",
  left,
  right,
});

const truth = (op: "eq" | "ne", left: SemanticValue, right: SemanticValue): SemanticValue => ({
  k: "compare",
  type: BOOL,
  op,
  operand: { kind: "text" },
  left,
  right,
});

const number = (text: string): SemanticValue => ({ k: "const", type: F64, text });

/** A semantic call with the ordinary signature its argument types imply. */
function called(callee: string, args: SemanticValue[], returns: SemanticType, builtin = true, signature?: FunctionSignature, argTypes = args.map((argument) => argument.type)): Extract<SemanticValue, { k: "call" }> {
  return {
    k: "call",
    type: returns,
    call: {
      callee,
      builtin,
      signature: signature ?? {
        name: callee,
        symbol: callee,
        params: argTypes.map((type, at) => ({ name: `argument${at}`, type: contractText(type) })),
        returns: contractText(returns),
      },
      args,
      argTypes,
      returns,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
}

/** Two numbers to work on, so every shape has a value to read. */
const NUMBERS: SemanticSlot[] = [
  { kind: "value", name: "v", mutable: false, type: F64 },
  { kind: "value", name: "w", mutable: false, type: F64 },
];

/**
 * Lowers one function, builds it with the driver beside it, and answers what it
 * wrote. The callees are a translation unit of their own so the C compiler
 * cannot fold two calls to one into one: the count is what the program did,
 * whatever the C compiler could prove about it.
 */
async function lowered(fn: SemanticFunction, driver: (name: string) => string, support = "", input = ""): Promise<string> {
  const directory = await scratch("blaze-irc-");
  const source = join(directory, `${fn.symbol}.c`);
  await writeFile(
    source,
    [
      "#include <stdio.h>",
      "extern int calls;",
      "extern double f(double v);",
      "extern double* g(double v);",
      generateFunctionC(fn),
      `int main(void) { ${driver(fn.symbol)} return 0; }`,
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(directory, "callee.c"),
    [
      "int calls = 0;",
      "double f(double v) { calls++; return v + 1.0; }",
      "double seed = 1.5;",
      "double* g(double v) { calls++; return v > 0.0 ? &seed : 0; }",
      ...(support === "" ? [] : [support]),
      "",
    ].join("\n"),
    "utf8",
  );
  const runtime = await buildStandaloneRuntime(directory);
  const binary = join(directory, "subject");
  const built = run(
    "gcc",
    ["-std=c11", "-O2", "-I", directory, join(directory, "callee.c"), source, runtime.objectPath, "-o", binary, "-lm"],
    { timeoutMs: 120_000 },
  );
  assert.equal(built.code, 0, `the lowered C must build:\n${built.stderr}`);
  const ran = run(binary, [], { input, timeoutMs: 60_000 });
  assert.equal(ran.code, 0, `the lowered C must run:\n${ran.stdout}${ran.stderr}`);
  assert.equal(ran.timedOut, false, "the lowered C must finish before its deadline");
  assert.equal(ran.spawnError, undefined, "the lowered C must start");
  return ran.stdout;
}

test("the C code asks the host the kind of a path", async () => {
  const directory = await scratch("blaze-c-stat-");
  const file = join(directory, "data.txt");
  await writeFile(file, "hello");
  const fn = subject(
    F64,
    handsBack({
      k: "call",
      type: F64,
      call: {
        callee: "pathKind",
        builtin: true,
        signature: { name: "pathKind", symbol: "pathKind", params: [{ name: "path", type: "ptr<u8>" }], returns: "f64" },
        args: [literal(file)],
        argTypes: [TEXT],
        returns: F64,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  const printed = await lowered(fn, (name) => `printf("%.17g", ${name}());`);
  assert.equal(printed, "1", "the path names a file");
});

test("a value the IR calls is run once, whichever form writes it down", async () => {
  // Each of these hands an answer back from a call, and the C used to write the
  // value down twice — as the arm that decides and as the answer, or as the
  // length of a copy and its source — so a callee the program called once ran
  // once per copy.
  const shapes: { name: string; value: SemanticValue; returns: SemanticType }[] = [
    {
      name: "an interpolated part",
      returns: TEXT,
      value: { k: "text", type: { kind: "text" }, parts: [{ k: "text", text: "v=" }, { k: "value", of: counted() }] },
    },
    { name: "a smaller arm", returns: F64, value: { k: "arith", type: F64, op: "min", left: counted(), right: local("w") } },
    { name: "a greater arm", returns: F64, value: { k: "arith", type: F64, op: "max", left: local("w"), right: counted() } },
    { name: "an or that decides", returns: F64, value: { k: "logical", type: F64, op: "or", left: counted(), right: local("w") } },
    { name: "a coalesce that decides", returns: PTR, value: { k: "coalesce", type: PTR, left: countedPointer(), right: { k: "nothing", type: PTR } } },
    {
      name: "a rounded value",
      returns: F64,
      value: {
        k: "call",
        type: F64,
        call: {
          callee: "Math.round",
          builtin: true,
          signature: { name: "Math.round", symbol: "Math.round", params: [{ name: "value", type: "f64" }], returns: "f64" },
          args: [counted()],
          argTypes: [F64],
          returns: F64,
          effects: [],
          ownership: "none",
          retain: false,
        },
      },
    },
  ];
  for (const shape of shapes) {
    const stdout = await lowered(subject(shape.returns, handsBack(shape.value), NUMBERS), (name) =>
      `printf("calls=%d\\n", (${name}(1.0, 9.0), calls));`,
    );
    assert.equal(stdout, "calls=1\n", `${shape.name}`);
  }
});

test("a loop bound is read on every turn", async () => {
  // The source reads the bound on every test of a counted loop, so a bound
  // that is a call runs once per test: three calls for two turns over a bound
  // of two, the last one ending the loop.
  const body: SemanticBlock = {
    id: "loopBody",
    statements: [{ k: "set", name: "total", op: "+=", value: { k: "const", type: F64, text: "1" }, line: 2 }],
    releases: [],
    terminator: { k: "next" },
  };
  const countedLoop: SemanticBlock["statements"][number] = {
    k: "loop",
    line: 2,
    loop: {
      kind: "counted",
      variable: "i",
      type: USIZE,
      from: { k: "const", type: USIZE, text: "0" },
      to: counted(),
      inclusive: false,
      down: false,
      step: null,
      header: "head",
      exit: "out",
      body,
    },
  };
  const stdout = await lowered(
    subject(
      F64,
      {
        id: "entry",
        statements: [
          { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: { k: "const", type: F64, text: "0" }, line: 1 },
          countedLoop,
        ],
        releases: [],
        terminator: { k: "return", value: local("total") },
      },
      NUMBERS,
    ),
    (name) => `const double result = ${name}(1.0, 9.0); printf("%f calls=%d\\n", result, calls);`,
  );
  assert.equal(stdout, "2.000000 calls=3\n");
});

test("a loop bound the body writes is read again", async () => {
  // `for (let i = 0; i < limit; i += 1) { limit -= 1; total += 1; }` reads the
  // bound the body wrote: four becomes two turns. A bound held above the loop
  // ran the four turns the first value named.
  const body: SemanticBlock = {
    id: "loopBody",
    statements: [
      { k: "set", name: "limit", op: "-=", value: { k: "const", type: F64, text: "1" }, line: 2 },
      { k: "set", name: "total", op: "+=", value: { k: "const", type: F64, text: "1" }, line: 2 },
    ],
    releases: [],
    terminator: { k: "next" },
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      statements: [
        { k: "let", slot: { kind: "value", name: "limit", mutable: true, type: F64 }, value: { k: "const", type: F64, text: "4" }, line: 1 },
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: { k: "const", type: F64, text: "0" }, line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted",
            variable: "i",
            type: F64,
            from: { k: "const", type: F64, text: "0" },
            to: local("limit"),
            inclusive: false,
            down: false,
            step: null,
            header: "head",
            exit: "out",
            body,
          },
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("total") },
    },
  );
  assert.equal(await lowered(fn, (name) => `printf("%g\\n", ${name}());`), "2\n");
});

test("a counted loop counts from the name around it when its index is that name", async () => {
  // The index is declared before the bounds are read, so a bound that reads
  // the same name resolved to the loop's own declaration: the C read a
  // variable it had not declared yet and the object did not build. The name
  // around the loop is what the loop starts from.
  const body: SemanticBlock = {
    id: "loopBody",
    statements: [{ k: "set", name: "total", op: "+=", value: local("limit"), line: 3 }],
    releases: [],
    terminator: { k: "next" },
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: { k: "const", type: F64, text: "0" }, line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted",
            variable: "limit",
            type: F64,
            from: local("limit"),
            to: { k: "const", type: F64, text: "5" },
            inclusive: false,
            down: false,
            step: null,
            header: "head",
            exit: "out",
            body,
          },
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("total") },
    },
    [{ kind: "value", name: "limit", mutable: false, type: F64 }],
  );
  // 3 + 4 over a bound of 5: the loop starts at the limit around it.
  assert.equal(await lowered(fn, (name) => `printf("%g\\n", ${name}(3.0));`), "7\n");
});

test("a string grows by concatenation rather than by adding to a pointer", async () => {
  // `+=` over a string is a new value, not an addition in place, and the C used
  // to write the operator down as written: `+=` on two pointers, which the C
  // compiler refuses. Both other targets already lower it as the concatenation
  // it is.
  const stdout = await lowered(
    subject(
      VOID,
      runs([
        { k: "let", slot: { kind: "text", name: "s", mutable: true }, value: literal("ab"), line: 1 },
        { k: "set", name: "s", op: "+=", value: literal("cd"), line: 2 },
        { k: "printText", value: local("s", { kind: "text" }), line: 3 },
      ]),
    ),
    (name) => `${name}();`,
  );
  assert.equal(stdout, "abcd");
});

test("a text array element grows by concatenation", async () => {
  const TEXTS: SemanticType = { kind: "array", of: TEXT, length: 1 };
  const fn = subject(TEXT, {
    id: "entry", releases: [],
    statements: [
      { k: "setElement", buffer: "values", index: { k: "const", type: USIZE, text: "0" }, op: "+=", value: literal("b"), line: 1 },
    ],
    terminator: { k: "return", value: { k: "element", type: TEXT, of: { k: "local", type: TEXTS, name: "values" }, index: { k: "const", type: USIZE, text: "0" } } },
  }, [{ kind: "value", name: "values", mutable: true, type: TEXTS }]);
  assert.equal(await lowered(fn, (name) => `const char* values[1] = { "a" }; printf("%s\\n", ${name}(values, 1));`), "ab\n");
});

test("a text element append captures its old value before a mutating RHS", async () => {
  const TEXTS: SemanticType = { kind: "array", of: TEXT, length: 1 };
  const fn = subject(TEXT, {
    id: "entry", releases: [],
    statements: [
      { k: "setElement", buffer: "values", index: number("0"), op: "+=", value: called("mutate", [], TEXT, false), line: 1 },
    ],
    terminator: { k: "return", value: { k: "element", type: TEXT, of: local("values", TEXTS), index: number("0") } },
  }, [{ kind: "value", name: "values", mutable: true, type: TEXTS }]);
  const stdout = await lowered(
    fn,
    (name) => `extern const char** text_target; const char* values[1] = { "a" }; text_target = values; const char* answer = ${name}(values, 1); printf("%s calls=%d\\n", answer, calls);`,
    [
      "const char** text_target;",
      "const char* mutate(void) { calls++; *text_target = \"b\"; return \"c\"; }",
    ].join("\n"),
  );
  assert.equal(stdout, "ac calls=1\n");
});

test("appending to a string leaves the string the program still holds alone", async () => {
  // The runtime appended in place whenever the block carried one reference,
  // and a text block always carries one: a text value is never retained and
  // never released, so the count never rises. That made the count a statement
  // about whether *this call* had reached the block before and never about
  // whether anything else was looking at it, and `b = a + "!"` wrote the joined
  // string into the bytes of `a` — two names over one block, so the next
  // append to either of them rewrote the other. The answer below is what each
  // name holds, read back one at a time.
  const stdout = await lowered(
    subject(
      VOID,
      runs([
        { k: "let", slot: { kind: "text", name: "a", mutable: true }, value: joined(literal("x"), literal("y")), line: 1 },
        { k: "let", slot: { kind: "text", name: "b", mutable: true }, value: { k: "text", type: { kind: "text" }, parts: [{ k: "value", of: local("a", { kind: "text" }) }, { k: "text", text: "!" }] }, line: 2 },
        { k: "printText", value: local("a", { kind: "text" }), line: 3 },
        { k: "printNewline", line: 3 },
        { k: "printText", value: local("b", { kind: "text" }), line: 4 },
        { k: "printNewline", line: 4 },
        { k: "let", slot: { kind: "text", name: "c", mutable: true }, value: joined(local("a", { kind: "text" }), literal("?")), line: 5 },
        { k: "printText", value: local("a", { kind: "text" }), line: 6 },
        { k: "printNewline", line: 6 },
        { k: "printText", value: local("b", { kind: "text" }), line: 7 },
        { k: "printNewline", line: 7 },
        { k: "printText", value: local("c", { kind: "text" }), line: 8 },
        { k: "printNewline", line: 8 },
      ]),
    ),
    (name) => `${name}();`,
  );
  assert.equal(stdout, "xy\nxy!\nxy\nxy!\nxy?\n");
});

test("two strings are compared by what they say rather than by where they are", async () => {
  // A string built at run time and one written out are two addresses that say
  // the same thing. The comparison used to be a pointer comparison, so
  // `"ab" == "a" + "b"` was false and an empty string built at run time compared
  // unequal to `""`, which is what made `!text` answer wrong.
  const equal = await lowered(subject(BOOL, handsBack(truth("eq", literal("ab"), joined(literal("a"), literal("b"))))), (name) =>
    `printf("%d\\n", (int)${name}());`,
  );
  assert.equal(equal, "1\n");
  const empty = await lowered(subject(BOOL, handsBack(truth("ne", joined(literal(""), literal("")), literal("")))), (name) =>
    `printf("%d\\n", (int)${name}());`,
  );
  assert.equal(empty, "0\n");
});

test("booleans box as booleans and JSON writes true, false and null", async () => {
  const boxed = generateFunctionC(subject({ kind: "ref", of: null }, handsBack({ k: "bool", type: BOOL, value: true })));
  assert.match(boxed, /blaze_rt_box_bool\(/);
  assert.doesNotMatch(boxed, /blaze_rt_box_null\(/);

  for (const [value, expected] of [
    [{ k: "bool", type: BOOL, value: true }, "true"],
    [{ k: "bool", type: BOOL, value: false }, "false"],
    [{ k: "nothing", type: { kind: "ref", of: null } }, "null"],
  ] as const) {
    const fn = subject(TEXT, handsBack(called("JSON.stringify", [value], TEXT)));
    assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}());`), `${expected}\n`);
  }
});

test("a dynamic array element compares as the boolean it holds", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const VALUES: SemanticType = { kind: "slice", of: ANY };
  for (const [leftTruth, rightTruth, expected] of [
    [true, true, "1"],
    [true, false, "0"],
    [false, true, "0"],
    [false, false, "1"],
  ] as const) {
    const comparison: SemanticValue = {
      k: "compare", type: BOOL, op: "eq", operand: BOOL,
      left: { k: "element", type: ANY, of: local("values", VALUES), index: number("0") },
      right: { k: "bool", type: BOOL, value: rightTruth },
    };
    const fn = subject(BOOL, handsBack(comparison), [{ kind: "value", name: "values", mutable: false, type: VALUES }]);
    const stdout = await lowered(fn, (name) =>
      `double values[1] = { blaze_rt_box_bool(${leftTruth ? 1 : 0}) }; printf("%d\\n", (int)${name}(values, 1));`,
    );
    assert.equal(stdout, `${expected}\n`);
  }
});

test("the length of a string written out is its length", async () => {
  // A written-out string is a C literal, and the runtime's `string_length` reads
  // a header the runtime installed before the pointer it is handed: on a literal
  // that is whatever `.rodata` holds under it. A string is as long as its bytes,
  // which is what the C library answers for a literal and for a string the
  // runtime owns alike.
  const stdout = await lowered(
    subject(USIZE, handsBack({ k: "length", type: USIZE, of: local("s", { kind: "text" }) }), [{ kind: "text", name: "s", mutable: false }]),
    (name) => `printf("%zu\\n", ${name}("hello"));`,
  );
  assert.equal(stdout, "5\n");
});

test("a concatenation is as long as its parts", async () => {
  // The buffer a built string is laid out in was sized from the literals beside
  // the parts and a fixed room of 256 bytes for each interpolated one, so a
  // string longer than that was cut at the end of it, silently.
  const long = `x`.repeat(600);
  const stdout = await lowered(
    subject(TEXT, handsBack(joined(local("s", { kind: "text" }), literal("!"))), [{ kind: "text", name: "s", mutable: false }]),
    (name) => `const char* result = ${name}("${long}"); printf("%zu\\n", strlen(result));`,
  );
  assert.equal(stdout, "601\n");
});

test("a field whose name a C header holds is read and written as a field", async () => {
  // The layout declares its fields escaped against the keywords and the header
  // macros, so the struct holds an encoded `NULL`, while every access was written
  // as `->NULL` and the preprocessor replaced it with `((void *)0)`.
  const objects: Record<string, ObjectLayout> = {
    Point: { name: "Point", fields: [{ name: "NULL", type: "f64", offset: 0 }], size: 8, align: 8 },
  };
  const stdout = await lowered(
    subject(
      F64,
      {
        id: "entry",
        statements: [
          {
            k: "let",
            slot: { kind: "object", name: "p", mutable: true, type: POINT },
            value: { k: "newObject", type: POINT, layout: "Point", fields: [{ name: "NULL", value: { k: "const", type: F64, text: "42" } }] },
            line: 1,
          },
        ],
        releases: [],
        terminator: { k: "return", value: { k: "loadField", type: F64, object: local("p", POINT), layout: "Point", field: "NULL" } },
      },
      [],
      objects,
    ),
    (name) => `printf("%f\\n", ${name}());`,
  );
  assert.equal(stdout, "42.000000\n");
});

test("a dynamic value written to a text field is unboxed at the write", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const objects: Record<string, ObjectLayout> = {
    Holder: { name: "Holder", fields: [{ name: "text", type: "text", offset: 0 }], size: 8, align: 8 },
  };
  const dynamic: SemanticValue = {
    k: "call",
    type: ANY,
    call: {
      callee: "JSON.parse",
      builtin: true,
      signature: { name: "JSON.parse", symbol: "JSON.parse", params: [{ name: "text", type: "text" }], returns: "ref<any>" },
      args: [{ k: "text", type: TEXT, parts: [{ k: "text", text: "\"hello\"" }] }],
      argTypes: [TEXT],
      returns: ANY,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const built: SemanticValue = {
    k: "newObject",
    type: { kind: "ref", of: null, name: "Holder" },
    layout: "Holder",
    fields: [{ name: "text", value: dynamic }],
  };
  const fn = subject(TEXT, {
    id: "entry",
    releases: [],
    statements: [{ k: "let", slot: { kind: "object", name: "holder", mutable: true, type: { kind: "ref", of: null, name: "Holder" } }, value: built, line: 1 }],
    terminator: { k: "return", value: { k: "loadField", type: TEXT, object: { k: "local", type: { kind: "ref", of: null, name: "Holder" }, name: "holder" }, layout: "Holder", field: "text" } },
  }, [], objects);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}());`), "hello\n");
});

test("a selected text stored in a dynamic field is boxed at the write", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const holderType: SemanticType = { kind: "ref", of: null, name: "Holder" };
  const objects: Record<string, ObjectLayout> = {
    Holder: { name: "Holder", fields: [{ name: "value", type: "ref<any>", offset: 0 }], size: 8, align: 8 },
  };
  const selected: SemanticValue = {
    k: "select",
    type: TEXT,
    condition: { k: "compare", type: BOOL, op: "eq", operand: TEXT, left: { k: "local", type: TEXT, name: "value" }, right: { k: "text", type: TEXT, parts: [] } },
    then: { k: "nothing", type: TEXT },
    otherwise: { k: "local", type: TEXT, name: "value" },
  };
  const fn = subject(TEXT, {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", slot: { kind: "object", name: "holder", mutable: true, type: holderType }, value: { k: "newObject", type: holderType, layout: "Holder", fields: [{ name: "value", value: { k: "nothing", type: ANY } }] }, line: 1 },
      { k: "storeField", object: { k: "local", type: holderType, name: "holder" }, layout: "Holder", field: "value", value: selected, line: 2 },
    ],
    terminator: { k: "return", value: { k: "loadField", type: ANY, object: { k: "local", type: holderType, name: "holder" }, layout: "Holder", field: "value" } },
  }, [{ kind: "value", name: "value", mutable: false, type: TEXT }], objects);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}("hello"));`), "hello\n");
});

test("a shaped handle stored in a dynamic field is boxed from its pointer", async () => {
  // `blaze_pointer_of_handle` answers the address as a double. A dynamic field
  // stores a value, so the double is cast through the pointer it is rather than
  // straight to `void*`, which is not a C conversion.
  const ANY: SemanticType = { kind: "ref", of: null };
  const CONTRACT: SemanticType = { kind: "ref", of: null, name: "Contract" };
  const holderType: SemanticType = { kind: "ref", of: null, name: "Holder" };
  const objects: Record<string, ObjectLayout> = {
    Contract: { name: "Contract", fields: [{ name: "name", type: "text", offset: 0 }], size: 8, align: 8 },
    Holder: { name: "Holder", fields: [{ name: "value", type: "ref<any>", offset: 0 }], size: 8, align: 8 },
  };
  const resolved: SemanticValue = {
    k: "call",
    type: CONTRACT,
    call: {
      callee: "blaze_pointer_of_handle",
      builtin: true,
      signature: { name: "blaze_pointer_of_handle", symbol: "blaze_pointer_of_handle", params: [{ name: "value", type: "f64" }], returns: "ref<any>" },
      args: [{ k: "local", type: ANY, name: "unit" }],
      argTypes: [F64],
      returns: CONTRACT,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const built: SemanticValue = {
    k: "newObject",
    type: holderType,
    layout: "Holder",
    fields: [{ name: "value", value: resolved }],
  };
  const fn = subject(F64, {
    id: "entry",
    releases: [],
    statements: [{ k: "let", slot: { kind: "object", name: "holder", mutable: true, type: holderType }, value: built, line: 1 }],
    terminator: { k: "return", value: number("1") },
  }, [{ kind: "value", name: "unit", mutable: false, type: ANY }], objects);
  const c = generateFunctionC(fn);
  assert.doesNotMatch(c, /blaze_value_ref\(\(void\*\)\(\(double\)/);
  assert.match(c, /blaze_value_ref\(\(void\*\)\(\(struct Contract\*\)\(uintptr_t\)/);
  assert.equal(await lowered(fn, (name) => `printf("%g\\n", ${name}(0.0));`), "1\n");
});

test("a pointer-or-handle bridge read at a number keeps its dynamic word", async () => {
  // The bridge answers an address for a record and a handle for a dictionary,
  // both as the double a dynamic value is. Boxed through `(void*)`, the double
  // is not a C conversion at all, and the record's field read then takes the
  // address of a number rather than the dynamic value that names it.
  const ANY: SemanticType = { kind: "ref", of: null };
  const CONTRACT: SemanticType = { kind: "ref", of: null, name: "Contract" };
  const objects: Record<string, ObjectLayout> = {
    Contract: { name: "Contract", fields: [{ name: "name", type: "text", offset: 0 }], size: 8, align: 8 },
  };
  const bridged: SemanticValue = {
    k: "call",
    type: CONTRACT,
    call: {
      callee: "blaze_rt_pointer_or_handle",
      builtin: true,
      signature: { name: "blaze_rt_pointer_or_handle", symbol: "blaze_rt_pointer_or_handle", params: [{ name: "handle", type: "f64" }], returns: "ref<any>" },
      args: [{ k: "local", type: ANY, name: "unit" }],
      argTypes: [F64],
      returns: CONTRACT,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const fn = subject(F64, handsBack(bridged), [{ kind: "value", name: "unit", mutable: false, type: ANY }], objects);
  const c = generateFunctionC(fn);
  assert.doesNotMatch(c, /blaze_value_ref\(\(void\*\)\(blaze_rt_pointer_or_handle/);
  assert.match(c, /return blaze_rt_to_number\(blaze_rt_pointer_or_handle\(/);
  assert.equal(await lowered(fn, (name) => `printf("%.17g", ${name}(0.0));`), "0");
});

test("a text slice builtin lowers to the runtime slice", async () => {
  // Indexing a text is lowered by the resolver to the runtime's slice, not to
  // the source's `text.slice`, so the C backend has to know the service even
  // though the source wrote an index.
  const fn = subject(TEXT, handsBack(called("blaze_rt_text_slice", [literal("hello"), number("1"), number("3")], TEXT)));
  const c = generateFunctionC(fn);
  assert.match(c, /blaze_rt_text_slice\([^,]+, \(long long\)/);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}());`), "el\n");
});

test("an empty select arm takes the element type of the other", async () => {
  // `Array.isArray(x) ? x : []` has two pointer arms; the empty block carries
  // whichever element type the context wrote, and the conditional must still
  // be one C type.
  const A: SemanticType = { kind: "ref", of: null, name: "A" };
  const B: SemanticType = { kind: "ref", of: null, name: "B" };
  const ARR_A: SemanticType = { kind: "slice", of: A };
  const ARR_B: SemanticType = { kind: "array", of: B, length: 0 };
  const objects: Record<string, ObjectLayout> = {
    A: { name: "A", fields: [{ name: "n", type: "f64", offset: 0 }], size: 8, align: 8 },
    B: { name: "B", fields: [{ name: "n", type: "f64", offset: 0 }], size: 8, align: 8 },
  };
  const select: SemanticValue = {
    k: "select",
    type: ARR_A,
    condition: { k: "bool", type: BOOL, value: true },
    then: { k: "local", type: ARR_A, name: "items" },
    otherwise: { k: "buffer", type: ARR_B, element: B, length: 0, count: null, view: null, values: [] },
  };
  const fn = subject(ARR_A, handsBack(select), [{ kind: "value", name: "items", mutable: false, type: ARR_A }], objects);
  assert.equal(await lowered(fn, (name) => `printf("%d\\n", ${name}(NULL, 0) == NULL);`), "1\n");
});

test("an element of a block a call answers is read at its element type", () => {
  // The runtime answers the block as `void*`; indexing that directly is not C.
  // The read binds the block at the declared element pointer first.
  const RECORD: SemanticType = { kind: "ref", of: null, name: "Record" };
  const BLOCK: SemanticType = { kind: "slice", of: RECORD };
  const objects: Record<string, ObjectLayout> = {
    Record: { name: "Record", fields: [{ name: "n", type: "f64", offset: 0 }], size: 8, align: 8 },
  };
  const block = called("blaze_rt_dict_values_from_handle", [number("0")], BLOCK);
  const read: SemanticValue = { k: "element", type: RECORD, of: block, index: number("0") };
  const c = generateFunctionC(subject(RECORD, handsBack(read), [], objects));
  assert.match(c, /struct Record\*\* blaze_base_/);
  assert.doesNotMatch(c, /\(\(void\*\)[^;\n]*\)\[/);
});

test("JSON descriptors escape written fields and keep their source order", async () => {
  const layout = "Weird";
  const shaped: SemanticType = { kind: "ref", of: null, name: layout };
  const objects: Record<string, ObjectLayout> = {
    [layout]: {
      name: layout,
      fields: [
        { name: 'a"b', type: "f64", offset: 0 },
        { name: "c\\d", type: "f64", offset: 8 },
        { name: "omitted", type: "f64", offset: 16 },
      ],
      size: 24,
      align: 8,
    },
  };
  const built = {
    k: "newObject", type: shaped, layout,
    fields: [
      { name: "c\\d", value: number("2") },
      { name: 'a"b', value: number("1") },
    ],
  } as SemanticValue;
  const fn = subject(TEXT, handsBack(called("JSON.stringify", [built], TEXT)), [], objects);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}());`), '{"c\\\\d":2,"a\\"b":1}\n');

  const empty = generateFunctionC(subject(TEXT, handsBack(called("JSON.stringify", [{
    k: "newObject", type: shaped, layout, fields: [],
  } as SemanticValue], TEXT)), [], objects));
  assert.match(empty, /blaze_rt_object_describe\([^,]+, +"\\000"\)/);
  assert.doesNotMatch(empty, /blaze_rt_object_describe\([^,]+, \);/);
});

test("array concatenation evaluates each operand once and records its length", async () => {
  const ARRAY: SemanticType = { kind: "array", of: F64, length: null };
  const part = (value: string): SemanticValue => called("part", [number(value)], ARRAY, false, {
    name: "part", symbol: "part", params: [{ name: "value", type: "f64" }], returns: "f64*",
  });
  const joined: SemanticValue = { k: "arith", type: ARRAY, op: "arrayConcat", left: part("1"), right: part("2") };
  const fn = subject(ARRAY, handsBack(joined));
  const c = generateFunctionC(fn);
  assert.match(c, /blaze_rt_array_new\(/);
  const stdout = await lowered(
    fn,
    (name) => `double* answer = ${name}(); printf("%zu %g %g calls=%d\\n", blaze_rt_object_size(answer) / sizeof(double), answer[0], answer[1], calls);`,
    [
      '#include "blaze_rt.h"',
      "double* part(double value) { calls++; double* made = blaze_rt_array_new(1, sizeof(double)); made[0] = value; return made; }",
    ].join("\n"),
  );
  assert.equal(stdout, "2 1 2 calls=2\n");
});

test("a dynamic local read as text converts from its declared handle", async () => {
  // The parameter is a runtime handle, while the coalesce reads its local at a
  // text use. The slot's ref<any> declaration decides the conversion.
  const ANY: SemanticType = { kind: "ref", of: null };
  const fn = subject(TEXT, handsBack({
    k: "coalesce",
    type: TEXT,
    left: { k: "local", type: TEXT, name: "model" },
    right: { k: "text", type: TEXT, parts: [{ k: "text", text: "unset" }] },
  }), [{ kind: "value", name: "model", mutable: false, type: ANY }]);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}(blaze_rt_box_string("hello")));`), "hello\n");
});

test("dynamic element bounds evaluate an effectful index once", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const DYNAMIC_VALUES: SemanticType = { kind: "slice", of: ANY };
  const shapes: { name: string; type: SemanticType; argument: string; extra: string }[] = [
    {
      name: "a typed slice of dynamic handles",
      type: DYNAMIC_VALUES,
      argument: "values",
      extra: "double values[2] = { blaze_rt_box_number(10), blaze_rt_box_number(20) };",
    },
    {
      name: "a dynamic array handle",
      type: ANY,
      argument: "blaze_dynamic_from_value(blaze_rt_json_parse(blaze_value_c_text(\"[10,20]\")))",
      extra: "",
    },
  ];
  for (const shape of shapes) {
    const fn = subject(F64, handsBack({
      k: "element",
      type: F64,
      of: local("values", shape.type),
      index: counted(),
    }), [
      { kind: "value", name: "values", mutable: false, type: shape.type },
      { kind: "value", name: "v", mutable: false, type: F64 },
    ]);
    const stdout = await lowered(fn, (name) =>
      `${shape.extra} const double answer = ${name}(${shape.argument}${shape.type === ANY ? "" : ", 2"}, 0.0); printf("%g calls=%d\\n", answer, calls);`,
    );
    assert.equal(stdout, "20 calls=1\n", shape.name);
  }
});

test("legacy f64 array_get handles convert at text, number, bool and local uses", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const parsed = called("JSON.parse", [literal('["hello",7,true]')], ANY);
  const read = (index: string, type: SemanticType): SemanticValue => called("blaze_rt_array_get", [parsed, number(index)], type);
  for (const [index, type, expected] of [
    ["0", TEXT, "hello\n"],
    ["1", F64, "7\n"],
    ["2", BOOL, "1\n"],
  ] as const) {
    const fn = subject(type, handsBack(read(index, type)));
    assert.equal(await lowered(fn, (name) => `blaze_rt_initialize(); ${type === TEXT
      ? `printf("%s\\n", ${name}());`
      : type === BOOL ? `printf("%d\\n", (int)${name}());` : `printf("%g\\n", ${name}());`}`), expected);
  }

  const localFn = subject(TEXT, {
    id: "entry", releases: [],
    statements: [{ k: "let", line: 1, slot: { kind: "value", name: "held", mutable: false, type: F64 }, value: read("0", F64) }],
    terminator: { k: "return", value: local("held", TEXT) },
  });
  assert.equal(await lowered(localFn, (name) => `printf("%s\\n", ${name}());`), "hello\n");
});

test("a legacy f64 array_get handle converts at a named-reference use", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const objects: Record<string, ObjectLayout> = {
    Point: { name: "Point", fields: [{ name: "n", type: "f64", offset: 0 }], size: 8, align: 8 },
  };
  const built: SemanticValue = { k: "newObject", type: POINT, layout: "Point", fields: [{ name: "n", value: number("9") }] };
  const empty = called("blaze_rt_dyn_array_new", [], ANY);
  const pushed = called("blaze_rt_array_push", [empty, built], ANY, true, undefined, [ANY, ANY]);
  const read = called("blaze_rt_array_get", [pushed, number("0")], F64);
  const fn = subject(POINT, handsBack(read), [], objects);
  assert.equal(await lowered(fn, (name) => `struct Point* answer = ${name}(); printf("%g\\n", answer->n);`), "9\n");
});

test("legacy f64 state_get handles convert at number and boolean uses", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  for (const [value, type, expected] of [
    [number("7"), F64, "7\n"],
    [{ k: "bool", type: BOOL, value: false } as SemanticValue, BOOL, "0\n"],
  ] as const) {
    const read = called("blaze_rt_state_get", [literal("answer")], type);
    const fn = subject(type, {
      id: "entry", releases: [],
      statements: [{ k: "call", line: 1, call: called("blaze_rt_state_set", [literal("answer"), value], ANY).call }],
      terminator: { k: "return", value: read },
    });
    assert.equal(await lowered(fn, (name) => `blaze_rt_initialize(); printf("%g\\n", (double)${name}());`), expected);
  }
});

test("a shadowed array reads its own scoped length sidecar", async () => {
  const OUTER: SemanticType = { kind: "array", of: F64, length: 2 };
  const INNER: SemanticType = { kind: "array", of: F64, length: 3 };
  const fn = subject(USIZE, {
    id: "entry", releases: [],
    statements: [{
      k: "if", line: 1,
      condition: { k: "bool", type: BOOL, value: true },
      then: {
        id: "inner", releases: [], terminator: { k: "next" },
        statements: [
          { k: "let", line: 2, slot: { kind: "value", name: "values", mutable: false, type: INNER }, value: { k: "buffer", type: INNER, element: F64, length: 3, count: null, view: null, values: [literal("1"), literal("2"), literal("3")] } },
          { k: "printNumber", line: 3, bigint: false, value: { k: "length", type: USIZE, of: { k: "local", type: INNER, name: "values" } } },
          { k: "printNewline", line: 4 },
        ],
      },
      otherwise: null,
    }],
    terminator: { k: "return", value: { k: "length", type: USIZE, of: { k: "local", type: OUTER, name: "values" } } },
  }, [{ kind: "value", name: "values", mutable: false, type: OUTER }]);
  assert.equal(await lowered(fn, (name) => `double values[2] = { 0, 0 }; printf("%zu\\n", (size_t)${name}(values, 2));`), "3\n2\n");
});

test("a user values_length name cannot steal an array's hidden sidecar", async () => {
  const VALUES: SemanticType = { kind: "array", of: F64, length: 2 };
  const lengthPlus = (): SemanticValue => ({
    k: "arith", type: F64, op: "add",
    left: { k: "length", type: USIZE, of: local("values", VALUES) },
    right: local("values_length"),
  });
  const parameter = subject(F64, handsBack(lengthPlus()), [
    { kind: "value", name: "values", mutable: false, type: VALUES },
    { kind: "value", name: "values_length", mutable: false, type: F64 },
  ]);
  assert.equal(await lowered(parameter, (name) => `double values[2] = {0, 0}; printf("%g\\n", ${name}(values, 2, 10));`), "12\n");

  const localFn = subject(F64, {
    id: "entry", releases: [],
    statements: [
      { k: "let", line: 1, slot: { kind: "value", name: "values", mutable: false, type: VALUES }, value: { k: "buffer", type: VALUES, element: F64, length: 2, count: null, view: null, values: [number("1"), number("2")] } },
      { k: "let", line: 2, slot: { kind: "value", name: "values_length", mutable: false, type: F64 }, value: number("10") },
    ],
    terminator: { k: "return", value: lengthPlus() },
  });
  assert.equal(await lowered(localFn, (name) => `printf("%g\\n", ${name}());`), "12\n");
});

test("an xs_length parameter does not duplicate a callee's hidden length prototype", async () => {
  const VALUES: SemanticType = { kind: "array", of: F64, length: null };
  const take = called("take", [local("xs", VALUES), local("xs_length")], F64, false, {
    name: "take", symbol: "take",
    params: [{ name: "xs", type: "f64*" }, { name: "xs_length", type: "f64" }],
    returns: "f64",
  });
  const fn = subject(F64, handsBack(take), [
    { kind: "value", name: "xs", mutable: false, type: VALUES },
    { kind: "value", name: "xs_length", mutable: false, type: F64 },
  ]);
  const stdout = await lowered(
    fn,
    (name) => `double xs[2] = {0, 0}; printf("%g\\n", ${name}(xs, 2, 10));`,
    "#include <stddef.h>\ndouble take(double* xs, size_t length, double scalar) { return (double)length + scalar; }",
  );
  assert.equal(stdout, "12\n");
});

test("a reference is written as the address a driver writes for one", async () => {
  // A reference is no number of its own, and the C used to cast it to one, which
  // is not C at all: printing an object was a source the compiler refuses. An
  // absent reference is the word the language prints, and the rest are read as
  // the address the driver prints for one.
  const objects: Record<string, ObjectLayout> = {
    Point: { name: "Point", fields: [{ name: "x", type: "f64", offset: 0 }], size: 8, align: 8 },
  };
  const held: SemanticValue = { k: "local", type: POINT, name: "p" };
  const built: SemanticValue = {
    k: "newObject",
    type: POINT,
    layout: "Point",
    fields: [{ name: "x", value: { k: "const", type: F64, text: "1" } }],
  };
  const stdout = await lowered(
    subject(
      PTR,
      {
        id: "entry",
        statements: [
          { k: "let", slot: { kind: "object", name: "p", mutable: true, type: POINT }, value: built, line: 1 },
          { k: "printText", value: { k: "toText", digits: null, type: TEXT, of: held }, line: 2 },
          { k: "printNewline", line: 3 },
        ],
        releases: [],
        terminator: { k: "return", value: held },
      },
      [],
      objects,
    ),
    (name) => `double* result = ${name}(); printf("%llu\\n", (unsigned long long)(uintptr_t)result);`,
  );
  const [written, address] = stdout.trim().split("\n");
  assert.equal(written, address);
});

test("two names that escape to one are still two names", async () => {
  // `long` is a C keyword and `long_` is an ordinary source name. The keyword's
  // escaped spelling must not capture `long_`, and reading an already escaped
  // local must not encode it a second time.
  const stdout = await lowered(
    subject(
      F64,
      handsBack({ k: "arith", type: F64, op: "sub", left: local("long"), right: local("long_") }),
      [
        { kind: "value", name: "long", mutable: false, type: F64 },
        { kind: "value", name: "long_", mutable: false, type: F64 },
      ],
    ),
    (name) => `printf("%f\\n", ${name}(10.0, 4.0));`,
  );
  assert.equal(stdout, "6.000000\n");
});

test("a callee whose parameter is named after a C keyword still builds", async () => {
  // The declaration of another function of the program is the only place a
  // callee's parameter names are written down — the callee declares its own
  // under names C accepts — and they were written as the contract spells them.
  const called: SemanticValue = {
    k: "call",
    type: F64,
    call: {
      callee: "f",
      builtin: false,
      signature: { name: "f", symbol: "f", params: [{ name: "int", type: "f64" }], returns: "f64" },
      args: [local("v")],
      argTypes: [F64],
      returns: F64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const stdout = await lowered(
    subject(F64, handsBack(called), [{ kind: "value", name: "v", mutable: false, type: F64 }]),
    (name) => `printf("%f\\n", ${name}(1.0));`,
  );
  assert.equal(stdout, "2.000000\n");
});

test("every operator the IR states is one C can spell", async () => {
  // The emitter names each operation the IR states and then asks a shared
  // table for its C spelling. A remainder was named in one table and not the
  // other, so every function using `%` was refused at the emitter instead of
  // lowered, and nothing that built exercised the path.
  for (const op of ["add", "sub", "mul", "div", "mod", "shl", "shr", "and", "or", "xor"]) {
    const value: SemanticValue = { k: "arith", type: F64, op: op as "add", left: local("a"), right: local("b") };
    const c = generateFunctionC(
      subject(F64, handsBack(value), [
        { kind: "value", name: "a", mutable: false, type: F64 },
        { kind: "value", name: "b", mutable: false, type: F64 },
      ]),
    );
    assert.doesNotMatch(c, /cannot spell/, `the emitter must lower \`${op}\``);
  }
  // And the one that was missing computes what the source computes. A
  // remainder is over whole numbers, which is what the resolver gives it, and
  // `12 % 5` is 2.
  const I64: SemanticType = { kind: "primitive", name: "i64" };
  const whole = (name: string): SemanticValue => ({ k: "local", type: I64, name });
  const remainder: SemanticValue = { k: "arith", type: I64, op: "mod", left: whole("a"), right: whole("b") };
  const stdout = await lowered(
    subject(I64, handsBack(remainder), [
      { kind: "value", name: "a", mutable: false, type: I64 },
      { kind: "value", name: "b", mutable: false, type: I64 },
    ]),
    (name) => `printf("%lld\\n", ${name}(12LL, 5LL));`,
  );
  assert.equal(stdout, "2\n");
});

test("a minimum and a maximum answer a value that is not a number, and a signed zero", async () => {
  // `NaN > 1.0` is false in C, so the order alone answers one of the arms
  // where the source answers NaN, and `fmax(0.0, -0.0)` is `-0.0` where the
  // source answers `+0`. Both are the language rather than C: a NaN is carried
  // through whatever it is compared with, and a tie between two zeros is
  // answered by the sign, which is the only thing that tells them apart.
  const constant = (text: string): SemanticValue => ({ k: "const", type: F64, text });
  const extremum = (op: "min" | "max", left: SemanticValue, right: SemanticValue): SemanticFunction =>
    subject(F64, handsBack({ k: "arith", type: F64, op, left, right }));
  /** What the lowered function answered, as the language writes a value. */
  const answer = (name: string): string =>
    `const double r = ${name}(); printf("%s\\n", isnan(r) ? "nan" : (r == 0.0 ? (signbit(r) ? "-0" : "0") : "number"));`;
  const shapes: { name: string; fn: SemanticFunction; expected: string }[] = [
    { name: "a maximum of a NaN and a number", fn: extremum("max", constant("0.0 / 0.0"), constant("1.0")), expected: "nan\n" },
    { name: "a maximum of a number and a NaN", fn: extremum("max", constant("1.0"), constant("0.0 / 0.0")), expected: "nan\n" },
    { name: "a minimum of a NaN and a number", fn: extremum("min", constant("0.0 / 0.0"), constant("1.0")), expected: "nan\n" },
    { name: "a maximum of a positive and a negative zero", fn: extremum("max", constant("0.0"), constant("-0.0")), expected: "0\n" },
    { name: "a maximum of a negative and a positive zero", fn: extremum("max", constant("-0.0"), constant("0.0")), expected: "0\n" },
    { name: "a minimum of a positive and a negative zero", fn: extremum("min", constant("0.0"), constant("-0.0")), expected: "-0\n" },
    { name: "a minimum of a negative and a positive zero", fn: extremum("min", constant("-0.0"), constant("0.0")), expected: "-0\n" },
    { name: "a maximum of two numbers", fn: extremum("max", constant("1.0"), constant("2.0")), expected: "number\n" },
    { name: "a minimum of two equal numbers", fn: extremum("min", constant("-5.0"), constant("-5.0")), expected: "number\n" },
  ];
  for (const shape of shapes) {
    assert.equal(await lowered(shape.fn, answer), shape.expected, shape.name);
  }
});

test("a whole number is written as the integer it is, above the width of a double", async () => {
  // The runtime's formatter takes a double, and a double holds every i64 only
  // up to 2^53: 9223372036854775807 went out as 9223372036854775808 and a u64
  // above 2^53 lost its last digits. Both the way a value is printed and the
  // way a string interpolates it answer the whole number itself.
  const shapes: { name: string; type: SemanticType; argument: string; written: string }[] = [
    { name: "the largest i64", type: { kind: "primitive", name: "i64" }, argument: "9223372036854775807LL", written: "9223372036854775807" },
    { name: "the smallest i64", type: { kind: "primitive", name: "i64" }, argument: "-9223372036854775807LL - 1", written: "-9223372036854775808" },
    { name: "the largest u64", type: { kind: "primitive", name: "u64" }, argument: "18446744073709551615ULL", written: "18446744073709551615" },
    { name: "a usize past a double", type: { kind: "primitive", name: "usize" }, argument: "9007199254740993ULL", written: "9007199254740993" },
    { name: "the smallest i32", type: { kind: "primitive", name: "i32" }, argument: "-2147483647 - 1", written: "-2147483648" },
  ];
  for (const shape of shapes) {
    const parameter: SemanticSlot = { kind: "value", name: "n", mutable: false, type: shape.type };
    const read: SemanticValue = { k: "local", type: shape.type, name: "n" };
    const printed = await lowered(
      subject(VOID, runs([{ k: "printNumber", value: read, line: 1, bigint: false }]), [parameter]),
      (name) => `${name}(${shape.argument});`,
    );
    assert.equal(printed.trimEnd(), shape.written, shape.name);

    const interpolated = await lowered(
      subject(TEXT, handsBack(joined(literal("v="), { k: "toText", digits: null, type: TEXT, of: read })), [parameter]),
      (name) => `printf("%s\\n", ${name}(${shape.argument}));`,
    );
    assert.equal(interpolated.trimEnd(), `v=${shape.written}`, shape.name);
  }
});

test("a constant states the type it is written at, and a text one is a string", async () => {
  // The literal writer only quotes a float and hands every other text back as
  // it was given, so a constant written at the text type came out as a bare
  // identifier: `return hello;` is a C the compiler turns away, and the
  // candidate's object is never built.
  const stdout = await lowered(
    subject(TEXT, handsBack({ k: "const", type: TEXT, text: 'hi "there"\n' })),
    (name) => `printf("%s", ${name}());`,
  );
  assert.equal(stdout, 'hi "there"\n');
});

test("a power is a floating value, whatever the operands are", async () => {
  // `pow` takes and hands back a double, so a power written as a whole number
  // is a truncation: `2 ** 40` is 1099511627776 and a 32 bit answer holds
  // something else entirely. The resolver gives it a double, whatever the two
  // sides are, and IR that says otherwise is refused before a backend reads it.
  const I32: SemanticType = { kind: "primitive", name: "i32" };
  const power = (type: SemanticType): SemanticValue => ({
    k: "arith",
    type,
    op: "pow",
    left: { k: "const", type, text: "2" },
    right: { k: "const", type, text: "10" },
  });
  const whole: SemanticValue = { k: "arith", type: I32, op: "pow", left: { k: "const", type: I32, text: "2" }, right: { k: "const", type: I32, text: "10" } };
  assert.deepEqual(semanticFunctionProblems(subject(I32, handsBack(whole))), [
    "subject: entry: pow of a i32 and a i32 is a i32, which is not a floating value",
  ]);
  assert.deepEqual(semanticFunctionProblems(subject(F64, handsBack(power(F64)))), []);
});

test("layout name checks are stable when a shared table is validated again", () => {
  const objects: Record<string, ObjectLayout> = {
    Bad: { name: "not-valid", fields: [], size: 1, align: 1 },
  };
  const entry: SemanticBlock = { id: "entry", releases: [], statements: [], terminator: { k: "return", value: null } };
  const fn = subject(VOID, entry, [], objects);
  const first = semanticFunctionProblems(fn);
  const second = semanticFunctionProblems(fn);
  assert.deepEqual(second, first, "the cached table answers the same problems");
  assert.equal(first.filter((problem) => problem.includes('"not-valid" is not a plain identifier')).length, 1);
});


test("promise settle builtins use current executor calls and retain stored-IR names", () => {
  for (const callee of [PROMISE_RESOLVE, "resolve", "__promise_resolve"]) {
    const c = generateFunctionC(subject(VOID, runs([{ k: "call", line: 1, call: called(callee, [number("3")], { kind: "ref", of: null }).call }])));
    assert.match(c, /blaze_promise_resolve_current\(/);
    assert.doesNotMatch(c, /blaze_promise_settled_number\(/);
  }
  for (const callee of [PROMISE_REJECT, "reject", "__promise_reject"]) {
    const c = generateFunctionC(subject(VOID, runs([{ k: "call", line: 1, call: called(callee, [literal("bad")], { kind: "ref", of: null }).call }])));
    assert.match(c, /blaze_promise_reject\(blaze_current_promise,/);
  }
  const stored = generateFunctionC(subject({ kind: "ref", of: null }, handsBack(called("Promise.settle", [number("3")], { kind: "ref", of: null }))));
  assert.match(stored, /blaze_promise_settled_number\(/);
});

test("a named promise executor uses its lifted signature, captures and link symbol", async () => {
  const ANY: SemanticType = { kind: "ref", of: null };
  const VALUES: SemanticType = { kind: "array", of: F64, length: null };
  const signature: FunctionSignature = {
    name: "lifted", symbol: "rename",
    params: [{ name: "values", type: "f64*" }, { name: "extra", type: "f64" }],
    returns: "void",
  };
  const executor = {
    k: "functionRef", type: VOID, name: "source_name", symbol: "rename",
    captures: [{ name: "values", type: VALUES }, { name: "extra", type: F64 }],
    signature,
  } as SemanticValue;
  const made = called("Promise", [executor], ANY, true, {
    name: "Promise", symbol: "Promise", params: [{ name: "executor", type: "ref<any>" }], returns: "ref<any>",
  });
  const fn = subject(ANY, handsBack(made), [
    { kind: "value", name: "values", mutable: false, type: VALUES },
    { kind: "value", name: "extra", mutable: false, type: F64 },
  ]);
  const c = generateFunctionC(fn);
  assert.match(c, new RegExp(`${cSymbolName("rename")}\\(`));
  assert.doesNotMatch(c, /source_name\(/);
  const stdout = await lowered(
    fn,
    (name) => `blaze_rt_initialize(); double values[2] = {2, 3}; double promise = ${name}(values, 2, 4); printf("%g\\n", blaze_promise_await(blaze_value_from_dynamic(promise)));`,
    [
      '#include "blaze_rt.h"',
      `void ${cSymbolName("rename")}(double* values, size_t length, double extra);`,
      `void ${cSymbolName("rename")}(double* values, size_t length, double extra) { blaze_promise_resolve_current(values[0] + values[1] + extra); }`,
    ].join("\n"),
  );
  assert.equal(stdout, "9\n");
});

/* -------------------------------------------------------------------------- */
/* A wide number a function computes and the text it is written as             */
/* -------------------------------------------------------------------------- */

const U256: SemanticType = { kind: "primitive", name: "u256" };
const U64C: SemanticType = { kind: "primitive", name: "u64" };
const I64C: SemanticType = { kind: "primitive", name: "i64" };
const WIDE_PRIME = 115792089237316195423570985008687907853269984665640564039457584007908834671663n;

/** A wide number built from its four limbs. */
function wideOf(value: bigint): SemanticValue {
  const args: SemanticValue[] = [];
  for (let at = 0; at < 4; at += 1) {
    args.push({ k: "const", type: U64C, text: ((value >> BigInt(at * 64)) & 0xffffffffffffffffn).toString() });
  }
  return {
    k: "call", type: U256,
    call: {
      callee: "u256_from_u64x4", builtin: true,
      signature: { name: "u256_from_u64x4", symbol: "u256_from_u64x4", params: [{ name: "l0", type: "u64" }, { name: "l1", type: "u64" }, { name: "l2", type: "u64" }, { name: "l3", type: "u64" }], returns: "u256" },
      args, argTypes: [U64C, U64C, U64C, U64C], returns: U256,
      effects: [], ownership: "none", retain: false,
    },
  };
}

/** A call of one of the modular kernels. */
function modularCall(callee: string, left: SemanticValue, right: SemanticValue, mod: SemanticValue): SemanticValue {
  return {
    k: "call", type: U256,
    call: {
      callee, builtin: true,
      signature: { name: callee, symbol: callee, params: [{ name: "left", type: "u256" }, { name: "right", type: "u256" }, { name: "mod", type: "u256" }], returns: "u256" },
      args: [left, right, mod], argTypes: [U256, U256, U256], returns: U256,
      effects: [], ownership: "none", retain: false,
    },
  };
}

/** Reading the low limb of a wide number, as a narrow use does. */
function lowOf(value: SemanticValue): SemanticValue {
  return {
    k: "call", type: I64C,
    call: {
      callee: "u256_low", builtin: true,
      signature: { name: "u256_low", symbol: "u256_low", params: [{ name: "value", type: "u256" }], returns: "i64" },
      args: [value], argTypes: [U256], returns: I64C,
      effects: [], ownership: "none", retain: false,
    },
  };
}

test("the low limb of a wide number is the machine word a narrow use reads", async () => {
  // The frontend narrows a wide value to its low limb where a machine-word
  // field or a bitwise complement takes it. The C backend has to write that
  // read too: it is the limb of the four the runtime laid out, not a double.
  const wide = 0xfedcba9876543210_0123456789abcdefn;
  const fn = subject(I64C, handsBack(lowOf(wideOf(wide))));
  const driver = (name: string): string =>
    `printf("%lld", (long long)${name}());`;
  assert.equal(await lowered(fn, driver), "81985529216486895");
  assert.match(generateFunctionC(fn), /limbs\[0\]/);
});

test("a wide value narrows through the runtime at a narrow return", async () => {
  // A field or return can read the four-limb value as one machine word. C cannot
  // cast the aggregate itself, so the backend binds it and calls the runtime's
  // narrowing helper before the final width conversion.
  const wide = 0x0123456789abcdefn;
  const fn = subject(I64C, handsBack(wideOf(wide)));
  assert.equal(await lowered(fn, (name) => `printf("%lld", (long long)${name}());`), "81985529216486895");
  assert.match(generateFunctionC(fn), /blaze_rt_u256_to_u64/);
});

test("a product reduced modulo a wide prime is the kernel the runtime answers", async () => {
  // C has no arithmetic over four limbs, so the modular multiply is the kernel:
  // the operands are bound to names first, because an operand may be a call and
  // one written into the argument list would run once per mention. The answer
  // is checked against the same product done in arbitrary precision.
  const left = 0x0123456789abcdef_fedcba9876543210n;
  const right = 0xfedcba9876543210_0123456789abcdefn;
  const fn = subject(U256, handsBack(modularCall("u256_mul_mod", wideOf(left), wideOf(right), wideOf(WIDE_PRIME))));
  const driver = (name: string): string =>
    `blaze_u256 answer = ${name}(); printf("%llx,%llx,%llx,%llx", (unsigned long long)answer.limbs[3], (unsigned long long)answer.limbs[2], (unsigned long long)answer.limbs[1], (unsigned long long)answer.limbs[0]);`;
  const product = (left * right) % WIDE_PRIME;
  const limbs: string[] = [];
  for (let at = 3; at >= 0; at -= 1) limbs.push(((product >> BigInt(at * 64)) & 0xffffffffffffffffn).toString(16));
  assert.equal(await lowered(fn, driver), limbs.join(","));
  assert.match(generateFunctionC(fn), /blaze_rt_u256_mul_mod/);
});

test("a modular inverse is the kernel the runtime answers", async () => {
  // The inversion is the binary extended Euclidean algorithm in the kernel,
  // which is the same inverse the source's division-based one computes where
  // the value has one. The answer is checked by multiplying it back into the
  // value over the whole numbers: an inverse that is not one is caught even
  // when it is another residue of the same modulus.
  const value = 0x0123456789abcdef_fedcba9876543210_fedcba9876543210_0123456789abcdefn % WIDE_PRIME;
  const inverse = (() => {
    let [a, b] = [value, WIDE_PRIME];
    let [x, y] = [1n, 0n];
    while (b !== 0n) {
      const q = a / b;
      [a, b] = [b, a - q * b];
      [x, y] = [y, x - q * y];
    }
    return ((x % WIDE_PRIME) + WIDE_PRIME) % WIDE_PRIME;
  })();
  const call: SemanticValue = {
    k: "call", type: U256,
    call: {
      callee: "u256_invert_mod", builtin: true,
      signature: { name: "u256_invert_mod", symbol: "u256_invert_mod", params: [{ name: "value", type: "u256" }, { name: "mod", type: "u256" }], returns: "u256" },
      args: [wideOf(value), wideOf(WIDE_PRIME)], argTypes: [U256, U256], returns: U256,
      effects: [], ownership: "none", retain: false,
    },
  };
  const fn = subject(U256, handsBack(call));
  const driver = (name: string): string =>
    `blaze_u256 answer = ${name}(); printf("%llx,%llx,%llx,%llx", (unsigned long long)answer.limbs[3], (unsigned long long)answer.limbs[2], (unsigned long long)answer.limbs[1], (unsigned long long)answer.limbs[0]);`;
  const limbs: string[] = [];
  for (let at = 3; at >= 0; at -= 1) limbs.push(((inverse >> BigInt(at * 64)) & 0xffffffffffffffffn).toString(16));
  assert.equal(await lowered(fn, driver), limbs.join(","));
  assert.match(generateFunctionC(fn), /blaze_rt_u256_invert_mod/);
  assert.equal((value * inverse) % WIDE_PRIME, 1n, "the inverse the test expects is one");
});

test("a number written in base sixteen is written at the radix the source asked for", async () => {
  // A double is exact in a power of two, so the runtime writes the bits it
  // has, sign and point included. The answer is `ff`, not `255`.
  const fn = subject(TEXT, handsBack({
    k: "text", type: TEXT,
    parts: [{ k: "value", of: { k: "toText", type: TEXT, of: { k: "const", type: F64, text: "255" }, digits: -1 } }],
  }));
  assert.match(generateFunctionC(fn), /blaze_rt_format_number_radix\([^,]+, 16u/);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}());`), "ff\n");
});

test("a negative whole number in base sixteen carries its minus", async () => {
  // Widening a narrow signed number into four limbs sign-extends it, and the
  // signed formatter writes the magnitude with a leading minus rather than the
  // two's complement limbs the value is held as.
  const fn = subject(TEXT, handsBack({
    k: "text", type: TEXT,
    parts: [{ k: "value", of: { k: "toText", type: TEXT, of: { k: "const", type: { kind: "primitive", name: "i64" }, text: "-255" }, digits: -1 } }],
  }));
  assert.match(generateFunctionC(fn), /blaze_rt_format_i256_radix\(&[^,]+, 16u/);
  assert.equal(await lowered(fn, (name) => `printf("%s\\n", ${name}());`), "-ff\n");
});

test("a bigint literal is written as the digits of the number, not with its n", () => {
  // The source writes a bigint with the `n` that says it is one, and `n` is not
  // a suffix C knows: a literal in an expression came out as `256nLL`.
  assert.equal(cLiteral("256n", "i64"), "256LL");
  assert.equal(cLiteral("256", "i64"), "256LL");
  assert.equal(cLiteral("-4n", "i64"), "-4LL");
});
