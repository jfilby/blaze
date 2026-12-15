/**
 * What the machine code the compiler lowers a function's IR into computes.
 *
 * A `machine` build is this file and nothing else: the model wrote the IR, and
 * the instructions below are what a processor runs. These lower hand-written IR,
 * link it against a driver, a callee that counts how many times it was called
 * and the runtime, and run it, so a lowering that does not assemble, that runs
 * a value twice, or that answers something other than what the IR states fails
 * here rather than in a candidate's verification.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertMachineTarget, buildObject, machineRefusal } from "../toolchain/ir-machine.ts";
import { buildStandaloneRuntime } from "../runtime/standalone.ts";
import { cDeclarationType } from "../toolchain/linker.ts";
import { cSymbolName } from "../toolchain/c-names.ts";
import { parseType, symbolOf } from "../semantics/contract.ts";
import { optimizeSemanticFunction } from "../semantics/optimize-ir.ts";
import { run } from "../core/process.ts";
import type { FunctionContract, ObjectLayout, TargetSpec } from "../core/types.ts";
import type { SemanticAssignOp, SemanticBlock, SemanticCall, SemanticFunction, SemanticSlot, SemanticStatement, SemanticType, SemanticValue } from "../core/semantic-ir.ts";
import { scratch } from "./scratch.ts";

const F64: SemanticType = { kind: "primitive", name: "f64" };
const F32: SemanticType = { kind: "primitive", name: "f32" };
const I32: SemanticType = { kind: "primitive", name: "i32" };
const I8: SemanticType = { kind: "primitive", name: "i8" };
const U8: SemanticType = { kind: "primitive", name: "u8" };
const I64: SemanticType = { kind: "primitive", name: "i64" };
const U64: SemanticType = { kind: "primitive", name: "u64" };
const USIZE: SemanticType = { kind: "primitive", name: "usize" };
const BOOL: SemanticType = { kind: "primitive", name: "bool" };
const TEXT: SemanticType = { kind: "text" };
const PTR: SemanticType = { kind: "ptr", of: F64 };
const VOID: SemanticType = { kind: "void" };
const POINT: SemanticType = { kind: "ref", of: null, name: "Point" };

const TARGET: TargetSpec = { arch: "x86_64", os: "linux", abi: "sysv", cpu: "", features: [] };

const POINT_LAYOUT: ObjectLayout = {
  name: "Point",
  size: 16,
  align: 8,
  fields: [
    { name: "x", type: "f64", offset: 0 },
    { name: "y", type: "f64", offset: 8 },
  ],
};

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

/** The contract of a function this file builds by hand, which is all a lowering reads. */
function contracted(fn: SemanticFunction): FunctionContract {
  return {
    version: "1",
    function: {
      name: fn.name,
      symbol: fn.symbol,
      params: fn.params.flatMap((param) => {
      const type = typeTextOf(param);
      const semanticType = param.kind === "value" || param.kind === "object"
        ? param.type
        : param.kind === "buffer" ? { kind: "array" as const, of: param.element, length: param.length }
          : null;
      const isSeq = semanticType !== null && (semanticType.kind === "array" || semanticType.kind === "slice" || semanticType.kind === "ptr" || semanticType.kind === "mask");
      if (isSeq) return [{ name: param.name, type }, { name: `${param.name}_length`, type: "usize" }];
      return [{ name: param.name, type }];
    }),
      returns: typeTextOf({ kind: "value", name: "", mutable: false, type: fn.returns }),
    },
    requires: [],
    ensures: [],
    memory: { reads: [], writes: [], aliasing: [] },
    effects: [],
    numeric: { floatingPoint: "ieee754", rounding: "nearest", fastMath: false },
    optimize: { primary: "balanced" },
    definition: { statements: [], objects: fn.objects, allocates: false, prints: false, readsArgv: false, calls: [] },
  };
}

function typeTextOf(slot: SemanticSlot): string {
  const type = slot.kind === "value" || slot.kind === "object" ? slot.type
    : slot.kind === "text" ? TEXT
      : slot.kind === "buffer" ? { kind: "array" as const, of: slot.element, length: slot.length }
        : F64;
  // The contract type language has no string, and a string is a C string: a
  // pointer to the bytes of one.
  if (type.kind === "text") return "ptr<u8>";
  if (type.kind === "ref") return type.name === undefined ? "ref<any>" : `ref<${type.name}>`;
  // An array reaches a function as a pointer to its first element: the C
  // compiler has no array parameter, and no length arrives with it.
  if (type.kind === "ptr" || type.kind === "slice" || type.kind === "array") return `ptr<${typeTextOf({ kind: "value", name: "", mutable: false, type: type.of })}>`;
  if (type.kind === "primitive") return type.name;
  return "f64";
}

/** A compiler-provided call, with the argument and result types its IR carries. */
function runtimeCall(name: string, args: readonly SemanticValue[], returns: SemanticType, argTypes: readonly SemanticType[] = args.map((arg) => arg.type)): SemanticValue {
  return {
    k: "call",
    type: returns,
    call: {
      callee: name,
      builtin: true,
      signature: {
        name,
        symbol: name,
        params: argTypes.map((type, at) => ({ name: `argument${at}`, type: typeTextOf({ kind: "value", name: "", mutable: false, type }) })),
        returns: typeTextOf({ kind: "value", name: "", mutable: false, type: returns }),
      },
      args: [...args],
      argTypes: [...argTypes],
      returns,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
}

/** A call of this test's own C callee rather than a compiler builtin. */
function foreignCall(name: string, args: readonly SemanticValue[], returns: SemanticType, argTypes: readonly SemanticType[] = args.map((arg) => arg.type)): SemanticValue {
  const value = runtimeCall(name, args, returns, argTypes);
  if (value.k !== "call") throw new Error("a runtime call must be a call");
  return { ...value, call: { ...value.call, builtin: false } };
}

/** A body that hands one value back. */
function handsBack(value: SemanticValue): SemanticBlock {
  return { id: "entry", statements: [], releases: [], terminator: { k: "return", value } };
}

const local = (name: string, type: SemanticType = F64): SemanticValue => ({ k: "local", type, name });
const number = (text: string, type: SemanticType = F64): SemanticValue => ({ k: "const", type, text });
const literal = (text: string): SemanticValue => ({ k: "text", type: TEXT, parts: [{ k: "text", text: text }] });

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

/** A reference to no layout in particular, which is how a callee takes one. */
const ANY_REF: SemanticType = { kind: "ref", of: null };

/**
 * A call of `g`, which takes a reference and answers with the sum of a point's
 * two sides, so a caller that hands over the wrong pointer shows.
 *
 * The parameter is written `ref<any>` while the argument is a name of a type
 * that names its layout: the two are the same word, and the call is the shape a
 * program gets when one function builds what another only reads.
 */
const pointCall = (argument: SemanticValue): SemanticValue => ({
  k: "call",
  type: F64,
  call: {
    callee: "g",
    builtin: false,
    signature: { name: "g", symbol: "g", params: [{ name: "p", type: "ref<any>" }], returns: "f64" },
    args: [argument],
    argTypes: [ANY_REF],
    returns: F64,
    effects: [],
    ownership: "none",
    retain: false,
  },
});

/** A call of the compiler's own, which the C library answers. */
const roundCall = (argument: SemanticValue): SemanticCall => ({
  callee: "Math.round",
  builtin: true,
  signature: { name: "Math.round", symbol: "Math.round", params: [{ name: "v", type: "f64" }], returns: "f64" },
  args: [argument],
  argTypes: [F64],
  returns: F64,
  effects: [],
  ownership: "none",
  retain: false,
});

const floorCall = (argument: SemanticValue): SemanticCall => ({
  callee: "Math.floor",
  builtin: true,
  signature: { name: "Math.floor", symbol: "Math.floor", params: [{ name: "v", type: "f64" }], returns: "f64" },
  args: [argument],
  argTypes: [F64],
  returns: F64,
  effects: [],
  ownership: "none",
  retain: false,
});

/** A call of the compiler's own that this backend has no instruction for. */
const ceilCall = (argument: SemanticValue): SemanticCall => ({
  callee: "Math.ceil",
  builtin: true,
  signature: { name: "Math.ceil", symbol: "Math.ceil", params: [{ name: "v", type: "f64" }], returns: "f64" },
  args: [argument],
  argTypes: [F64],
  returns: F64,
  effects: [],
  ownership: "none",
  retain: false,
});

const NUMBERS: SemanticSlot[] = [
  { kind: "value", name: "v", mutable: false, type: F64 },
  { kind: "value", name: "w", mutable: false, type: F64 },
];

/**
 * Lowers one function, links the object beside a driver and a callee that
 * counts its calls, and answers what the machine code wrote. The callee is a
 * translation unit of its own so the C compiler cannot fold two calls to one
 * into one: the count is what the program did, whatever the C compiler could
 * prove about it.
 */
async function lowered(fn: SemanticFunction, driver: (name: string) => string, target: TargetSpec = TARGET): Promise<string> {
  const directory = await scratch("blaze-machine-");
  const contract = contracted(fn);
  const runtime = await buildStandaloneRuntime(directory);
  await writeFile(
    join(directory, "callee.c"),
    [
      "#include \"blaze_rt.h\"",
      "struct Point { double x; double y; };",
      "int calls = 0;",
      "double f(double v) { calls++; return blaze_rt_to_number(v) + 1.0; }",
      "double order(void) { calls++; return (double)calls; }",
      "double g(double p) { calls++; struct Point* point = blaze_pointer_of_handle(p); return point->x + point->y; }",
      // A function of two wide numbers, which is thirty-two bytes each and no
      // register file's business: the convention hands them over on the stack
      // and answers through a pointer the caller sets aside, which is the shape
      // a program's own wide calls take.
      "blaze_u256 wideAdd(blaze_u256 left, blaze_u256 right) {",
      "  blaze_u256 out;",
      "  for (int limb = 0; limb < 4; limb += 1) out.limbs[limb] = left.limbs[limb] + right.limbs[limb];",
      "  return out;",
      "}",
      // Two arguments in two registers, which is the smallest call whose first
      // argument register is also a register a value can be pinned in.
      "double two(double a, double b) { calls++; return 10.0 * a + b; }",
      // The same call over whole numbers, whose argument registers are the ones
      // a whole number is pinned in.
      "long long mix(long long a, long long b) { calls++; return 10 * a + b; }",
      /* A callee that writes every vector register the convention leaves to the
         caller, which is all sixteen of them: it is what a C library function
         built to that convention does, and what `strstr` did to a value the
         machine backend had pinned in xmm6. */
      "double dirty(double v) {",
      "  calls++;",
      "  __asm__ volatile(",
      '    "pxor %%xmm6, %%xmm6\\n\\tpxor %%xmm7, %%xmm7\\n\\tpxor %%xmm8, %%xmm8\\n\\t"',
      '    "pxor %%xmm9, %%xmm9\\n\\tpxor %%xmm10, %%xmm10\\n\\tpxor %%xmm11, %%xmm11\\n\\t"',
      '    "pxor %%xmm12, %%xmm12\\n\\tpxor %%xmm13, %%xmm13\\n\\tpxor %%xmm14, %%xmm14\\n\\t"',
      '    "pxor %%xmm15, %%xmm15"',
      '    ::: "xmm6", "xmm7", "xmm8", "xmm9", "xmm10", "xmm11", "xmm12", "xmm13", "xmm14", "xmm15");',
      "  return v * 0.0 + 1.0;",
      "}",
      // Nine floats is past the eight the convention has registers for, so a
      // call of this one is the shape where the arguments that run out of
      // registers are written to the stack before the registers are read.
      "double h9(double a, double b, double c, double d, double e,",
      "         double f, double g, double h, double i) {",
      "  calls++; return a + 100 * b + 10000 * c + 1000000 * d + 1e7 * e",
      "       + 1e8 * f + 1e9 * g + 1e10 * h + 1e11 * i;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  const object = join(directory, `${fn.symbol}.o`);
  const built = await buildObject({
    fn,
    contract,
    target,
    callable: new Set(["f", "order", "g", "h9", "two", "mix", "wideAdd", "dirty"]),
    // They are this test's own C, not objects this backend built, so a call to
    // one of them is a call a vector register does not survive.
    foreign: new Set(["f", "order", "g", "h9", "two", "mix", "wideAdd", "dirty"]),
    objectPath: object,
  });
  assert.ok(built.textSizeBytes > 0, "the object carries the code the function is");
  await writeFile(
    join(directory, "driver.c"),
    [
      "#include <stdio.h>",
      "#include <stdbool.h>",
      "#include <stdint.h>",
      "#include <string.h>",
      "#include \"blaze_rt.h\"",
      "extern int calls;",
      "extern double f(double v);",
      "extern double two(double, double);",
      "extern long long mix(long long, long long);",
      "extern double dirty(double);",
      `struct Point { double x; double y; };`,
      "extern double h9(double, double, double, double, double, double, double, double, double);",
      `extern ${cDeclarationType(parseType(typeTextOf({ kind: "value", name: "", mutable: false, type: fn.returns })))} ${symbolOf(contract)}(${contract.function.params
        .map((param) => `${cDeclarationType(parseType(param.type))} ${param.name}`)
        .join(", ")});`,
      `int main(void) { ${driver(symbolOf(contract))} return 0; }`,
      "",
    ].join("\n"),
    "utf8",
  );
  const binary = join(directory, fn.symbol);
  const linked = run(
    "gcc",
    ["-std=c11", "-O2", "-I", directory, join(directory, "driver.c"), join(directory, "callee.c"), object, runtime.objectPath, "-o", binary, "-lm"],
    { timeoutMs: 120_000 },
  );
  assert.equal(linked.code, 0, `the machine code must link:\n${linked.stderr}`);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, `the machine code must run:\n${result.stderr}`);
  return result.stdout;
}

/**
 * The instructions a function is written as, which is what a change to the shape
 * of the code is checked against.
 *
 * The object is the one the backend writes, so what is listed here is what a
 * processor reads. The addresses are the ones the object carries and the calls
 * are the ones the linker is to fill in, so what the listing shows is the
 * sequence of instructions and not where they are.
 */
async function instructions(fn: SemanticFunction, target: TargetSpec = TARGET): Promise<string> {
  const directory = await scratch("blaze-machine-code-");
  const object = join(directory, `${fn.symbol}.o`);
  await buildObject({
    fn,
    contract: contracted(fn),
    target,
    callable: new Set(["f", "g", "h9", "two", "mix", "wideAdd"]),
    objectPath: object,
  });
  const listed = run("objdump", ["-d", "--no-show-raw-insn", object], { timeoutMs: 60_000 });
  assert.equal(listed.code, 0, `the object must be readable:\n${listed.stderr}`);
  return listed.stdout;
}

test("the machine code asks the host the size of a file and the kind of a path", async () => {
  // The two services a stat is built from: the bytes a file holds and what the
  // path names. The path is a text the IR carries, and the runtime answers.
  const directory = await scratch("blaze-machine-stat-");
  const path = join(directory, "data.txt");
  await writeFile(path, "hello");
  const ask = (callee: string): SemanticFunction =>
    subject(
      F64,
      handsBack({
        k: "call",
        type: F64,
        call: {
          callee,
          builtin: true,
          signature: { name: callee, symbol: callee, params: [{ name: "path", type: "ptr<u8>" }], returns: "f64" },
          args: [literal(path)],
          argTypes: [TEXT],
          returns: F64,
          effects: [],
          ownership: "none",
          retain: false,
        },
      }),
    );
  const size = await lowered(ask("fileSize"), (name) => `printf("%.17g", ${name}());`);
  assert.equal(size, "5");
  const kind = await lowered(ask("pathKind"), (name) => `printf("%.17g", ${name}());`);
  assert.equal(kind, "1", "the path names a file");
});

test("the machine code asks the host to list a directory", async () => {
  // The entries are the JSON the runtime writes, sorted by name, each with the
  // kind one for a file and two for a directory.
  const directory = await scratch("blaze-machine-dir-");
  await writeFile(join(directory, "a.txt"), "x");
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
  assert.equal(printed, `[{"name":"a.txt","kind":1},{"name":"sub","kind":2}]`);
});

test("the machine code runs a command and reads its streams", async () => {
  const fn = subject(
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
        args: [literal("printf hello"), literal(""), { k: "const", type: F64, text: "0" }, literal("")],
        argTypes: [TEXT, TEXT, F64, TEXT],
        returns: TEXT,
        effects: [],
        ownership: "none",
        retain: false,
      },
    }),
  );
  const printed = await lowered(fn, (name) => `printf("%s", ${name}());`);
  assert.match(printed, /"code":0/);
  assert.match(printed, /"stdout":"hello"/);
});

test("a value the IR calls is run once, whichever form writes it down", async () => {
  // Each of these hands an answer back from a call, and a lowering that reads
  // the value once as the side that decides and once as the answer runs the
  // callee twice.
  const shapes: { name: string; value: SemanticValue; returns: SemanticType }[] = [
    {
      name: "an interpolated part",
      returns: TEXT,
      value: { k: "text", type: TEXT, parts: [{ k: "text", text: "n=" }, { k: "value", of: counted() }] },
    },
    {
      name: "an arm that decides",
      returns: F64,
      value: {
        k: "logical",
        type: F64,
        op: "and",
        left: counted(),
        right: number("1"),
      },
    },
    {
      name: "a condition",
      returns: F64,
      value: { k: "select", type: F64, condition: { k: "compare", type: BOOL, op: "gt", operand: F64, left: counted(), right: number("0") }, then: number("1"), otherwise: number("0") },
    },
    {
      name: "a side of a sum",
      returns: F64,
      value: { k: "arith", type: F64, op: "mul", left: counted(), right: number("2") },
    },
  ];
  for (const shape of shapes) {
    const fn = subject(shape.returns, handsBack(shape.value), [{ kind: "value", name: "v", mutable: false, type: F64 }]);
    // The result is bound first: a C compiler may read the counter before it
    // makes the call, and what is being asked is how many times it ran.
    const returned = cDeclarationType(parseType(typeTextOf({ kind: "value", name: "", mutable: false, type: shape.returns })));
    const format = shape.returns === TEXT ? "%s" : "%.17g";
    const printed = await lowered(fn, (name) => `{ ${returned} r = ${name}(3.0); printf("${format}|%d", r, calls); }`);
    assert.equal(printed.endsWith("|1"), true, `${shape.name} ran the callee once:\n${printed}`);
  }
});

test("a call takes every argument where the convention puts it", async () => {
  // An argument the lowering has just evaluated is left in the accumulator
  // rather than written to a slot and read back, which is a store and a load
  // for a value that never moved. That is only true of the last argument, and
  // only while no argument has run out of registers: the ones that have are
  // written to the stack before the registers are read, and writing them goes
  // through the very register the value is in. These two are the two sides of
  // that: nine floats run out of registers and one does not.
  const call = (name: string, args: readonly SemanticValue[]): SemanticValue => ({
    k: "call",
    type: F64,
    call: {
      callee: name,
      builtin: false,
      signature: {
        name,
        symbol: name,
        params: args.map((_, index) => ({ name: `a${String(index)}`, type: "f64" })),
        returns: "f64",
      },
      args: [...args],
      argTypes: args.map(() => F64),
      returns: F64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  });
  // 1 + 100*2 + 10000*3 + ... + 1e11*9, which a double holds exactly.
  const expected = "987654030201";
  const spills = subject(F64, handsBack(call("h9", [...Array.from({ length: 8 }, (_, at) => number(String(at + 1))), { k: "arith", type: F64, op: "add", left: local("v"), right: number("0") }])), [
    { kind: "value", name: "v", mutable: false, type: F64 },
  ]);
  // The result is bound before the counter is read: a C compiler may read the
  // second argument of a printf before it makes the call in the first.
  const callAndCount = (name: string): string => `{ double r = ${name}(9.0); printf("%.17g|%d", r, calls); }`;
  assert.equal(await lowered(spills, callAndCount), `${expected}|1`, "nine arguments, the last on the stack");
  // A call with registers to spare: the last argument is the one the driver
  // passes, and it is left where it lands rather than written down.
  const spare = subject(F64, handsBack(call("f", [{ k: "arith", type: F64, op: "add", left: local("v"), right: number("1") }])), [
    { kind: "value", name: "v", mutable: false, type: F64 },
  ]);
  assert.equal(await lowered(spare, callAndCount), "11|1", "one argument, left in the accumulator");
});

test("an argument left where it is read out of the accumulator, not out of the slot it is named by", async () => {
  // A function whose float arithmetic is inside a loop lends the values of its
  // expressions the spare callee-saved vector registers, and a slot it binds for
  // itself may be given one. The last argument of a call is left in the
  // accumulator rather than written down, and the slot it is named by is bound
  // all the same — so the slot carries a register nothing ever wrote the argument
  // into, and reading the argument out of *that* hands the callee whatever the
  // last use of the register left there. `sum` over `f(a[i])` answered 18 where
  // the program answers 58: `f` was called with a stale register instead of the
  // element the loop had just read.
  const body: SemanticBlock = {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              {
                k: "set",
                name: "total",
                op: "=",
                line: 4,
                value: {
                  k: "arith",
                  type: F64,
                  op: "add",
                  left: local("total"),
                  right: {
                    k: "call",
                    type: F64,
                    call: {
                      callee: "f",
                      builtin: false,
                      signature: { name: "f", symbol: "f", params: [{ name: "v", type: "f64" }], returns: "f64" },
                      args: [{ k: "element", type: F64, of: local("a", ARRAY_OF_F64), index: local("i") }],
                      argTypes: [F64],
                      returns: F64,
                      effects: [],
                      ownership: "none",
                      retain: false,
                    },
                  },
                },
              },
            ],
          },
        },
      },
    ],
  };
  const fn = subject(F64, body, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: F64 },
  ]);
  // (2+1) + (5+1) + (7+1) + (9+1)
  assert.equal(await lowered(fn, (name) => `double v[4] = {2, 5, 7, 9}; printf("%.17g", ${name}(v, 4, 4));`), "27");
});

test("a value kept in a vector register survives a call into code this backend did not build", async () => {
  // This target is System V AMD64, where no vector register is preserved by a
  // call: the C library and the runtime are built to that convention, and every
  // one of `xmm0` to `xmm15` is the caller's to save. A name the allocator keeps
  // in `xmm6` to `xmm15` because it is live across a call is written down before
  // a call that leaves this object and read back after it. Without that, `dirty`
  // — which writes every register the convention leaves to the caller — takes
  // the running total with it, which is what `strstr` did to a value pinned
  // across `text.indexOf`: `if (text.includes("xx")) n += 1;` followed by a
  // second guard answered NaN for `n`.
  const body: SemanticBlock = {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              {
                k: "set",
                name: "total",
                op: "=",
                line: 4,
                value: {
                  k: "arith",
                  type: F64,
                  op: "add",
                  left: local("total"),
                  right: {
                    k: "call",
                    type: F64,
                    call: {
                      callee: "dirty",
                      builtin: false,
                      signature: { name: "dirty", symbol: "dirty", params: [{ name: "v", type: "f64" }], returns: "f64" },
                      args: [local("i")],
                      argTypes: [F64],
                      returns: F64,
                      effects: [],
                      ownership: "none",
                      retain: false,
                    },
                  },
                },
              },
            ],
          },
        },
      },
    ],
  };
  const fn = subject(F64, body, [{ kind: "value", name: "n", mutable: false, type: F64 }]);
  // Four turns, each adding the one `dirty` answers.
  assert.equal(await lowered(fn, (name) => `printf("%.17g", ${name}(4.0));`), "4");
});

test("an element the instruction carries is read before the other side's call writes its registers", async () => {
  // An address built to be the instruction's own memory operand is built *before*
  // the other side is written, because the other side is what the instruction is
  // combined with — so the index in that address has to outlive whatever the
  // other side does. An index in a register the convention preserves does; one
  // in a register it does not (the six the argument registers are) is written by
  // the call the other side makes, and the element is then read at an address
  // built from whatever the callee left there. An index in the frame was already
  // refused for exactly this, because it is read into the same scratch; this is
  // the whole name beside a call, and either way the answer is the same: the
  // element is read into a slot of its own and combined after the call.
  const body: SemanticBlock = {
    id: "entry",
    releases: [],
    statements: [],
    terminator: {
      k: "return",
      value: {
        k: "arith",
        type: F64,
        op: "add",
        left: { k: "element", type: F64, of: local("a", ARRAY_OF_F64), index: local("i", USIZE) },
        right: {
          k: "call",
          type: F64,
          call: {
            callee: "f",
            builtin: false,
            signature: { name: "f", symbol: "f", params: [{ name: "v", type: "f64" }], returns: "f64" },
            args: [number("1")],
            argTypes: [F64],
            returns: F64,
            effects: [],
            ownership: "none",
            retain: false,
          },
        },
      },
    },
  };
  const fn = subject(F64, body, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "i", mutable: false, type: USIZE },
  ]);
  // `a[2]` is 7 and `f(1)` is 2.
  assert.equal(await lowered(fn, (name) => `double v[4] = {2, 5, 7, 9}; printf("%.17g", ${name}(v, 4, 2UL));`), "9");
});

test("an argument the build gave a register of its own is read before that register is written", async () => {
  // A value the census weighs as worth a register is kept in one, and the
  // register it is kept in is very often one the call it is an argument of is
  // taken in: `rdi` is both the first argument register and the first register
  // a whole number no call reaches is given. So filling the argument registers
  // in the order the arguments are in takes the value out from under the
  // argument behind it, and `mix(7, v)` with `v` in `rdi` handed the callee
  // `mix(7, 7)`. That is what the secp256k1 benchmark's `pAdd` did: `bx` is in
  // `rdi`, `fCopy(t1, bx)` passed `t1` twice, and every value the point
  // addition built from `t1` came out as a zero.
  //
  // The two shapes are the two ways the registers can want each other. The
  // first is one direction, which is a matter of order: the argument read out
  // of `rdi` goes first. The second is a swap — `mix(w, v)` with `v` in `rdi`
  // and `w` in `rsi` reads `rsi` into `rdi` and `rdi` into `rsi`, and no order
  // satisfies both, so one value is put in the frame first.
  const call = (symbol: string, args: readonly SemanticValue[]): SemanticValue => ({
    k: "call",
    type: I64,
    call: {
      callee: symbol,
      builtin: false,
      signature: {
        name: symbol,
        symbol,
        params: args.map((_, index) => ({ name: `a${String(index)}`, type: "i64" })),
        returns: "i64",
      },
      args: [...args],
      argTypes: args.map(() => I64),
      returns: I64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  });
  const params: SemanticSlot[] = [
    { kind: "value", name: "v", mutable: false, type: I64 },
    { kind: "value", name: "w", mutable: false, type: I64 },
  ];
  // Both parameters are read six times over, which is what the census weighs
  // as worth a register of its own. `v` arrives in `rdi` and `w` in `rsi`, and
  // each is given its own arrival register because it is where its value
  // already is.
  const summed = (name: string): SemanticValue =>
    Array.from({ length: 6 }, () => local(name, I64)).reduce((left, right) => ({ k: "arith", type: I64, op: "add", left, right }));
  const answers = (args: readonly SemanticValue[]): SemanticFunction => subject(I64, handsBack(call("mix", args)), params);
  // `mix(v + v + v + v + v + v, v)` with `v` at 3: the first argument is
  // written into the register the second is read out of.
  // `10 * 18 + 3`: an ordering that wrote the first argument before it read the
  // second handed the callee `mix(18, 18)` and answered `198`.
  assert.equal(
    await lowered(answers([summed("v"), local("v", I64)]), (name) => `printf("%lld", ${name}(3, 0));`),
    "183",
    "the argument read out of a register the first argument is taken in",
  );
  // `mix(v, w)`, which is the swap: neither register can be written before the
  // other has been read out of it.
  assert.equal(
    await lowered(answers([local("v", I64), local("w", I64)]), (name) => `printf("%lld", ${name}(3, 4));`),
    "34",
    "two arguments that want each other's registers",
  );
});

test("a jump past an arm that writes nothing is still written", async () => {
  // A jump that lands where control already is is taken back out rather than
  // written, which is what ends a function whose last block returns. The test
  // is the case where the two are not the same place: the arm between the jump
  // and its label binds a label of its own and then writes nothing at all, so
  // taking the jump out moves the label the arm was bound to and the branch
  // into it lands inside an instruction. `x || 0` is that shape — the arm is a
  // conversion of a float to a float, which is no instruction. An arm that
  // hands back a zero of its own is what makes the two sides differ in what
  // they answer: `||` keeps a true left and `&&` keeps a false one, so at a
  // left of 3 the first answers 3 and the second 0, and at a left of 0 both
  // answer the arm.
  const shapes: { name: string; value: SemanticValue; atThree: string; atZero: string }[] = [
    { name: "an or over a float arm", value: { k: "logical", type: F64, op: "or", left: local("v"), right: number("0") }, atThree: "3", atZero: "0" },
    { name: "an and over a float arm", value: { k: "logical", type: F64, op: "and", left: local("v"), right: number("0") }, atThree: "0", atZero: "0" },
    { name: "a coalesce over a float arm", value: { k: "coalesce", type: F64, left: local("v"), right: number("0") }, atThree: "3", atZero: "0" },
  ];
  for (const shape of shapes) {
    for (const [argument, expected] of [
      ["3", shape.atThree],
      ["0", shape.atZero],
    ] as const) {
      const fn = subject(F64, handsBack(shape.value), [{ kind: "value", name: "v", mutable: false, type: F64 }]);
      const printed = await lowered(fn, (name) => `printf("%g", ${name}(${argument}));`);
      assert.equal(printed, expected, `${shape.name} at ${argument}`);
    }
  }
});

test("a whole number is computed at the width the language promotes it to", async () => {
  const cases: { name: string; type: SemanticType; op: "add" | "sub" | "mul" | "div" | "mod" | "shl" | "shr" | "and" | "or" | "xor"; left: string; right: string; expected: string }[] = [
    { name: "a byte added to a byte wraps at its own width", type: U8, op: "add", left: "200", right: "100", expected: "44" },
    { name: "a byte remainder is a whole number of the promoted width", type: U8, op: "mod", left: "200", right: "100", expected: "0" },
    { name: "a signed byte divides as the number it is", type: I8, op: "div", left: "-7", right: "2", expected: "-3" },
    { name: "an unsigned division reads both sides as unsigned", type: U64, op: "div", left: "-7", right: "2", expected: "9223372036854775804" },
    { name: "a shift moves a whole number at its own width", type: I32, op: "shl", left: "3", right: "4", expected: "48" },
    { name: "a shift right keeps the sign of a signed number", type: I32, op: "shr", left: "-16", right: "2", expected: "-4" },
    { name: "a shift right of an unsigned number is a logical one", type: U64, op: "shr", left: "-16", right: "2", expected: "4611686018427387900" },
    { name: "a remainder of a signed number keeps the sign of the left", type: I64, op: "mod", left: "-7", right: "2", expected: "-1" },
  ];
  for (const entry of cases) {
    const fn = subject(entry.type, handsBack({ k: "arith", type: entry.type, op: entry.op, left: number(entry.left, entry.type), right: number(entry.right, entry.type) }));
    const printed = await lowered(fn, (name) => `printf("%lld", (long long)${name}());`);
    assert.equal(printed, entry.expected, entry.name);
  }
});

test("a minimum and a maximum are the smaller and the larger, numbers and floats alike", async () => {
  // The whole-number form is a `CMOVcc` on the flags a comparison left, which
  // is the arm the branch it replaced chose, chosen without a guess.
  const whole: [string, string][] = [
    ["1", "2"],
    ["2", "1"],
    ["-1", "1"],
    ["1", "-1"],
    ["0", "0"],
    ["-2147483648", "-1"],
    ["2147483647", "-2147483648"],
  ];
  for (const [left, right] of whole) {
    for (const [op, expected] of [
      ["min", Math.min(Number(left), Number(right))],
      ["max", Math.max(Number(left), Number(right))],
    ] as const) {
      const fn = subject(I32, handsBack({ k: "arith", op, type: I32, left: number(left, I32), right: number(right, I32) }));
      assert.equal(await lowered(fn, (name) => `printf("%d", ${name}());`), String(expected), `${left} ${op} ${right}`);
    }
  }
  // A float is not a `MINSD` or a `MAXSD`, and this is why. Those answer with
  // their source whenever the comparison does not hold, and a comparison against
  // a value that is not a number never holds, so whichever way round the pair is
  // encoded the same side comes out: the instruction cannot say which operand
  // was at fault. The language answers both with the right side, and a signed
  // zero is equal to a positive one rather than less than it. An instruction
  // that answers a pair the wrong way is not a faster branch, it is a different
  // program, so the float keeps the branch. The spelling below is the C
  // library's rather than the language's, because this is a driver printing
  // with `%g` and not the runtime's formatter.
  const floats: [string, string, string, string][] = [
    ["1.5", "2.5", "1.5", "2.5"],
    ["2.5", "1.5", "1.5", "2.5"],
    ["-0.0", "0.0", "-0", "0"],
    ["0.0", "-0.0", "-0", "0"],
    ["NaN", "2", "nan", "nan"],
    ["2", "NaN", "nan", "nan"],
  ];
  for (const [left, right, min, max] of floats) {
    const smaller = subject(F64, handsBack({ k: "arith", op: "min", type: F64, left: number(left), right: number(right) }));
    assert.equal(await lowered(smaller, (name) => `printf("%g", ${name}());`), min, `min(${left}, ${right})`);
    const larger = subject(F64, handsBack({ k: "arith", op: "max", type: F64, left: number(left), right: number(right) }));
    assert.equal(await lowered(larger, (name) => `printf("%g", ${name}());`), max, `max(${left}, ${right})`);
  }
});

test("a float is computed at the precision it is written at", async () => {
  const single = subject(F32, handsBack({ k: "arith", type: F32, op: "div", left: number("1", F32), right: number("3", F32) }));
  assert.equal(await lowered(single, (name) => `printf("%.9g", (double)${name}());`), "0.333333343");

  const negated = subject(F64, handsBack({ k: "unary", type: F64, op: "neg", operand: number("0") }));
  assert.equal(await lowered(negated, (name) => `printf("%.17g", ${name}());`), "-0");

  const smallest = subject(F64, handsBack({ k: "arith", type: F64, op: "min", left: number("2.5"), right: number("-1.5") }));
  assert.equal(await lowered(smallest, (name) => `printf("%.17g", ${name}());`), "-1.5");

  // `Math.round` is the one maths builtin that is written out: the C library
  // rounds halves away from zero and the language rounds them up, so a value
  // that rounds to zero from below keeps its sign.
  const rounded = subject(F64, handsBack({ k: "call", type: F64, call: roundCall(number("-0.5")) }));
  assert.equal(await lowered(rounded, (name) => `printf("%.17g", ${name}());`), "-0");
});

test("a double kept in a register is still there after a round is written out", async () => {
  // `Math.round` is written out rather than called, and its sign repair needs a
  // zero and a sign bit in registers of its own. `xmm2` was both that scratch
  // and the first register a double was kept in, and neither the round nor the
  // truth of a double is a call the liveness pass models — so a double kept
  // there was gone the moment either ran.
  const fn = subject(F64, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "scaled", mutable: false, type: F64 }, value: { k: "arith", type: F64, op: "mul", left: local("x", F64), right: number("3.25") }, line: 1 },
      { k: "let", slot: { kind: "value", name: "other", mutable: false, type: F64 }, value: { k: "arith", type: F64, op: "mul", left: local("x", F64), right: number("1.75") }, line: 2 },
      { k: "let", slot: { kind: "value", name: "first", mutable: false, type: F64 }, value: { k: "call", type: F64, call: roundCall({ k: "arith", type: F64, op: "mul", left: local("x", F64), right: number("1.5") }) }, line: 3 },
      { k: "let", slot: { kind: "value", name: "second", mutable: false, type: F64 }, value: { k: "call", type: F64, call: roundCall({ k: "arith", type: F64, op: "mul", left: local("x", F64), right: number("2.5") }) }, line: 4 },
    ],
    releases: [],
    terminator: {
      k: "return",
      value: {
        k: "arith", type: F64, op: "add",
        left: { k: "arith", type: F64, op: "add", left: local("scaled", F64), right: local("first", F64) },
        right: { k: "arith", type: F64, op: "add", left: local("other", F64), right: local("second", F64) },
      },
    },
  }, [{ kind: "value", name: "x", mutable: false, type: F64 }]);
  // 3 * 3.25 + round(4.5) + 3 * 1.75 + round(7.5) = 9.75 + 5 + 5.25 + 8.
  assert.equal(await lowered(fn, (name) => `printf("%.17g", ${name}(3));`), "28");
});

test("a loop counts, walks and repeats as many times as the IR states", async () => {
  const counted = subject(F64, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("1", I32),
          to: number("10", I32),
          inclusive: false,
          down: false,
          step: null,
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: local("i", I32), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total") },
  });
  assert.equal(await lowered(counted, (name) => `printf("%.17g", ${name}());`), "45");

  const down = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("5", I32),
          to: number("1", I32),
          inclusive: true,
          down: true,
          step: null,
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: local("i", I32), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  assert.equal(await lowered(down, (name) => `printf("%d", ${name}());`), "15");

  const whileLoop = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "i", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "while",
          condition: { k: "compare", type: BOOL, op: "lt", operand: I32, left: local("i", I32), right: number("5", I32) },
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [{ k: "set", name: "i", op: "+=", value: number("1", I32), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("i", I32) },
  });
  assert.equal(await lowered(whileLoop, (name) => `printf("%d", ${name}());`), "5");

  const walk = subject(F64, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "each",
          index: "i",
          element: "element",
          elementType: F64,
          of: "a",
          length: local("n", USIZE),
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: local("element"), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total") },
  }, [
    { kind: "value", name: "a", mutable: false, type: { kind: "slice", of: F64 } },
    { kind: "value", name: "n", mutable: false, type: USIZE },
  ]);
  const walked = await lowered(
    walk,
    (name) => `double v[3] = {1.5, 2.5, 4.0}; printf("%.17g", ${name}(v, 3, 3));`,
  );
  assert.equal(walked, "8");
});


test("a loop with a step written out runs its counter the right number of times", async () => {
  // The loops above step by one, which is a different shape from a step the
  // program wrote: the counter is then read from the frame, stepped and
  // written back, and reading it once before that read nothing. This is the
  // shape a loop over an array has, and the counter is what both turn on.
  const stepped = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("0", I32),
          to: number("10", I32),
          inclusive: false,
          down: false,
          step: number("3", I32),
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: local("i", I32), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  // 0, 3, 6 and 9: the counter steps by three and stops at the bound.
  assert.equal(await lowered(stepped, (name) => `printf("%d", ${name}());`), "18");

  // The same loop counting the other way, so a written-out step is walked in
  // both directions rather than only the one the loops above happen to use.
  const down = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("10", I32),
          to: number("0", I32),
          inclusive: false,
          down: true,
          // The step is the signed amount the index moves by, so a loop that
          // counts down carries a negative one: that is what `i -= 3` resolves
          // to, and it is added like any other step.
          step: number("-3", I32),
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: local("i", I32), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  // 10, 7, 4 and 1.
  assert.equal(await lowered(down, (name) => `printf("%d", ${name}());`), "22");
});

test("a loop written on a negated comparison runs the turns the test holds for", async () => {
  // A loop condition is a value, and a `!` over a comparison used to be
  // answered by widening the comparison into a number and testing that number
  // against a flag the widening move had left alone. A loop on `!(n <= 0)` —
  // which is the loop `semantics/recursion.ts` writes for a tail recursion —
  // then left on the first turn whatever the flags happened to say. The branch
  // is now made on the opposite comparison, which is the same question asked
  // of the flags the comparison already left.
  const loopOn = (op: "lt" | "le" | "gt" | "ge" | "eq" | "ne", to: string): SemanticFunction =>
    subject(
      I32,
      {
        id: "entry",
        statements: [
          { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
          {
            k: "loop",
            line: 2,
            loop: {
              kind: "while",
              condition: {
                k: "unary",
                type: BOOL,
                op: "not",
                operand: { k: "compare", type: BOOL, op, operand: I32, left: local("i", I32), right: number(to, I32) },
              },
              header: "head",
              exit: "out",
              body: {
                id: "body",
                releases: [],
                statements: [
                  { k: "set", name: "total", op: "+=", value: local("i", I32), line: 3 },
                  { k: "set", name: "i", op: "=", value: { k: "arith", type: I32, op: "add", left: local("i", I32), right: number("1", I32) }, line: 3 },
                ],
                terminator: { k: "next" },
              },
            },
          },
        ],
        releases: [],
        terminator: { k: "return", value: local("total", I32) },
      },
      [{ kind: "value", name: "i", mutable: true, type: I32 }],
    );

  // Each loop runs while its test is false, so each answer is the sum of the
  // counters the test lets through. The counter only goes up, so each case
  // starts where its own loop ends rather than where it would run forever.
  const runs: { op: "lt" | "le" | "gt" | "ge" | "eq" | "ne"; from: number; expected: number }[] = [
    { op: "lt", from: 1, expected: 0 },
    { op: "le", from: 0, expected: 0 },
    { op: "gt", from: 0, expected: 10 },
    { op: "ge", from: 0, expected: 6 },
    { op: "eq", from: 0, expected: 6 },
    { op: "ne", from: 0, expected: 0 },
  ];
  for (const entry of runs) {
    const printed = await lowered(loopOn(entry.op, "4"), (name) => `printf("%d", ${name}(${entry.from}));`);
    assert.equal(printed, `${entry.expected}`, `while (!(i ${entry.op} 4)) from ${entry.from}`);
  }
});

test("a loop that counts down counts down", async () => {
  // The step is the signed amount the index moves by, so the direction of a
  // written-out step is already in it and it is added like any other. Taking
  // the direction from `down` as well moved a descending index the other way,
  // and a loop like this one never came back.
  const descending = (step: string | null, from: string, to: string, inclusive: boolean): SemanticFunction =>
    subject(I32, {
      id: "entry",
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted",
            variable: "i",
            type: I32,
            from: number(from, I32),
            to: number(to, I32),
            inclusive,
            down: true,
            step: step === null ? null : number(step, I32),
            header: "head",
            exit: "out",
            body: {
              id: "body",
              releases: [],
              statements: [{ k: "set", name: "total", op: "+=", value: local("i", I32), line: 3 }],
              terminator: { k: "next" },
            },
          },
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("total", I32) },
    });
  const sum = async (fn: SemanticFunction): Promise<string> => lowered(fn, (name) => `printf("%d", ${name}());`);

  // 10 down to 1, one turn at a time.
  assert.equal(await sum(descending(null, "10", "0", false)), "55");
  // 10, 7, 4 and 1.
  assert.equal(await sum(descending("-3", "10", "0", false)), "22");
  // 10 down to 0, both ends counted.
  assert.equal(await sum(descending("-1", "10", "0", true)), "55");
});

test("two loops one after another each leave into the block they sit in", async () => {
  // A loop that sits in the entry block leaves for the entry block, so two of
  // them leave for the same id. The label that id names is bound twice, and the
  // second binding is the one every jump resolves to, so the first loop's exit
  // jumps past the second loop to the end of the function and everything after
  // the first loop never runs.
  const twoLoops = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("0", I32),
          to: number("3", I32),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: local("i", I32), line: 2 }],
            terminator: { k: "next" },
          },
        },
      },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("0", I32),
          to: number("4", I32),
          inclusive: false,
          down: false,
          step: null,
          header: "b3",
          exit: "entry",
          body: {
            id: "b4",
            releases: [],
            statements: [{ k: "set", name: "total", op: "+=", value: number("1", I32), line: 3 }],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  // 0 + 1 + 2 from the first loop, then four more from the second.
  assert.equal(await lowered(twoLoops, (name) => `printf("%d", ${name}());`), "7");
});

test("a bound the body writes is read again on the next turn", async () => {
  // `for (let i = 0; i < limit; i++) { ... limit = 9; }` counts to a different
  // bound from the second turn, because the body wrote it. Reading the bound
  // once and holding it for the loop counts to the one it started with.
  const rewrittenBound = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "limit", mutable: true, type: I32 }, value: number("4", I32), line: 1 },
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("0", I32),
          to: local("limit", I32),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            statements: [
              { k: "set", name: "total", op: "+=", value: number("1", I32), line: 3 },
              { k: "set", name: "limit", op: "=", value: number("9", I32), line: 3 },
            ],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  // Nine turns, counting i = 0 through 8.
  assert.equal(await lowered(rewrittenBound, (name) => `printf("%d", ${name}());`), "9");
});

test("a loop leaves for another block, and the names it declared go with it", async () => {
  const fn = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "i", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "while",
          condition: { k: "compare", type: BOOL, op: "lt", operand: I32, left: local("i", I32), right: number("10", I32) },
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [
              { k: "set", name: "i", op: "+=", value: number("1", I32), line: 4 },
              {
                k: "if",
                line: 5,
                condition: { k: "compare", type: BOOL, op: "eq", operand: I32, left: local("i", I32), right: number("4", I32) },
                then: {
                  id: "leave",
                  releases: [],
                  statements: [],
                  terminator: { k: "jump", target: "out", releases: [] },
                },
                otherwise: null,
              },
              { k: "set", name: "total", op: "+=", value: number("2", I32), line: 6 },
            ],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  assert.equal(await lowered(fn, (name) => `printf("%d", ${name}());`), "6");
});

test("a whole number is printed from the integer it is", async () => {
  // Every number went through the runtime's formatter, which takes a double,
  // and a double holds a whole number only up to 2^53. The bigint literal
  // 9007199254740993 came out as 9007199254740992 — a number the program never
  // computed. The C backend already wrote the digits of an integer rather than
  // handing it over; this is the same answer on this backend, and the `n` of a
  // bigint is written after them.
  const printed = subject(VOID, {
    id: "entry",
    statements: [
      { k: "printNumber", line: 1, value: { k: "const", type: I64, text: "9007199254740993" }, bigint: true },
      { k: "printNewline", line: 1 },
      { k: "printNumber", line: 2, value: { k: "const", type: I64, text: "-9007199254740993" }, bigint: true },
      { k: "printNewline", line: 2 },
      { k: "printNumber", line: 3, value: { k: "const", type: I64, text: "9007199254740993" }, bigint: false },
      { k: "printNewline", line: 3 },
      { k: "printNumber", line: 4, value: { k: "const", type: I32, text: "-7" }, bigint: false },
      { k: "printNewline", line: 4 },
    ],
    releases: [],
    terminator: { k: "return", value: null },
  });
  assert.equal(
    await lowered(printed, (name) => `${name}();`),
    "9007199254740993n\n-9007199254740993n\n9007199254740993\n-7\n",
  );
});

test("a string joined to itself in a loop is read out of the frame, not out of a register a call took", async () => {
  // Laying a string out measures each part with `strlen`, and a name the build
  // gave a register of its own — a text local no call reaches, which the
  // liveness the allocator works from is happy to pin to one of the registers
  // a call is written through — is gone once `strlen` has run. The second part
  // of `c = c + c` was read out of `rdi` after the first measure, so the
  // answer depended on what `strlen` left there: under 64 bytes it happened to
  // be the pointer, and over it the call had overwritten the register and the
  // program died in `strlen` on whatever the call returned.
  const body: SemanticBlock = {
    id: "entry",
    statements: [
      { k: "let", line: 1, slot: { kind: "text", name: "c", mutable: true }, value: literal("x") },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "set", line: 3, name: "c", op: "=", value: { k: "arith", type: TEXT, op: "concat", left: local("c", TEXT), right: local("c", TEXT) } },
            ],
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: { k: "length", type: USIZE, of: local("c", TEXT) } },
  };
  const fn = subject(USIZE, body, [{ kind: "value", name: "n", mutable: false, type: F64 }]);
  // A string of 64 bytes is where `strlen` stops leaving the register alone,
  // so the length is what is asked for: 2^6 turns is 64 characters.
  assert.equal(await lowered(fn, (name) => `printf("%zu", ${name}(6));`), "64");
  assert.equal(await lowered(fn, (name) => `printf("%zu", ${name}(3));`), "8");
});

test("text is written, measured, joined and compared by what it says", async () => {
  const printed = subject(VOID, {
    id: "entry",
    statements: [
      { k: "printText", line: 1, value: literal("value ") },
      { k: "printNumber", line: 2, value: local("v"), bigint: false },
      { k: "printNewline", line: 3 },
      { k: "printText", line: 4, value: { k: "text", type: TEXT, parts: [{ k: "text", text: "n=" }, { k: "value", of: local("v") }] } },
      { k: "printNewline", line: 5 },
      { k: "printText", line: 6, value: { k: "toText", digits: null, type: TEXT, of: { k: "nothing", type: PTR } } },
      { k: "printNewline", line: 7 },
    ],
    releases: [],
    terminator: { k: "return", value: null },
  }, [{ kind: "value", name: "v", mutable: false, type: F64 }]);
  // An absent reference is the word the source prints, and an absent string
  // writes nothing at all, which is what the runtime says of a null pointer.
  assert.equal(await lowered(printed, (name) => `${name}(3.5);`), "value 3.5\nn=3.5\nnull\n");

  const length = subject(USIZE, handsBack({ k: "length", type: USIZE, of: { k: "arith", type: TEXT, op: "concat", left: literal("ab"), right: local("v", TEXT) } }), [
    { kind: "text", name: "v", mutable: false },
  ]);
  assert.equal(await lowered(length, (name) => `printf("%zu", ${name}("cde"));`), "5");

  const joined = subject(TEXT, handsBack({ k: "arith", type: TEXT, op: "concat", left: local("v", TEXT), right: literal(" world") }), [
    { kind: "text", name: "v", mutable: false },
  ]);
  assert.equal(await lowered(joined, (name) => `printf("%s", ${name}("hello"));`), "hello world");

  const equal = subject(BOOL, handsBack({ k: "compare", type: BOOL, op: "eq", operand: TEXT, left: literal("same"), right: { k: "arith", type: TEXT, op: "concat", left: literal("sa"), right: literal("me") } }));
  assert.equal(await lowered(equal, (name) => `printf("%d", ${name}());`), "1");

  const absent = subject(BOOL, handsBack({ k: "compare", type: BOOL, op: "ne", operand: TEXT, left: { k: "nothing", type: TEXT }, right: literal("") }));
  assert.equal(await lowered(absent, (name) => `printf("%d", ${name}());`), "1");
});

test("a truth is a truth: an empty string, an absent reference and a zero are all false", async () => {
  const cases: { name: string; value: SemanticValue; expected: string; argument?: string }[] = [
    { name: "an empty string", value: literal(""), expected: "0" },
    { name: "a string with a letter", value: literal("x"), expected: "1" },
    { name: "nothing", value: { k: "nothing", type: PTR }, expected: "0" },
    { name: "a reference", value: local("a", PTR), expected: "1", argument: "(double*)16" },
    { name: "a zero", value: number("0"), expected: "0" },
    { name: "a number that is not zero", value: number("0.5"), expected: "1" },
    // `UCOMISD` raises the parity bit on an operand that is no number, and oring
    // that bit into the answer made every NaN true. `Boolean(NaN)` is false in
    // the language and the C backend already reads it that way, so a NaN that
    // held kept `x || fallback` on the NaN and handed the program the wrong
    // branch — the binarytrees benchmark read `+process.argv[2] || 0` and got
    // the NaN, so every depth after it was a NaN too.
    { name: "a value that is not a number", value: number("NaN"), expected: "0" },
    { name: "a value that is not a number, at the single width", value: number("NaN", F32), expected: "0" },
  ];
  for (const entry of cases) {
    const fn = subject(
      F64,
      handsBack({ k: "select", type: F64, condition: entry.value, then: number("1"), otherwise: number("0") }),
      [{ kind: "value", name: "a", mutable: false, type: PTR }],
    );
    const printed = await lowered(fn, (name) => `printf("%d", (int)${name}(${entry.argument ?? "(double*)0"}, 0));`);
    assert.equal(printed, entry.expected, entry.name);
  }
});

test("a comparison of a value that is not a number is false in every ordered way", async () => {
  // `UCOMISD` sets the carry as well as the zero and the parity flags when
  // either side is not a number, so `setb` and `setbe` both fired on exactly
  // the comparison that has to be false: `NaN < 2` and `NaN <= 2` answered
  // true, and a `while` written on one of them never ended. Every backend and
  // the language agree that a comparison involving a NaN is false.
  const ops: { op: "lt" | "le" | "gt" | "ge" | "eq" | "ne"; expected: number }[] = [
    { op: "lt", expected: 0 },
    { op: "le", expected: 0 },
    { op: "gt", expected: 0 },
    { op: "ge", expected: 0 },
    { op: "eq", expected: 0 },
    { op: "ne", expected: 1 },
  ];
  for (const entry of ops) {
    const against = subject(
      BOOL,
      handsBack({ k: "compare", type: BOOL, op: entry.op, operand: F64, left: number("NaN"), right: local("v") }),
      [{ kind: "value", name: "v", mutable: false, type: F64 }],
    );
    assert.equal(await lowered(against, (name) => `printf("%d", ${name}(2.0));`), `${entry.expected}`, `NaN ${entry.op} 2`);
  }
  // The ordered pairs are unchanged: the parity gate only removes the
  // unordered case, so a comparison of two numbers still answers its own way.
  const ordered: { op: "lt" | "le" | "gt" | "ge"; left: string; right: string; expected: number }[] = [
    { op: "lt", left: "1", right: "2", expected: 1 },
    { op: "lt", left: "2", right: "1", expected: 0 },
    { op: "le", left: "1", right: "1", expected: 1 },
    { op: "gt", left: "2", right: "1", expected: 1 },
    { op: "ge", left: "1", right: "1", expected: 1 },
    { op: "ge", left: "1", right: "2", expected: 0 },
  ];
  for (const entry of ordered) {
    const against = subject(
      BOOL,
      handsBack({ k: "compare", type: BOOL, op: entry.op, operand: F64, left: number(entry.left), right: number(entry.right) }),
    );
    assert.equal(await lowered(against, (name) => `printf("%d", ${name}());`), `${entry.expected}`, `${entry.left} ${entry.op} ${entry.right}`);
  }
});

test("a branch on a comparison of floats is the comparison itself", async () => {
  // The branch form of a comparison answers itself out of the flags, which is
  // where the value form above goes for the answer too. Which of the two
  // conditions above the carry it reads is what says which side the instruction
  // is made out of: `a < b` is `b` above `a` and `a > b` is `a` above `b`, so
  // the right side is the destination of the first and the left side of the
  // second. A side the instruction reads as its own source cannot be its
  // destination, so a comparison of an element the build carries takes the
  // conditions below the carry and the parity bit for two of the four — and the
  // answer must be the same either way, which is what this checks over every
  // relation the language has, including the pair that is in none.
  const relations: { op: "lt" | "le" | "gt" | "ge" | "eq" | "ne"; below: number; above: number; equal: number; unordered: number }[] = [
    { op: "lt", below: 1, above: 0, equal: 0, unordered: 0 },
    { op: "le", below: 1, above: 0, equal: 1, unordered: 0 },
    { op: "gt", below: 0, above: 1, equal: 0, unordered: 0 },
    { op: "ge", below: 0, above: 1, equal: 1, unordered: 0 },
    { op: "eq", below: 0, above: 0, equal: 1, unordered: 0 },
    { op: "ne", below: 1, above: 1, equal: 0, unordered: 1 },
  ];
  // A body that answers 1 when the comparison holds and 0 when it does not, so
  // the branch is the only thing the answer comes from.
  const branching = (condition: SemanticValue): SemanticBlock => ({
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "answer", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "if",
        condition,
        then: { id: "yes", releases: [], statements: [{ k: "set", name: "answer", op: "=", value: number("1", I32), line: 2 }], terminator: { k: "next" } },
        otherwise: null,
        line: 1,
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("answer", I32) },
  });
  for (const relation of relations) {
    const answer = await lowered(
      subject(I32, branching({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: local("v"), right: local("w") }), NUMBERS),
      (name) => `printf("%d", ${name}(1.0, 2.0));`,
    );
    assert.equal(answer, `${relation.below}`, `1 ${relation.op} 2`);
    assert.equal(await lowered(subject(I32, branching({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: local("v"), right: local("w") }), NUMBERS), (name) => `printf("%d", ${name}(2.0, 1.0));`), `${relation.above}`, `2 ${relation.op} 1`);
    assert.equal(await lowered(subject(I32, branching({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: local("v"), right: local("w") }), NUMBERS), (name) => `printf("%d", ${name}(2.0, 2.0));`), `${relation.equal}`, `2 ${relation.op} 2`);
    // The unordered pair answers the same whichever side the instruction is
    // made out of, so this is the case the two conditions above the carry exist
    // for and the one the parity bit is there to keep false.
    const unordered = await lowered(
      subject(I32, branching({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: local("v"), right: local("w") }), NUMBERS),
      (name) => `printf("%d", ${name}(0.0/0.0, 2.0));`,
    );
    assert.equal(unordered, `${relation.unordered}`, `NaN ${relation.op} 2`);
    assert.equal(await lowered(subject(I32, branching({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: local("v"), right: local("w") }), NUMBERS), (name) => `printf("%d", ${name}(2.0, 0.0/0.0));`), `${relation.unordered}`, `2 ${relation.op} NaN`);
    // The opposite of the comparison is the other sense of it, and over a pair
    // that is in no ordered relation it holds both ways round — which is the one
    // case where the sense the branch is written under and the one the language
    // answers could come to disagree.
    const opposite: SemanticBlock = branching({
      k: "unary",
      type: BOOL,
      op: "not",
      operand: { k: "compare", type: BOOL, op: relation.op, operand: F64, left: local("v"), right: local("w") },
    });
    assert.equal(await lowered(subject(I32, opposite, NUMBERS), (name) => `printf("%d", ${name}(1.0, 2.0));`), `${1 - relation.below}`, `!(1 ${relation.op} 2)`);
    assert.equal(await lowered(subject(I32, opposite, NUMBERS), (name) => `printf("%d", ${name}(2.0, 1.0));`), `${1 - relation.above}`, `!(2 ${relation.op} 1)`);
    assert.equal(await lowered(subject(I32, opposite, NUMBERS), (name) => `printf("%d", ${name}(2.0, 2.0));`), `${1 - relation.equal}`, `!(2 ${relation.op} 2)`);
    assert.equal(await lowered(subject(I32, opposite, NUMBERS), (name) => `printf("%d", ${name}(0.0/0.0, 2.0));`), `${1 - relation.unordered}`, `!(NaN ${relation.op} 2)`);
    assert.equal(await lowered(subject(I32, opposite, NUMBERS), (name) => `printf("%d", ${name}(2.0, 0.0/0.0));`), `${1 - relation.unordered}`, `!(2 ${relation.op} NaN)`);
  }
  // The form where one side is read where it lies: the element is the source the
  // instruction reads against, so two of the four ordered comparisons cannot be
  // made out of the side they would need and fall back on the conditions below
  // the carry. The answer is the same either way.
  const elements: SemanticSlot[] = [{ kind: "value", name: "p", mutable: false, type: PTR }];
  for (const relation of relations.filter((one) => one.op !== "eq" && one.op !== "ne")) {
    const op = relation.op as "lt" | "le" | "gt" | "ge";
    const ask = (value: string): Promise<string> => lowered(subject(I32, branching({ k: "compare", type: BOOL, op, operand: F64, left: { k: "element", type: F64, of: local("p", PTR), index: number("0", USIZE) }, right: number("2") }), elements), (name) => `printf("%d", ${name}((double[]){${value}, 0.0}, 2));`);
    assert.equal(await ask("1.0"), `${relation.below}`, `p[0] ${op} 2`);
    assert.equal(await ask("3.0"), `${relation.above}`, `p[0] ${op} 2 the other way`);
    assert.equal(await ask("2.0"), `${relation.equal}`, `p[0] ${op} 2 when equal`);
    assert.equal(await ask("0.0/0.0"), "0", `p[0] ${op} 2 when unordered`);
  }
});

test("a whole number read as a double is converted before the comparison reads it", async () => {
  // A name the build narrowed to a whole number is read back at the width the
  // use asks for, and a use that asks for a double is a conversion the
  // accumulator still owes: the name lies in a general register holding an
  // integer, and `UCOMISD` reads a floating point one. Without the conversion
  // the instruction compared whatever the register beside it held, which is how
  // `if (carry > 0)` over a carry a whole-number loop left answered from
  // something the loop never computed.
  const params: SemanticSlot[] = [{ kind: "value", name: "v", mutable: false, type: I64 }];
  const branching = (condition: SemanticValue): SemanticBlock => ({
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "answer", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "if",
        condition,
        then: { id: "yes", releases: [], statements: [{ k: "set", name: "answer", op: "=", value: number("1", I32), line: 2 }], terminator: { k: "next" } },
        otherwise: null,
        line: 1,
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("answer", I32) },
  });
  const widened = (name: string, type: SemanticType): SemanticValue => local(name, type);
  const relations: { op: "lt" | "le" | "gt" | "ge" | "eq" | "ne"; below: number; above: number; equal: number }[] = [
    { op: "lt", below: 1, above: 0, equal: 0 },
    { op: "le", below: 1, above: 0, equal: 1 },
    { op: "gt", below: 0, above: 1, equal: 0 },
    { op: "ge", below: 0, above: 1, equal: 1 },
    { op: "eq", below: 0, above: 0, equal: 1 },
    { op: "ne", below: 1, above: 1, equal: 0 },
  ];
  for (const relation of relations) {
    // The read is the one the IR keeps: the slot holds a whole number and the
    // comparison reads it as a double.
    const ask = (left: string, right: string): Promise<string> =>
      lowered(
        subject(I32, branching({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: widened("v", F64), right: number(right) }), params),
        (fn) => `printf("%d", ${fn}(${left}LL));`,
      );
    assert.equal(await ask("1", "2"), `${relation.below}`, `1 ${relation.op} 2`);
    assert.equal(await ask("2", "1"), `${relation.above}`, `2 ${relation.op} 1`);
    assert.equal(await ask("2", "2"), `${relation.equal}`, `2 ${relation.op} 2`);
    // The value form reads the same name the same way, so it answers the same.
    const asValue = await lowered(
      subject(BOOL, handsBack({ k: "compare", type: BOOL, op: relation.op, operand: F64, left: widened("v", F64), right: number("2") }), params),
      (fn) => `printf("%d", ${fn}(1LL));`,
    );
    assert.equal(asValue, `${relation.below}`, `the value form of 1 ${relation.op} 2`);
  }
});

test("a negated comparison is the other sense of the comparison it negates", async () => {
  // The negation was read out of the flags the comparison leaves, through the
  // conditions whole numbers use. A float leaves no such condition: the
  // conditions that read a `UCOMISD` have to be gated on the parity bit, so
  // there was one instruction where a `cmp` was written, against an
  // accumulator nothing had put a number in. `!(n <= 0)` over doubles therefore
  // compared whatever the accumulator held, and `if (!(n <= 0))` answered the
  // base case whatever `n` was.
  const cases: { op: "eq" | "ne" | "lt" | "le" | "gt" | "ge"; left: string; right: string; expected: number }[] = [
    { op: "le", left: "1", right: "2", expected: 0 },
    { op: "le", left: "2", right: "1", expected: 1 },
    { op: "le", left: "0", right: "0", expected: 0 },
    { op: "lt", left: "1", right: "2", expected: 0 },
    { op: "lt", left: "2", right: "1", expected: 1 },
    { op: "gt", left: "2", right: "1", expected: 0 },
    { op: "gt", left: "1", right: "2", expected: 1 },
    { op: "ge", left: "1", right: "1", expected: 0 },
    { op: "ge", left: "2", right: "1", expected: 0 },
    { op: "eq", left: "1", right: "1", expected: 0 },
    { op: "eq", left: "1", right: "2", expected: 1 },
    { op: "ne", left: "1", right: "2", expected: 0 },
    { op: "ne", left: "1", right: "1", expected: 1 },
  ];
  for (const entry of cases) {
    const against = subject(
      BOOL,
      handsBack({ k: "unary", type: BOOL, op: "not", operand: { k: "compare", type: BOOL, op: entry.op, operand: F64, left: number(entry.left), right: number(entry.right) } }),
    );
    assert.equal(await lowered(against, (name) => `printf("%d", ${name}());`), `${entry.expected}`, `!(${entry.left} ${entry.op} ${entry.right})`);
  }
  // The negation of a whole-number comparison is the other sense of it too.
  const whole = subject(
    BOOL,
    handsBack({ k: "unary", type: BOOL, op: "not", operand: { k: "compare", type: BOOL, op: "le", operand: I32, left: number("1", I32), right: number("2", I32) } }),
  );
  assert.equal(await lowered(whole, (name) => `printf("%d", ${name}());`), "0", "!(1 <= 2) over whole numbers");
  // A value that is not a number is in no ordered relation, so every ordered
  // comparison of one is false and its negation is true.
  for (const op of ["lt", "le", "gt", "ge", "eq"] as const) {
    const against = subject(
      BOOL,
      handsBack({ k: "unary", type: BOOL, op: "not", operand: { k: "compare", type: BOOL, op, operand: F64, left: number("NaN"), right: number("2") } }),
    );
    assert.equal(await lowered(against, (name) => `printf("%d", ${name}());`), "1", `!(NaN ${op} 2)`);
  }
});

test("a field read out of a nested object literal is read out of that literal", async () => {
  // The object being built is addressed through the register the fields are
  // written through, and anything a field's value reads that builds an object
  // of its own takes that register for itself and does not hand it back. So
  // every field of a literal with a nested literal in it was written into the
  // *nested* block, and the block the outer literal allocated kept whatever the
  // allocation before it had put there: `r.x` answered 30 where the source says
  // 100, and 10 where it says 100 again.
  const literal = (x: string, y: string): SemanticValue => ({
    k: "newObject",
    type: POINT,
    layout: "Point",
    fields: [{ name: "x", value: number(x) }, { name: "y", value: number(y) }],
  });
  const fn = subject(
    POINT,
    {
      id: "entry",
      statements: [
        {
          k: "let",
          line: 1,
          slot: { kind: "object", name: "r", mutable: true, type: POINT },
          value: {
            k: "newObject",
            type: POINT,
            layout: "Point",
            fields: [
              { name: "x", value: { k: "loadField", type: F64, object: literal("100", "200"), layout: "Point", field: "x" } },
              { name: "y", value: { k: "loadField", type: F64, object: literal("300", "400"), layout: "Point", field: "y" } },
            ],
          },
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("r", POINT) },
    },
    [],
    { Point: POINT_LAYOUT },
  );
  assert.equal(
    await lowered(fn, (name) => `struct Point* r = ${name}(); printf("%.17g %.17g", r->x, r->y);`),
    "100 400",
  );
});

test("an object is allocated, written and read back through its own layout", async () => {
  const fn = subject(
    POINT,
    {
      id: "entry",
      statements: [
        {
          k: "let",
          line: 1,
          slot: { kind: "object", name: "point", mutable: true, type: POINT },
          value: {
            k: "newObject",
            type: POINT,
            layout: "Point",
            fields: [
              { name: "x", value: local("v") },
              { name: "y", value: local("w") },
            ],
          },
        },
        { k: "storeField", line: 2, object: local("point", POINT), layout: "Point", field: "y", value: number("9") },
      ],
      releases: [],
      terminator: { k: "return", value: local("point", POINT) },
    },
    NUMBERS,
    { Point: POINT_LAYOUT },
  );
  assert.equal(
    await lowered(fn, (name) => `struct Point* p = ${name}(1.5, 2.5); printf("%.17g %.17g", p->x, p->y);`),
    "1.5 9",
  );

  const read = subject(F64, handsBack({ k: "loadField", type: F64, object: local("point", POINT), layout: "Point", field: "y" }), [
    { kind: "value", name: "point", mutable: false, type: POINT },
  ], { Point: POINT_LAYOUT });
  assert.equal(await lowered(read, (name) => `struct Point p = {1.0, 2.0}; printf("%.17g", ${name}(&p));`), "2");
});

test("an object literal that writes every field is given a block that was not cleared", async () => {
  // A literal writes its whole payload before any of it is read, so a block
  // cleared first is a pass over the object the program never asked for: the
  // runtime's own note on `allocate_uninitialized` names an object literal as
  // what it is for, and the C backend has made this choice for the same literal
  // since it was written. A literal that leaves a field out keeps the cleared
  // block, because a program is allowed to read a field it never wrote and the
  // source answers that read as a zero.
  const allocationOf = async (fields: { name: string; value: SemanticValue }[]): Promise<string> => {
    const directory = await scratch("blaze-machine-cleared-");
    const fn = subject(POINT, handsBack({ k: "newObject", type: POINT, layout: "Point", fields }), NUMBERS, { Point: POINT_LAYOUT });
    const objectPath = join(directory, "subject.o");
    await buildObject({ fn, contract: contracted(fn), target: TARGET, callable: new Set(), objectPath });
    const undefined_ = run("nm", ["--undefined-only", objectPath], { timeoutMs: 30_000 });
    assert.equal(undefined_.code, 0, undefined_.stderr);
    return undefined_.stdout;
  };

  const every = await allocationOf([
    { name: "x", value: local("v") },
    { name: "y", value: local("w") },
  ]);
  assert.match(every, /blaze_rt_allocate_uninitialized/, "a literal that writes every field is not cleared first");
  assert.doesNotMatch(every, /blaze_rt_object_new\b/, "and the cleared allocation is not the entry it names");

  // The same literal read back, so the block it was given is a block the
  // program can still read: the entry changed, the layout did not.
  const full = subject(
    POINT,
    handsBack({
      k: "newObject",
      type: POINT,
      layout: "Point",
      fields: [
        { name: "x", value: local("v") },
        { name: "y", value: local("w") },
      ],
    }),
    NUMBERS,
    { Point: POINT_LAYOUT },
  );
  assert.equal(
    await lowered(full, (name) => `struct Point* p = ${name}(1.5, 2.5); printf("%.17g %.17g", p->x, p->y);`),
    "1.5 2.5",
  );

  assert.match(
    await allocationOf([{ name: "x", value: local("v") }]),
    /blaze_rt_object_new\b/,
    "a literal that leaves a field out keeps the cleared block",
  );
});

test("a reference reaches a callee that takes one written as a reference to no layout", async () => {
  // The caller holds a point as a `ref<Point>` and the callee takes a
  // `ref<any>`. They are one word and the call must pass it, whichever of the
  // two the compiler reads the argument by: a caller that wrote a copy of the
  // pointer into a slot of its own would still be right, and one that read the
  // pointer at the wrong depth would hand over the address of the slot.
  const fn = subject(
    F64,
    {
      id: "entry",
      statements: [
        {
          k: "let",
          line: 1,
          slot: { kind: "object", name: "point", mutable: true, type: POINT },
          value: {
            k: "newObject",
            type: POINT,
            layout: "Point",
            fields: [
              { name: "x", value: number("1.5") },
              { name: "y", value: number("2.5") },
            ],
          },
        },
        {
          k: "let",
          line: 2,
          slot: { kind: "value", name: "total", mutable: true, type: F64 },
          value: pointCall(local("point", POINT)),
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("total") },
    },
    [],
    { Point: POINT_LAYOUT },
  );
  assert.equal(
    await lowered(fn, (name) => `double answer = ${name}(); printf("%.17g %d", answer, calls);`),
    "4 1",
  );
});

test("an element of an array is written and read at the width the element is", async () => {
  const fn = subject(F64, {
    id: "entry",
    statements: [
      { k: "setElement", line: 1, buffer: "a", index: number("1", USIZE), op: "=", value: local("v") },
      { k: "setElement", line: 2, buffer: "a", index: number("2", USIZE), op: "+=", value: local("w") },
    ],
    releases: [],
    terminator: {
      k: "return",
      value: { k: "arith", type: F64, op: "add", left: { k: "element", type: F64, of: local("a", PTR), index: number("1", USIZE) }, right: { k: "element", type: F64, of: local("a", PTR), index: number("2", USIZE) } },
    },
  }, [{ kind: "value", name: "a", mutable: false, type: PTR }, ...NUMBERS]);
  assert.equal(await lowered(fn, (name) => `double v[3] = {0, 0, 0}; printf("%.17g", ${name}(v, 3, 1.5, 4.0));`), "5.5");
});

test("a call carries every argument where the convention puts it, past the registers too", async () => {
  // Six whole numbers and eight floats arrive in registers; the rest are on the
  // stack, and a call is made with the stack aligned the way the C library is
  // compiled to expect it.
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const params = names.map((name) => ({ kind: "value" as const, name, mutable: false, type: F64 }));
  const sum = names.reduce<SemanticValue>(
    (left, name) => ({ k: "arith", type: F64, op: "add", left, right: local(name) }),
    number("0"),
  );
  const fn = subject(F64, handsBack(sum), params);
  const printed = await lowered(fn, (name) => `printf("%.17g", ${name}(1, 2, 3, 4, 5, 6, 7, 8));`);
  assert.equal(printed, "36");

  // A call with both kinds of argument reads them from two sets of registers,
  // and a whole number the register holds is the caller's, not the callee's.
  const numbers = ["i", "j", "k"].map((name) => ({ kind: "value" as const, name, mutable: false, type: I64 }));
  const mixed = subject(
    F64,
    handsBack(
      names
        .slice(0, 7)
        .concat(numbers.map((slot) => slot.name))
        .reduce<SemanticValue>(
          (left, name) => ({
            k: "arith",
            type: F64,
            op: "add",
            left,
            right: local(name, numbers.some((slot) => slot.name === name) ? I64 : F64),
          }),
          number("0"),
        ),
    ),
    names.slice(0, 7).map((name) => ({ kind: "value" as const, name, mutable: false, type: F64 })).concat(numbers) as SemanticSlot[],
  );
  assert.equal(await lowered(mixed, (name) => `printf("%.17g", ${name}(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));`), "55");

  // Nine floats: the eighth register is the last one, and the ninth is on the
  // stack above the return address.
  const wide = names.concat(["i", "j"]).map((name) => ({ kind: "value" as const, name, mutable: false, type: F64 }));
  const wideSum = wide.map((slot) => slot.name).reduce<SemanticValue>(
    (left, name) => ({ k: "arith", type: F64, op: "add", left, right: local(name) }),
    number("0"),
  );
  const wideFn = subject(F64, handsBack(wideSum), wide as SemanticSlot[]);
  assert.equal(await lowered(wideFn, (name) => `printf("%.17g", ${name}(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));`), "55");
});

test("a statement moves a name on, and a power is the library's", async () => {
  const stepped = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "i", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      { k: "step", line: 2, name: "i", op: "++", prefix: true },
      { k: "step", line: 3, name: "i", op: "++", prefix: false },
      { k: "step", line: 4, name: "i", op: "--", prefix: false },
    ],
    releases: [],
    terminator: { k: "return", value: local("i", I32) },
  });
  assert.equal(await lowered(stepped, (name) => `printf("%d", ${name}());`), "1");

  const power = subject(F64, handsBack({ k: "arith", type: F64, op: "pow", left: number("2"), right: local("v") }), [
    { kind: "value", name: "v", mutable: false, type: F64 },
  ]);
  assert.equal(await lowered(power, (name) => `printf("%.17g", ${name}(10.0));`), "1024");
});

test("a function reads the arguments the program was given from the runtime", async () => {
  // Nothing set the arguments here. The count is the one it always answers,
  // the program and the file it runs, and index 0 is one of those two: it is a
  // path rather than a number, so it reads as the NaN the source reads it as.
  const count = subject(USIZE, handsBack({ k: "argv", type: USIZE, index: null }));
  assert.equal(await lowered(count, (name) => `printf("%zu", ${name}());`), "2");

  const first = subject(F64, handsBack({ k: "argv", type: F64, index: number("0", USIZE) }));
  assert.equal(await lowered(first, (name) => `printf("%s", ${name}() != ${name}() ? "not a number" : "a number");`), "not a number");
});

test("the object defines the symbol the function is called by, and nothing else", async () => {
  const directory = await scratch("blaze-machine-symbols-");
  const fn = subject(F64, handsBack(local("v")), NUMBERS);
  const objectPath = join(directory, "subject.o");
  await buildObject({ fn, contract: contracted(fn), target: TARGET, callable: new Set(), objectPath });
  const defined = run("nm", ["--defined-only", "--extern-only", objectPath], { timeoutMs: 30_000 });
  assert.equal(defined.stdout.trim().split(/\s+/).pop(), "subject");
  assert.equal(defined.stdout.trim().split("\n").length, 1);
});

test("the QNX linker accepts the object the machine backend writes", async (t) => {
  const qcc = run("qcc", ["-V"], { timeoutMs: 30_000 });
  if (qcc.spawnError !== undefined || qcc.code !== 0) {
    t.skip("qcc is not on PATH; source the QNX SDP environment to run this test");
    return;
  }
  if (process.env.QNX_TARGET === undefined || process.env.QNX_TARGET === "") {
    t.skip("QNX_TARGET is not set; source the QNX SDP environment to run this test");
    return;
  }

  const directory = await scratch("blaze-qnx-machine-link-");
  const target: TargetSpec = { arch: "x86_64", os: "qnx", abi: "sysv", cpu: "", features: [] };
  const fn = subject(F64, handsBack(number("42")));
  const objectPath = join(directory, "subject.o");
  await buildObject({ fn, contract: contracted(fn), target, callable: new Set(), objectPath });

  // The object is the linker's input and nothing else: the main program calls
  // the symbol it defines, so a linker that rejected the object would fail
  // here rather than at the first delivered QNX program.
  const main = join(directory, "main.c");
  await writeFile(
    main,
    "extern double subject(void);\nint main(void) { return subject() == 42.0 ? 0 : 1; }\n",
    "utf8",
  );
  const executable = join(directory, "subject");
  const linked = run(
    "qcc",
    ["-Vgcc_ntox86_64", "-std=c11", "-o", executable, main, objectPath, "-lm"],
    { timeoutMs: 120_000 },
  );
  assert.equal(linked.spawnError, undefined, linked.spawnError ?? "");
  assert.equal(linked.code, 0, linked.stderr.trim());
  assert.ok((await stat(executable)).size > 0, "qcc linked the machine object into a QNX executable");
});

test("a target this backend does not encode for is refused rather than answered with code", () => {
  assert.throws(
    () => assertMachineTarget({ arch: "aarch64", os: "linux", abi: "sysv", cpu: "", features: [] }),
    /the machine backend cannot build for aarch64-linux-sysv/,
  );
  assert.throws(
    () => assertMachineTarget({ arch: "x86_64", os: "linux", abi: "aapcs", cpu: "", features: [] } as unknown as TargetSpec),
    /cannot build for x86_64-linux-aapcs/,
  );
  // A processor of that machine is answered rather than refused: what is written
  // is the instruction set every x86-64 processor runs.
  assertMachineTarget({ arch: "x86_64", os: "linux", abi: "sysv", cpu: "znver1", features: [] });
  assertMachineTarget(TARGET);
});

test("the backend says whether it can lower a function, and what it said when it cannot", () => {
  // A function the backend can lower is one it says nothing about: the answer
  // is what a build asks before it generates anything, and a refusal is what
  // makes it lower the program with the C backend instead.
  const lowerable = subject(F64, handsBack(local("v")), NUMBERS);
  assert.equal(
    machineRefusal({ fn: lowerable, contract: contracted(lowerable), callable: new Set(["subject"]), target: TARGET }),
    null,
  );

  // A call it has no instruction for is a refusal, and the refusal names the
  // call: a build that falls back to the C backend says what the machine
  // backend would not lower.
  const refused = subject(F64, handsBack({ k: "call", type: F64, call: ceilCall(local("v")) }), NUMBERS);
  const refusal = machineRefusal({
    fn: refused,
    contract: contracted(refused),
    callable: new Set(["subject"]),
    target: TARGET,
  });
  assert.match(refusal?.reason ?? "", /calls Math\.ceil, which this backend does not lower/);
});

test("a name the build pinned into a register is read as an element index", async () => {
  // A pinned name has no frame slot at all — its offset is zero, which is the
  // word above the frame pointer where the return address was put. An index
  // read that reached into the frame for it read that word, and the program read
  // whatever address it formed.
  //
  // `index` is written once and read enough times to be worth a register of its
  // own, which is what the build does to a parameter it reads often.
  const index: SemanticSlot = { kind: "value", name: "index", mutable: false, type: USIZE };
  const sum: SemanticSlot = { kind: "value", name: "sum", mutable: true, type: F64 };
  const element: SemanticValue = {
    k: "element", type: F64,
    of: { k: "local", type: PTR, name: "values" },
    index: { k: "local", type: USIZE, name: "index" },
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: index, value: { k: "const", type: USIZE, text: "3" }, line: 1 },
        { k: "let", slot: sum, value: { k: "const", type: F64, text: "0" }, line: 1 },
        // Four reads of `index` is the census that gives it a register, and a
        // fifth so the count is above it whichever way the threshold is read.
        { k: "set", name: "sum", op: "+=", value: element, line: 2 },
        { k: "set", name: "sum", op: "+=", value: element, line: 3 },
        { k: "set", name: "sum", op: "+=", value: element, line: 4 },
        { k: "set", name: "sum", op: "+=", value: element, line: 5 },
      ],
      terminator: { k: "return", value: { k: "local", type: F64, name: "sum" } },
    },
    [{ kind: "value", name: "values", mutable: false, type: PTR }],
  );
  const printed = await lowered(fn, (name) => `{ double a[5] = {10,20,30,40,50}; printf("%.1f", ${name}(a, 5)); }`);
  assert.equal(printed, "160.0", "the index is the value the program bound to it");
});

test("a walk over an array keeps its index in a register", async () => {
  // The index of a for-of is stepped once per turn and read twice — once for
  // the address and once for whatever the body does with it. In the frame that
  // is a load and a store per turn to hold a value the next turn reads straight
  // back out again; a register the callee leaves alone costs neither.
  const loop: SemanticStatement = {
    k: "loop",
    line: 1,
    loop: {
      kind: "each",
      element: "v",
      elementType: F64,
      index: "i",
      of: "values",
      length: { k: "local", type: USIZE, name: "n" },
      body: {
        id: "b2",
        releases: [],
        statements: [{ k: "set", name: "total", op: "+=", value: { k: "local", type: F64, name: "v" }, line: 2 }],
        terminator: { k: "jump", target: "h", releases: [] },
      },
      header: "h",
      exit: "x",
    },
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: { k: "const", type: F64, text: "0" }, line: 1 },
        loop,
      ],
      terminator: { k: "return", value: { k: "local", type: F64, name: "total" } },
    },
    [
      { kind: "value", name: "values", mutable: false, type: { kind: "ptr", of: F64 } },
      { kind: "value", name: "n", mutable: false, type: USIZE },
    ],
  );
  // The sum is the answer either way, and a wrong index is the difference
  // between 10 and 40 for the array below.
  const printed = await lowered(fn, (name) => `{ double a[4] = {10,20,30,40}; printf("%.1f", ${name}(a, 4, 4)); }`);
  assert.equal(printed, "100.0", "every element is walked exactly once");
});

/** `[]f64`, the type an array of doubles reaches a function as. */
const ARRAY_OF_F64: SemanticType = { kind: "array", of: F64, length: null };

/**
 * `total += a[i] * b[i]` over `i` from zero to `n`, which is the loop this
 * backend writes a vector at a time.
 */
function dotBody(): SemanticBlock {
  const element = (buffer: string): SemanticValue => ({
    k: "element",
    type: F64,
    of: local(buffer, ARRAY_OF_F64),
    index: local("i"),
  });
  return {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              {
                k: "set",
                name: "total",
                op: "+=",
                line: 4,
                value: { k: "arith", type: F64, op: "mul", left: element("a"), right: element("b") },
              },
            ],
          },
        },
      },
    ],
  };
}

function dotSubject(): SemanticFunction {
  return subject(F64, dotBody(), [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "b", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: F64 },
  ]);
}

/** A driver that lays down two arrays, calls the function, and prints the sum. */
function dotDriver(turns: number): (name: string) => string {
  const a = Array.from({ length: turns }, (_one, at) => at + 1);
  const b = Array.from({ length: turns }, () => 1);
  return (name) => [
    `  double a[${turns}], b[${turns}];`,
    ...a.map((value, at) => `  a[${at}] = ${value}; b[${at}] = ${b[at]};`),
    `  printf("%g", ${name}(a, ${turns}, b, ${turns}, ${turns}));`,
  ].join("\n");
}

test("a loop that adds up two arrays is written a vector at a time", async () => {
  // An even number of elements is all pairs, so the sum is one whole vector.
  assert.equal(await lowered(dotSubject(), dotDriver(8)), "36", "eight elements, four pairs");
});

test("an array of an odd number of elements leaves one over for the scalar body", async () => {
  // The pairs stop one element short and the turn the source wrote is written
  // for that one element, at the counter the pairs reached. Seven elements is
  // three pairs and one leftover, and five is two pairs and one leftover.
  assert.equal(await lowered(dotSubject(), dotDriver(7)), "28", "seven elements, three pairs and a leftover");
  assert.equal(await lowered(dotSubject(), dotDriver(5)), "15", "five elements, two pairs and a leftover");
});

test("an array of fewer elements than a pair holds is written the loop it was written as", async () => {
  // There is no pair in a single element, so every element is the one the body
  // was written for.
  assert.equal(await lowered(dotSubject(), dotDriver(1)), "1", "one element, no pair");
  assert.equal(await lowered(dotSubject(), dotDriver(0)), "0", "no elements at all");
});


test("a compound assignment puts the name on the left of the operation", async () => {
  // `i -= 1` is i less one. Reading the value into the accumulator and the name
  // into the scratch computes one less i instead, which for a loop that counts
  // down runs one turn and stops: `sum` over ten was 10 rather than 55, and
  // `x /= 2` was two over x, so five halvings of 64 added up to 128.09 rather
  // than 62. An addition and a multiplication are the two operations whose
  // answer does not say which side was which; every other one needs the name.
  const count = (): SemanticBlock => ({
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 2 },
      { k: "let", slot: { kind: "value", name: "i", mutable: true, type: F64 }, value: local("v"), line: 3 },
      {
        k: "loop",
        line: 4,
        loop: {
          kind: "while",
          condition: { k: "compare", type: BOOL, op: "gt", operand: F64, left: local("i"), right: number("0") },
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "set", name: "total", op: "+=", line: 5, value: local("i") },
              { k: "set", name: "i", op: "-=", line: 6, value: number("1") },
            ],
          },
        },
      },
    ],
  });
  const fn = subject(F64, count(), [{ kind: "value", name: "v", mutable: false, type: F64 }]);
  assert.equal(await lowered(fn, (name) => `{ double r = ${name}(10.0); printf("%g", r); }`), "55", "ten, counted down");
});

/* -------------------------------------------------------------------------- */
/* Packed sum: the independent part of a turn, a pair of counters at a time    */
/* -------------------------------------------------------------------------- */

const U32: SemanticType = { kind: "primitive", name: "u32" };

const mul = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: F64, op: "mul", left, right });
const add = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: F64, op: "add", left, right });
const divide = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: F64, op: "div", left, right });
const subtract = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: F64, op: "sub", left, right });
const at = (array: string, index: SemanticValue): SemanticValue => ({
  k: "element",
  type: F64,
  of: local(array, ARRAY_OF_F64),
  index,
});

/**
 * A loop that adds `added` into a total, once for every counter from zero.
 *
 * The shape is the one the backend is asked about: one statement, one addition
 * into a name, and everything under that addition a function of the counter.
 */
function sumLoop(added: (counter: SemanticValue) => SemanticValue, seed = "0"): SemanticBlock {
  return {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number(seed), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "set", name: "total", op: "+=", line: 4, value: added(local("i")) },
            ],
          },
        },
      },
    ],
  };
}

function sumSubject(added: (counter: SemanticValue) => SemanticValue, second = false, seed = "0"): SemanticFunction {
  const params: SemanticSlot[] = [{ kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 }];
  if (second) params.push({ kind: "value", name: "b", mutable: false, type: ARRAY_OF_F64 });
  params.push({ kind: "value", name: "n", mutable: false, type: F64 });
  return subject(F64, sumLoop(added, seed), params);
}

/** Lays an array down, calls the function and prints what it answered in full. */
function sumDriver(turns: number, a: readonly number[], b?: readonly number[]): (name: string) => string {
  return (name) => [
    `  double a[${Math.max(turns, 1)}];`,
    ...a.map((value, at_) => `  a[${at_}] = ${value};`),
    ...(b === undefined ? [] : [`  double b[${Math.max(turns, 1)}];`, ...b.map((value, at_) => `  b[${at_}] = ${value};`)]),
    `  printf("%.17g", ${name}(a, ${turns}${b === undefined ? "" : `, b, ${turns}`}, ${turns}));`,
  ].join("\n");
}

/**
 * `total += f(i)`, summed in the order the loop wrote it.
 *
 * A `stride` of two sums the turns in pairs first, which is the grouping a
 * vector accumulator would give. It is only here so that a test can show the two
 * answers differ on the data it chose; nothing here writes it.
 */
function sumOf(
  a: readonly number[],
  b: readonly number[] | undefined,
  turns: number,
  f: (i: number) => number,
  stride = 1,
): number {
  const terms: number[] = [];
  for (let i = 0; i < turns; i += 1) terms.push(b === undefined ? f(i) : (a[i] - b[i]) / f(i));
  if (stride === 1) return terms.reduce((total, one) => total + one, 0);
  let total = 0;
  for (let at = 0; at < turns; at += stride) {
    let pair = 0;
    for (let step = 0; step < stride && at + step < turns; step += 1) pair += terms[at + step];
    total += pair;
  }
  return total;
}

/** A call of the shape a census refuses, over a name this function does have. */
const callUnder = (): SemanticValue => ({
  k: "call",
  type: F64,
  call: {
    callee: "f",
    builtin: false,
    signature: { name: "f", symbol: "f", params: [{ name: "v", type: "f64" }], returns: "f64" },
    args: [local("n")],
    argTypes: [F64],
    returns: F64,
    effects: [],
    ownership: "none",
    retain: false,
  },
});

/** The sum the loop the source wrote answers, added in the order it wrote it. */
function reference(a: readonly number[], turns: number, weight: (i: number) => number): number {
  let total = 0;
  for (let i = 0; i < turns; i += 1) total += a[i] / weight(i);
  return total;
}

/** What the instructions say, so a test can see which path the lowering took. */
async function emitted(
  fn: SemanticFunction,
  callable: readonly string[] = ["f", "g", "h9"],
  target: TargetSpec = TARGET,
): Promise<string> {
  const directory = await scratch("blaze-census-");
  const objectPath = join(directory, "subject.o");
  await buildObject({ fn, contract: contracted(fn), target, callable: new Set(callable), objectPath });
  return run("objdump", ["-dr", "--no-show-raw-insn", objectPath], { timeoutMs: 30_000 }).stdout;
}

test("a whole-number loop bound held in a register is compared where it is held", async () => {
  // A bound the loop holds for its whole run is kept in a callee-saved register
  // when one is free. The comparison has to read that register: a register-held
  // value has a frame offset of zero that no store ever wrote, so a comparison
  // that read the frame instead tested the counter against the top of the stack
  // and walked off the end of the array it indexed.
  const body: SemanticBlock = {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: USIZE,
          from: number("0", USIZE),
          to: local("n", USIZE),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              {
                k: "set",
                name: "total",
                op: "+=",
                line: 3,
                value: { k: "element", type: F64, of: local("a", ARRAY_OF_F64), index: local("i", USIZE) },
              },
            ],
          },
        },
      },
    ],
    terminator: { k: "return", value: local("total") },
  };
  const fn = subject(F64, body, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: USIZE },
  ]);
  assert.equal(
    Number(await lowered(fn, (name) => `double v[6] = {2, 5, 7, 9, 11, 13}; printf("%.17g", ${name}(v, 6, 4));`)),
    23,
    "the loop reads the four elements it was bounded to, not whatever the stack held",
  );
});

test("the arithmetic under an addition is written a pair of counters at a time", async () => {
  const turns = 6;
  const a = [1, 2, 3, 4, 5, 6];
  const c = 7;
  const fn = sumSubject((i) => divide(at("a", i), add(mul(i, i), number(String(c)))));
  assert.match(await emitted(fn), /\bmovups\b/, "a pair of counters is one load of two doubles");
  // The two are compared as numbers, which is bit for bit: a driver that printed
  // the answer to fewer digits than a double has would hide a lane that rounded
  // where the scalar one did not.
  assert.equal(
    Number(await lowered(fn, sumDriver(turns, a))),
    reference(a, turns, (i) => i * i + c),
    "the pair of turns answers what the two scalar turns would have",
  );
});

test("a packed loop adds to the value the accumulator already held", async () => {
  // `total += ...` adds to what `total` held, and the vector accumulator the
  // loop is written with used to start at zero instead: a loop seeded with
  // anything but zero answered the sum of the loop rather than the value the
  // source wrote. `let total = 0` is the shape every other test here wrote, so
  // the two forms agree on it and the bug was invisible.
  const turns = 6;
  const a = [1, 2, 3, 4, 5, 6];
  const c = 7;
  const fn = sumSubject((i) => divide(at("a", i), add(mul(i, i), number(String(c)))), false, "1000");
  assert.match(await emitted(fn), /\bmovups\b/, "the loop took the packed path");
  assert.equal(
    Number(await lowered(fn, sumDriver(turns, a))),
    1000 + reference(a, turns, (i) => i * i + c),
    "the answer is what the source holds, seed included",
  );
});

test("a packed dot product adds to the value the accumulator already held", async () => {
  // The other packed path, which builds its accumulator in a register of its
  // own rather than in the one the build gave the name, and seeded it the same
  // wrong way.
  const fn = sumSubject((i) => mul(at("a", i), at("b", i)), true, "5");
  assert.match(await emitted(fn), /\bmulpd\b/, "the loop took the packed dot path");
  assert.equal(
    Number(await lowered(fn, sumDriver(6, [1, 2, 3, 4, 5, 6], [10, 20, 30, 40, 50, 60]))),
    5 + 1 * 10 + 2 * 20 + 3 * 30 + 4 * 40 + 5 * 50 + 6 * 60,
    "the answer is what the source holds, seed included",
  );
});

test("an addition taken a turn at a time is the sum the loop wrote, not a re-grouping of it", async () => {
  // The terms here cancel: a large one and a small one, over and over. Adding
  // them in any other order gives a different number, so the answer below is the
  // proof that the loop still adds in the order the source wrote it.
  const turns = 8;
  const a = [1e16, 1, -1e16, 1, 1e16, 1, -1e16, 1];
  const c = 3;
  const ordered = reference(a, turns, (i) => i * i + c);
  const regrouped = reference([...a].reverse(), turns, (i) => i * i + c);
  assert.notEqual(ordered, regrouped, "this data tells a reordering apart at all");
  const fn = sumSubject((i) => divide(at("a", i), add(mul(i, i), number(String(c)))));
  assert.equal(
    Number(await lowered(fn, sumDriver(turns, a))),
    ordered,
    "the sum is the one the loop wrote, term by term",
  );
});

test("a leftover turn is written by the body the loop was written with", async () => {
  const turns = 5;
  const a = [1, 2, 3, 4, 5];
  const c = 7;
  const fn = sumSubject((i) => divide(at("a", i), add(mul(i, i), number(String(c)))));
  assert.equal(
    Number(await lowered(fn, sumDriver(turns, a))),
    reference(a, turns, (i) => i * i + c),
    "two pairs and one turn the pairs did not reach",
  );
});

test("a call under the addition is refused, because a lane would run it once for two turns", async () => {
  const fn = sumSubject((i) => divide(at("a", i), callUnder()));
  assert.doesNotMatch(await emitted(fn), /\bmovups\b/, "the loop is written a counter at a time");
});

test("a conversion under the addition is refused, because a packed one answers a different number", async () => {
  // This is the shape `spectral_norm` has: a triangular number read back out of
  // a float as an unsigned whole number and shifted. The scalar conversion
  // branches on the range and answers the value the language means; `CVTTPD2DQ`
  // answers one indefinite value instead, so a packed conversion is not the same
  // conversion and the loop is left as it was written.
  const triangular = (i: SemanticValue): SemanticValue => ({
    k: "arith",
    type: U32,
    op: "ushr",
    left: mul(i, add(i, number("1"))),
    right: { k: "const", type: U32, text: "1" },
  });
  const fn = sumSubject((i) => divide(at("a", i), add(triangular(i), number("1"))));
  assert.doesNotMatch(await emitted(fn), /\bmovups\b/, "the loop is written a counter at a time");
});

test("an element read anywhere but the counter is refused, because the pair load reads this turn and the next", async () => {
  const fn = sumSubject((i) => divide(at("a", i), at("a", add(i, number("1")))));
  assert.doesNotMatch(await emitted(fn), /\bmovups\b/, "the loop is written a counter at a time");
});

test("a value reading two arrays is written a pair of counters at a time, each array its own load", async () => {
  // The shape neither vector path took before: a turn is a difference of two
  // arrays over a weight built from the counter, which is neither the single
  // product a dot product is nor a turn reading one array.
  const turns = 7;
  const a = [1e16, 1, -1e16, 1, 1e16, 1, -1e16];
  const b = [0, 0, 0, 0, 0, 0, 0];
  const fn = sumSubject((i) => divide(subtract(at("a", i), at("b", i)), add(mul(i, i), number("7"))), true);
  const text = await emitted(fn);
  assert.match(text, /\bmovups\b/, "a pair of counters is one load of two doubles");
  assert.equal(
    (text.match(/\bmovups\b/g) ?? []).length,
    2,
    "one pair load per array: each is read against a base of its own",
  );
  // The data is chosen so that pairing the turns changes the answer, which is
  // what makes the comparison below a test of the order rather than a test of
  // the arithmetic.
  const ordered = sumOf(a, b, turns, (i) => i * i + 7);
  const paired = sumOf(a, b, turns, (i) => i * i + 7, 2);
  assert.notEqual(ordered, paired, "this data tells a re-grouping of the sum apart at all");
  assert.equal(
    Number(await lowered(fn, sumDriver(turns, a, b))),
    ordered,
    "the two arrays are read beside each other, and the sum is the one the loop wrote",
  );
});


test("a whole number accumulator is refused, because the additions are of doubles", async () => {
  const entry: SemanticBlock = {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: { k: "local", type: I64, name: "total" } },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I64 }, value: { k: "const", type: I64, text: "0" }, line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "set", name: "total", op: "+=", line: 3, value: at("a", local("i")) },
            ],
          },
        },
      },
    ],
  };
  const fn = subject(I64, entry, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: F64 },
  ]);
  assert.doesNotMatch(await emitted(fn), /\bmovups\b/, "the loop is written a counter at a time");
});

/* -------------------------------------------------------------------------- */
/* Weighted divisor: a triangular weight counted, and its guards asked once    */
/* -------------------------------------------------------------------------- */

const U32_MACHINE: SemanticType = { kind: "primitive", name: "u32" };

const times = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: F64, op: "mul", left, right });
const wholeTimes = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: I64, op: "mul", left, right });
const wholeSum = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "arith", type: I64, op: "add", left, right });
const shiftedByOne = (left: SemanticValue): SemanticValue =>
  ({ k: "arith", type: U32_MACHINE, op: "ushr", left, right: { k: "const", type: U32_MACHINE, text: "1" } });
const wholeElement = (array: string, index: SemanticValue): SemanticValue => ({
  k: "element",
  type: F64,
  of: local(array, ARRAY_OF_F64),
  index,
});
const chosen = (condition: SemanticValue, then: SemanticValue, otherwise: SemanticValue): SemanticValue =>
  ({ k: "select", type: F64, condition, then, otherwise });
const joined = (left: SemanticValue, right: SemanticValue): SemanticValue =>
  ({ k: "logical", type: BOOL, op: "and", left, right });

/** `(u64)x + bias <= bound`, the biased range test the whole-number form carries. */
const withinReach = (x: SemanticValue, bias = "33554432", bound = "67108864"): SemanticValue =>
  ({
    k: "compare",
    type: BOOL,
    op: "le",
    operand: U64,
    left: { k: "arith", type: U64, op: "add", left: x, right: { k: "const", type: U64, text: bias } },
    right: { k: "const", type: U64, text: bound },
  });

/** The triangular kernel the spectral norm divides by: `((i + j) * (i + j + 1)) >>> 1 + i + 1`. */
const kernel = (i: number, j: number): number => ((i + j) * (i + j + 1) >>> 1) + i + 1;

/**
 * The sum a spectral norm's inner loop answers, over a counter the turn divides
 * a triangular weight by: one fast arm said in whole numbers, one slow arm said
 * the way the source said it, and a run of range tests the counter carries.
 *
 * The condition is written with the arms the tests come in: `condition` adds a
 * leaf of its own to the two the whole-number form carries, so a test can
 * refuse the pass with a leaf the ends cannot answer for.
 */
function weightedSubject(condition?: (j: SemanticValue) => SemanticValue): SemanticFunction {
  const j = (name: string): SemanticValue => local(name, I64);
  const entry: SemanticBlock = {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted",
          variable: "i",
          type: I64,
          from: { k: "const", type: I64, text: "0" },
          to: local("n"),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "let", slot: { kind: "value", name: "invariant2", mutable: false, type: BOOL }, value: withinReach(local("i", I64)), line: 4 },
              {
                k: "loop",
                line: 5,
                loop: {
                  kind: "counted",
                  variable: "j",
                  type: I64,
                  from: { k: "const", type: I64, text: "0" },
                  to: local("n"),
                  inclusive: false,
                  down: false,
                  step: null,
                  header: "b3",
                  exit: "b2",
                  body: {
                    id: "b4",
                    releases: [],
                    terminator: { k: "next" },
                    statements: [
                      { k: "let", slot: { kind: "value", name: "common4", mutable: false, type: I64 }, value: wholeSum(local("i", I64), j("j")), line: 6 },
                      { k: "let", slot: { kind: "value", name: "common6", mutable: false, type: F64 }, value: add(local("i", I64), j("j")), line: 6 },
                      {
                        k: "set",
                        name: "total",
                        op: "+=",
                        line: 7,
                        value: divide(
                          wholeElement("a", j("j")),
                          chosen(
                            condition === undefined
                              ? joined(local("invariant2", BOOL), withinReach(j("j")))
                              : condition(j("j")),
                            wholeSum(wholeSum(shiftedByOne(wholeTimes(j("common4"), wholeSum(j("common4"), { k: "const", type: I64, text: "1" }))), local("i", I64)), { k: "const", type: I64, text: "1" }),
                            add(add(shiftedByOne(times(j("common6"), add(j("common6"), number("1")))), local("i", I64)), number("1")),
                          ),
                        ),
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      },
    ],
  };
  return subject(F64, entry, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: F64 },
  ]);
}

/** Lays an array of ones down, calls the function and prints the sum in full. */
function weightedDriver(turns: number): (name: string) => string {
  return (name) => [
    `  double a[${Math.max(turns, 1)}];`,
    ...Array.from({ length: Math.max(turns, 1) }, (_one, at_) => `  a[${at_}] = 1.0;`),
    `  printf("%.17g", ${name}(a, ${turns}, ${turns}));`,
  ].join("\n");
}

/** The sum the source's loop answers, in the order it added the turns up. */
function weightedReference(turns: number): number {
  let total = 0;
  for (let i = 0; i < turns; i += 1) {
    for (let j = 0; j < turns; j += 1) total += 1 / kernel(i, j);
  }
  return total;
}

/**
 * The text of the loop an instruction stands in: from the place the loop's own
 * back edge jumps to, to that jump.
 *
 * Reading a loop out of a listing rather than counting a pattern over the whole
 * of it is what lets a test say what is *not* in the loop: a store to the frame
 * somewhere in a function is ordinary, and a store to the frame inside the loop
 * that turns a million times is the thing worth refusing.
 */
function loopAround(listing: string, instruction: RegExp): string {
  const lines = listing.split("\n");
  const at = lines.findIndex((line) => instruction.test(line));
  assert.notEqual(at, -1, "the listing holds the instruction the loop is looked for by");
  for (let index = at; index < lines.length; index += 1) {
    const jump = /jmp\s+([0-9a-f]+)\s+</.exec(lines[index] as string);
    if (jump === null) continue;
    const head = lines.findIndex((line) => new RegExp(`^\\s*${jump[1]}:`).test(line));
    if (head === -1 || head > index) continue;
    return lines.slice(head, index + 1).join("\n");
  }
  return assert.fail("the instruction is not inside a loop");
}

test("the weight and the step that moves it are kept in registers", async () => {
  // The divisor of a weighted turn is maintained: `weight += step` and
  // `step += 1`. Kept in the frame, each of those is a store and a load on every
  // turn, and the load of the step is the first half of the addition that steps
  // the weight — the chain the division of the turn waits on. The register pass
  // reserves a pair of registers for exactly the loop the lowering weights, so
  // the loop that divides by the weight touches the frame for nothing on its
  // turns.
  const listing = await emitted(weightedSubject());
  const lean = loopAround(listing, /divsd/);
  assert.doesNotMatch(
    lean,
    /movsd\s+[^\n]*\(%rsp\)/,
    "no double is read out of the frame on a turn of the loop",
  );
  assert.doesNotMatch(
    lean,
    /mov[sd]s?\s+%xmm\d+,\s*(0x[0-9a-f]+)?\(%rsp\)/,
    "no double is written to the frame on a turn of the loop",
  );
  // The step is the other side of the addition that steps the weight, and it is
  // the register it lies in that the instruction names. One added to the step is
  // a number the program wrote out, so the instruction carries it from the
  // read-only data. The general form would copy each of them into the
  // accumulator first, and that copy waits on whatever the turn before left
  // there — the quotient of its own division.
  assert.match(lean, /addsd\s+%xmm\d+,%xmm\d+/, "the step is added where the register holds it");
  assert.match(lean, /addsd\s+0x[0-9a-f]+\(%rip\),%xmm\d+/, "one is added out of the read-only data");
});

test("a weight's guards are asked of the loop's ends, and the turns branch on the answer", async () => {
  // The turns of a bound within the reach take the fast arm from the first to
  // the last; the turns of a bound past it take the slow arm the whole way.
  // Both answer the sum the source wrote. The listing is the two loops the
  // answer chose between: the lean one divides by the weight the build gave a
  // register of its own, and the guarded one divides by the slot the select
  // answered into.
  for (const turns of [5, 1000]) {
    assert.equal(
      Number(await lowered(weightedSubject(), weightedDriver(turns))),
      weightedReference(turns),
      `the fast arm answers the sum the loop wrote, at ${turns}`,
    );
    const listing = await emitted(weightedSubject());
    assert.equal(
      (listing.match(/divsd/g) ?? []).length,
      2,
      "the loop is written twice: the lean turns the ends admitted, and the guarded turns beside them",
    );
  }
});

test("a bound the ends refuse takes the slow arm, and answers the sum the source wrote", async () => {
  // The test here is the whole-number form's own, with the bias and the bound
  // five apart: the ends ask it of a bound of ten and it refuses, so the turns
  // run the guarded loop, whose every turn is the computation the source said.
  const turns = 10;
  const subject = weightedSubject((j) => withinReach(j, "2", "4"));
  assert.equal(
    Number(await lowered(subject, weightedDriver(turns))),
    weightedReference(turns),
    "the slow arm answers what the source's own arithmetic answers",
  );
  const listing = await emitted(subject);
  assert.equal((listing.match(/divsd/g) ?? []).length, 2, "the turns the ends refused keep the select and the tests under it");
});

test("a side that fell off the width keeps the turns it was written with", async () => {
  // The side here is five less the counter: it crosses zero on the sixth turn,
  // and the value the turns read it at is the huge number its bits are from
  // there on. The ends of such a run hold together while the middle does not,
  // and the direction the side moved between the ends is what says so — it
  // moved the wrong way, so the turns run the guarded loop.
  const falling = (j: SemanticValue): SemanticValue =>
    ({
      k: "compare",
      type: BOOL,
      op: "ge",
      operand: U64,
      left: { k: "arith", type: U64, op: "sub", left: { k: "const", type: U64, text: "0" }, right: { k: "arith", type: I64, op: "sub", left: j, right: { k: "const", type: I64, text: "5" } } },
      right: { k: "const", type: U64, text: "65534" },
    });
  const turns = 10;
  const subject = weightedSubject(falling);
  assert.equal(
    Number(await lowered(subject, weightedDriver(turns))),
    weightedReference(turns),
    "the guarded turns answer what the source's own arithmetic answers",
  );
  assert.equal((await emitted(subject)).match(/divsd/g)?.length, 2, "the loop is written twice, and the guarded one is what runs");
});

test("a guard the ends cannot answer for keeps the test it was written with", async () => {
  // An equality is one turn's answer and not the run's: the ends deciding it
  // would answer every turn the same, which the turns are not. The loop keeps
  // its guards, and answers the sum the source wrote.
  for (const condition of [
    (j: SemanticValue) => joined(withinReach(j), { k: "compare", type: BOOL, op: "eq", operand: U64, left: j, right: { k: "const", type: U64, text: "3" } } as SemanticValue),
    (j: SemanticValue) => ({ k: "logical", type: BOOL, op: "or", left: withinReach(j), right: withinReach(j) } as SemanticValue),
  ]) {
    const subject = weightedSubject(condition);
    assert.equal((await emitted(subject)).match(/divsd/g)?.length, 1, "the guards stay on the turns, and the loop is written once");
    assert.equal(
      Number(await lowered(subject, weightedDriver(5))),
      weightedReference(5),
      "the guarded loop answers the sum the source wrote",
    );
  }
});

/**
 * One machine object, lowered and run, answering a whole number the driver
 * hands it. Written here rather than reusing `lowered`, which has no way to
 * pass an argument, because the point is to run the same expression twice over
 * a set of arguments: once folded and once not, and to see the same number come
 * back both times.
 */
async function answeredBy(value: SemanticValue, inputs: readonly string[], folded: boolean): Promise<string[]> {
  const directory = await scratch("blaze-machine-identity-");
  const runtime = await buildStandaloneRuntime(directory);
  const body = (): SemanticFunction =>
    subject(
      I64,
      { id: "entry", releases: [], statements: [], terminator: { k: "return", value } },
      [{ kind: "value", name: "x", mutable: false, type: I64 }],
    );
  const toLower = folded ? optimizeSemanticFunction(body()) : body();
  const contract = contracted(toLower);
  const object = join(directory, "subject.o");
  await buildObject({ fn: toLower, contract, target: TARGET, callable: new Set(), objectPath: object });
  await writeFile(
    join(directory, "driver.c"),
    [
      "#include <stdio.h>",
      "#include <stdint.h>",
      "#include <stdlib.h>",
      "extern long long subject(long long x);",
      "int main(int argc, char** argv) {",
      "  printf(\"%lld\\n\", subject(strtoll(argv[1], NULL, 10)));",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  const binary = join(directory, "run");
  const linked = run(
    "gcc",
    ["-std=c11", "-O2", "-I", directory, join(directory, "driver.c"), object, runtime.objectPath, "-o", binary, "-lm"],
    { timeoutMs: 120_000 },
  );
  assert.equal(linked.code, 0, `the machine code must link:\n${linked.stderr}`);
  return inputs.map((input) => {
    const ran = run(binary, [input], { timeoutMs: 60_000 });
    assert.equal(ran.code, 0, `the machine code must run:\n${ran.stderr}`);
    return ran.stdout.trimEnd();
  });
}

test("the machine code of a folded identity is the machine code of the unfolded one", async () => {
  // Every identity the pass adds over a value that is not written out, driven
  // through the machine backend rather than only through C. The two objects are
  // lowered from the same expression and run over the same arguments, and the
  // numbers they answer have to agree — which is the whole claim, checked on
  // the backend the benchmarks are built for.
  //
  // The arguments are chosen to break a rewrite that is wrong rather than one
  // that is merely absent: -7 is where a signed shift and a truncation towards
  // zero part company, and 4294967295 is where a mask that has lost its high
  // bits shows.
  const readX: SemanticValue = local("x", I64);
  const cases: { name: string; value: SemanticValue }[] = [
    { name: "x / 1", value: { k: "arith", type: I64, op: "div", left: readX, right: number("1", I64) } },
    { name: "x % 1", value: { k: "arith", type: I64, op: "mod", left: readX, right: number("1", I64) } },
    { name: "x >> 0", value: { k: "arith", type: I64, op: "shr", left: readX, right: number("0", I64) } },
    { name: "x >>> 0", value: { k: "arith", type: I64, op: "ushr", left: readX, right: number("0", I64) } },
    { name: "x << 0", value: { k: "arith", type: I64, op: "shl", left: readX, right: number("0", I64) } },
    { name: "x | 0", value: { k: "arith", type: I64, op: "or", left: readX, right: number("0", I64) } },
    { name: "x ^ 0", value: { k: "arith", type: I64, op: "xor", left: readX, right: number("0", I64) } },
    { name: "x & 0", value: { k: "arith", type: I64, op: "and", left: readX, right: number("0", I64) } },
    { name: "x * 1", value: { k: "arith", type: I64, op: "mul", left: readX, right: number("1", I64) } },
    { name: "x + 0", value: { k: "arith", type: I64, op: "add", left: readX, right: number("0", I64) } },
    { name: "x - 0", value: { k: "arith", type: I64, op: "sub", left: readX, right: number("0", I64) } },
    { name: "x - x", value: { k: "arith", type: I64, op: "sub", left: readX, right: local("x", I64) } },
    { name: "x / 8", value: { k: "arith", type: I64, op: "div", left: readX, right: number("8", I64) } },
    { name: "x % 8", value: { k: "arith", type: I64, op: "mod", left: readX, right: number("8", I64) } },
    { name: "x * 8", value: { k: "arith", type: I64, op: "mul", left: readX, right: number("8", I64) } },
  ];
  const inputs = ["-7", "-1", "0", "1", "7", "255", "4294967295", "9223372036854775807"];
  for (const one of cases) {
    const plain = await answeredBy(one.value, inputs, false);
    const folded = await answeredBy(one.value, inputs, true);
    assert.deepEqual(folded, plain, `${one.name}: folding changed what the machine code computes`);
  }
});

test("a value rounded down is the same number whatever the target rounds with", async () => {
  // `Math.floor` is the one maths call a field element's limbs are made of, so
  // it is written as instructions here rather than as a call into the C library:
  // a conversion to a whole number and the correction that turns dropping the
  // fraction towards zero into dropping it towards minus infinity. Where the
  // target has the one instruction that rounds, that instruction is the whole
  // of it; where it has not, these are. The answers are the same number either
  // way, which is what the test reads.
  const floor = subject(
    F64,
    handsBack({ k: "call", type: F64, call: floorCall(local("x", F64)) }),
    [{ kind: "value", name: "x", mutable: false, type: F64 }],
  );
  // The three values the form below has to answer without converting them: a
  // negative zero, which a conversion answers with a positive one; a value
  // larger than a whole number can hold; and the bound on either side of it.
  const values = [
    "-1.5", "-0.5", "-0", "0", "0.5", "1.5", "2.5", "-3", "1e18", "-0.0001",
    "1e300", "-1e300", "4503599627370496", "-4503599627370496", "4503599627370495.5",
  ];
  const print = (name: string): string => values.map((value) => `printf("%.17g ", ${name}(${value}));`).join("");

  const called = await emitted(floor);
  assert.doesNotMatch(called, /\broundsd\b/, "a target that has not named the instruction is not given it");

  const SSE41: TargetSpec = { ...TARGET, features: ["sse4.1"] };
  const own = await emitted(floor, ["f", "g", "h9"], SSE41);
  assert.match(own, /\broundsd\b/, "the instruction the target named is the one written");
  assert.doesNotMatch(own, /\bcall\b/, "nothing is called where the instruction rounds");

  assert.equal(
    await lowered(floor, print, SSE41),
    await lowered(floor, print),
    "the instruction rounds what the conversion and its correction round",
  );
});

test("a named cpu is asked for the rounding instruction it has", async () => {
  // `target.cpu` is what the C backend already hands gcc as `-march`, so a
  // project that named one has said what the delivered program may assume.
  // Every cpu from Nehalem on carries SSE4.1, and a project naming one was
  // still answered with the library's rounding here — reading a target the C
  // half of the same build had already believed. A cpu older than the
  // instruction must still be refused it, or that promise is worth nothing.
  const floor = subject(
    F64,
    handsBack({ k: "call", type: F64, call: floorCall(local("x", F64)) }),
    [{ kind: "value", name: "x", mutable: false, type: F64 }],
  );
  for (const cpu of ["haswell", "skylake", "znver3", "x86-64-v3"]) {
    const own = await emitted(floor, ["f", "g", "h9"], { ...TARGET, cpu });
    assert.match(own, /\broundsd\b/, `${cpu} has the instruction and is not given it`);
    assert.doesNotMatch(own, /\bcall\b/, `${cpu}: nothing is called where the instruction rounds`);
  }
  for (const cpu of ["core2", "k8"]) {
    const library = await emitted(floor, ["f", "g", "h9"], { ...TARGET, cpu });
    assert.doesNotMatch(library, /\broundsd\b/, `${cpu} predates the instruction and must not be given it`);
  }
});

test("a body of nothing but conditionals is left rolled", async () => {
  // Writing a loop out buys the removal of its test and step, and what it
  // removes them from is the body's own work. A body that is all conditionals
  // has none to amortise them against: each turn is a test the body already
  // had, so writing it out eleven times leaves all eleven standing. The shape
  // is `fCmp` over a field element's limbs — one `if` per turn, guarded on a
  // name the loop never changes — and unrolling it put 284 duplicated
  // instructions inside an `fAddMod` that secp256k1 calls 1.7 million times per
  // scalar multiplication. Both loops below answer the same number, so what
  // the test reads is the instruction: the arithmetic one is written out, the
  // conditional one is not.
  const counted = (statements: SemanticStatement[]): SemanticFunction =>
    subject(I32, {
      id: "entry",
      statements: [
        { k: "let", slot: { kind: "value", name: "seen", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted",
            variable: "i",
            type: I32,
            from: number("11", I32),
            to: number("0", I32),
            inclusive: true,
            down: true,
            step: null,
            header: "head",
            exit: "out",
            body: { id: "body", releases: [], statements, terminator: { k: "next" } },
          },
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("seen", I32) },
    });

  // The compare `fCmp` is: guarded on a name the loop does not write, so no
  // two turns of it do the same work.
  const guarded = counted([
    {
      k: "if",
      line: 3,
      condition: { k: "compare", type: BOOL, op: "eq", operand: I32, left: local("seen", I32), right: number("0", I32) },
      then: {
        id: "then",
        releases: [],
        statements: [
          { k: "set", name: "seen", op: "=", value: number("1", I32), line: 4 },
          { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 5 },
          { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 6 },
          { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 7 },
          { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 8 },
          { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 9 },
        ],
        terminator: { k: "next" },
      },
      otherwise: null,
    },
  ]);
  // The shape unrolling is for, which must still be written out: a chain of
  // arithmetic whose turns share nothing.
  const arithmetic = counted([
    { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 3 },
    { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 4 },
    { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 5 },
    { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 6 },
    { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 7 },
    { k: "set", name: "seen", op: "+=", value: local("i", I32), line: 8 },
  ]);

  const rolled = await emitted(guarded);
  const written = await emitted(arithmetic);
  // Both loops run the same eleven turns of a body, so what separates them is
  // only whether the body was written out, and instruction count is what that
  // is. The arithmetic body is written out whole, so its eleven copies of one
  // turn's work are what its size is made of. The conditional body is rolled,
  // so it carries one copy of a body six statements long beside a loop test —
  // which is what takes it from 136 instructions to 41. The two numbers are
  // what the gate is worth on this shape, and they were measured rather than
  // assumed: the ratio is the whole of the assertion.
  const size = (assembly: string): number => (assembly.match(/^\s+[0-9a-f]+:/gm) ?? []).length;
  assert.ok(
    size(rolled) * 2 < size(written),
    `a conditional body left rolled (${size(rolled)} instructions) is not markedly smaller than one written out (${size(written)})`,
  );
  assert.equal(
    await lowered(guarded, (name) => `printf("%d", ${name}());`),
    "56",
    "the guarded body still runs every turn: the first sets `seen`, the rest add their counter to it",
  );
  assert.equal(
    await lowered(arithmetic, (name) => `printf("%d", ${name}());`),
    "396",
    "the arithmetic body is still written out and answers what it answered rolled",
  );
});

test("a body that leaves the loop early is not written out", async () => {
  // A `continue` in a nested arm is the same early leave as one at the foot of
  // the body, and the body's own terminator does not show it. Written out, the
  // turns of one trip stand one after another with nothing between them, and the
  // branch a `continue` takes lands on the trip counter rather than on the next
  // turn: the counter never moves, the trip ends after its first turn, and this
  // loop answered zero rather than the sum of the even turns.
  const header = "head";
  const fn = subject(I32, {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("0", I32),
          to: number("8", I32),
          inclusive: false,
          down: false,
          step: null,
          header,
          exit: "out",
          body: {
            id: "body",
            releases: [],
            statements: [
              {
                k: "if",
                line: 3,
                condition: {
                  k: "compare", type: { kind: "primitive", name: "bool" }, op: "eq", operand: I32,
                  left: local("i", I32), right: number("3", I32),
                },
                then: { id: "arm", releases: [], statements: [], terminator: { k: "jump", target: header, releases: [] } },
                otherwise: null,

              },
              { k: "set", name: "total", op: "+=", value: local("i", I32), line: 4 },
            ],
            terminator: { k: "next" },
          },
        },
      },
    ],
    releases: [],
    terminator: { k: "return", value: local("total", I32) },
  });
  // The sum of every turn but the one the `continue` skips.
  assert.equal(await lowered(fn, (name) => `printf("%d", ${name}());`), "25");
});

test("a quotient by a power of two is a product by its reciprocal", async () => {
  // Both forms are the same number, so what the test reads is the instruction:
  // a division is three times the latency of a multiply and is not pipelined,
  // and the quotient is usually on a chain the next turn waits for.
  const parameter = [{ kind: "value", name: "x", mutable: false, type: F64 }] as const;
  const quotient = (right: string) =>
    subject(F64, handsBack({ k: "arith", type: F64, op: "div", left: local("x", F64), right: number(right) }), [...parameter]);
  const instructions = await emitted(quotient("16777216"));
  assert.match(instructions, /\bmulsd\b/, "the reciprocal is carried by the instruction");
  assert.doesNotMatch(instructions, /\bdivsd\b/, "nothing divides where a multiply answers");

  // A divisor that is not a power of two has no reciprocal that is exact, so it
  // is left as the division it is.
  const third = quotient("3");
  assert.match(await emitted(third), /\bdivsd\b/);
  assert.equal(await lowered(third, (name) => `printf("%.17g", ${name}(1e300));`), (1e300 / 3).toExponential(16));
});


test("a loop whose body rounds is written out", async () => {
  // `Math.floor` is written as an instruction on the accumulator, so a body whose
  // only call is one has nothing in it that writing it out would duplicate but
  // arithmetic — which is the shape a modular addition keeps its limbs in, where
  // every turn rounds once. Counting a rounding as a call left that loop rolled,
  // and rolled it kept the counter a double in a register, converted it to an
  // index on every element it reached, and spent a test and a step per turn.
  const rounded = subject(F64, {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: F64,
          from: number("0"),
          to: number("11"),
          inclusive: false,
          down: false,
          step: null,
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "let", slot: { kind: "value", name: "whole", mutable: true, type: F64 }, value: { k: "call", type: F64, call: floorCall(local("i")) }, line: 3 },
              { k: "set", name: "total", op: "+=", value: local("whole"), line: 4 },
            ],
          },
        },
      },
    ],
    terminator: { k: "return", value: local("total") },
  });
  // The rounding is an instruction only where the target has it, and a target
  // that has not is one where the body calls and the loop is left rolled for the
  // other reason as well.
  const native = { ...TARGET, cpu: "skylake" };
  assert.equal(
    (await emitted(rounded, ["f", "g", "h9"], native)).match(/\broundsd\b/g)?.length,
    11,
    "a body that rounds once a turn is written out once a turn",
  );
  assert.equal(
    await lowered(rounded, (name) => `printf("%.17g", ${name}());`),
    "55",
    "the written-out body is still the sum of the eleven turnings",
  );
});

test("a loop that runs more than one trip still counts its trips", async () => {
  // A note about what the accumulator holds is a fact about the path that fell
  // through to where it was taken, and a loop header is reached again on its
  // second trip with whatever the body left behind. Reading the trip counter
  // where the note says it already is makes the loop answer its first trip over
  // and over: `fZero` over eleven limbs spun in a secp256k1 that never finished.
  // The trip count here is what a written-out body cannot fold into the
  // instructions, because the same eleven turns are written once and run twice.
  const twice = subject(I32, {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "seen", mutable: true, type: I32 }, value: number("0", I32), line: 1 },
      {
        k: "loop",
        line: 2,
        loop: {
          kind: "counted",
          variable: "i",
          type: I32,
          from: number("0", I32),
          to: number("22", I32),
          inclusive: false,
          down: false,
          step: null,
          header: "head",
          exit: "out",
          body: {
            id: "body",
            releases: [],
            terminator: { k: "next" },
            statements: [{ k: "set", name: "seen", op: "+=", value: number("1", I32), line: 3 }],
          },
        },
      },
    ],
    terminator: { k: "return", value: local("seen", I32) },
  });
  assert.equal(
    await lowered(twice, (name) => `printf("%d", ${name}());`),
    "22",
    "a written-out body of eleven turns is run for both trips and answers all twenty-two",
  );
});

test("a name given a value is not read back out of the register it was given", async () => {
  // `let whole = floor(x)` and then a use of `whole` is one value, and the
  // general form makes it three: compute it into the accumulator, copy the
  // accumulator into the register the build gave the name, and copy that
  // register back into the accumulator to read it. A vector register to vector
  // register has a single port to issue from, so on a loop over a field value's
  // limbs those copies are measured against the loop's own arithmetic. The note
  // that answers the second read is about the value and not about the place it
  // was written, so it survives a statement boundary — a slot handed back is a
  // different value, and the identity on the note is what says so.
  const named = subject(F64, {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "whole", mutable: true, type: F64 }, value: { k: "call", type: F64, call: floorCall(local("x")) }, line: 1 },
      { k: "let", slot: { kind: "value", name: "scaled", mutable: true, type: F64 }, value: mul(local("whole"), number("2")), line: 2 },
    ],
    terminator: { k: "return", value: add(local("whole"), local("scaled")) },
  });
  const parameter = [{ kind: "value", name: "x", mutable: false, type: F64 }] as const;
  // The value is rounded once and read three times, and a read that the note
  // answers is no instruction at all — so the copies out of the register the
  // general form makes are what is left to count.
  const instructions = await emitted({ ...named, params: [...parameter] }, ["f", "g", "h9"], { ...TARGET, cpu: "skylake" });
  assert.equal(
    instructions.match(/roundsd/g)?.length,
    1,
    "the value is rounded once however many names read it",
  );
  // The multiply that reads the value is the instruction after the one that
  // wrote it: the note answers the read, so the copy back out of the register
  // the general form makes is not there. The read after the multiply is a
  // different question — the multiply took the accumulator and the note with it
  // — and is answered by a copy that is owed.
  assert.match(
    instructions,
    /roundsd[^\n]*\n[^\n]*movapd\s+%xmm0,%xmm3[^\n]*\n[^\n]*mulsd/,
    "the read that follows the write is answered without copying the value out of its own register",
  );
  assert.equal(
    Number(await lowered({ ...named, params: [...parameter] }, (name) => `printf("%.17g", ${name}(7.9));`)),
    3 * Math.floor(7.9),
    "the three reads are the one value the rounding answered",
  );
});

test("a name given the value another name holds is one copy", async () => {
  // `carry = whole` is a move between two registers the build gave names of its
  // own. The general form reads one into the accumulator and writes the
  // accumulator into the other, which is the same number by two instructions
  // instead of one — and the second of them is on the one port a vector move
  // issues from.
  const copied = subject(F64, {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "whole", mutable: true, type: F64 }, value: local("x"), line: 1 },
      { k: "let", slot: { kind: "value", name: "carry", mutable: true, type: F64 }, value: local("whole"), line: 2 },
    ],
    terminator: { k: "return", value: add(local("whole"), local("carry")) },
  });
  const parameter = [{ kind: "value", name: "x", mutable: false, type: F64 }] as const;
  const withParameter = { ...copied, params: [...parameter] };
  const instructions = await emitted(withParameter);
  const directCopies = instructions.match(/\bmov(?:apd|sd)\s+%xmm[1-9]\d*,%xmm[1-9]\d*/g) ?? [];
  assert.ok(directCopies.length >= 1, `the copy is a direct register move:\n${instructions}`);
  assert.doesNotMatch(
    instructions,
    /\bmov(?:apd|sd)\s+%xmm[1-9]\d*,%xmm0\n[^\n]*\n[^\n]*mov(?:apd|sd)\s+%xmm0,%xmm[1-9]\d*/,
    "the copy does not go through the accumulator",
  );
  assert.equal(
    Number(await lowered(withParameter, (name) => `printf("%.17g", ${name}(2.5));`)),
    5,
    "the copy is the value it copied",
  );
});

test("a comparison reads the element it is compared against where it lies", async () => {
  // `a[i] > b[i]` is a read of one element and a comparison against the other,
  // and `UCOMISD` reads its source and writes no register but the flags. The
  // general form holds one side in a register or a slot and reads the other out
  // of that, which is three instructions and a register move a comparison does
  // not need. The side in memory is the left one, because the right one is
  // already in the destination the general form compares out of: naming the
  // memory as the source compares the two sides in the same order and leaves
  // every condition after it as it was.
  const compared = (op: "lt" | "le" | "gt" | "ge" | "eq" | "ne") =>
    subject(
      BOOL,
      {
        id: "entry",
        releases: [],
        statements: [
          {
            k: "let",
            slot: { kind: "value", name: "answer", mutable: true, type: BOOL },
            value: { k: "compare", type: BOOL, op, operand: F64, left: at("a", local("i")), right: at("b", local("i")) },
            line: 1,
          },
        ],
        terminator: { k: "return", value: local("answer", BOOL) },
      },
      [
        { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
        { kind: "value", name: "b", mutable: false, type: ARRAY_OF_F64 },
        { kind: "value", name: "i", mutable: false, type: I64 },
      ],
    );
  const driver = (left: number, right: number) => (name: string) => [
    `  double a[1];`,
    `  double b[1];`,
    `  a[0] = ${Number.isNaN(left) ? "(0.0/0.0)" : left};`,
    `  b[0] = ${Number.isNaN(right) ? "(0.0/0.0)" : right};`,
    `  printf("%d", ${name}(a, 1, b, 1, 0));`,
  ].join("\n");

  for (const op of ["lt", "le", "gt", "ge", "eq", "ne"] as const) {
    const instructions = await emitted(compared(op), ["f", "g", "h9"]);
    assert.match(
      instructions,
      /ucomisd\s+\(%\w+,%\w+,8\),%xmm0/,
      `${op}: the element is the operand of the comparison rather than a copy of it`,
    );
    assert.doesNotMatch(
      instructions,
      /movs?d?\s+%xmm[0-9]+,%xmm[0-9]+/,
      `${op}: neither side of the comparison is copied between registers to be read`,
    );
  }
  // Every operator, on the two cases that separate them: an ordered pair, and a
  // value that is not a number. A comparison against one is false whichever way
  // it is read, and `!=` is the operator where it really is different.
  const expected: Record<string, [number, number, string][]> = {
    lt: [[1, 2, "1"], [2, 1, "0"], [1, 1, "0"], [0, 0, "0"], [NaN, 0, "0"], [0, NaN, "0"]],
    le: [[1, 2, "1"], [2, 1, "0"], [1, 1, "1"], [0, 0, "1"], [NaN, 0, "0"], [0, NaN, "0"]],
    gt: [[2, 1, "1"], [1, 2, "0"], [1, 1, "0"], [0, 0, "0"], [NaN, 0, "0"], [0, NaN, "0"]],
    ge: [[2, 1, "1"], [1, 2, "0"], [1, 1, "1"], [0, 0, "1"], [NaN, 0, "0"], [0, NaN, "0"]],
    eq: [[1, 1, "1"], [1, 2, "0"], [NaN, 0, "0"], [0, NaN, "0"]],
    ne: [[1, 1, "0"], [1, 2, "1"], [NaN, 0, "1"], [0, NaN, "1"]],
  };
  for (const [op, cases] of Object.entries(expected)) {
    for (const [left, right, answer] of cases) {
      const notNumbers = Number.isNaN(left) || Number.isNaN(right);
      assert.equal(
        await lowered(compared(op as "lt"), driver(left, right)),
        answer,
        `${op}(${left}, ${right})${notNumbers ? " with a value that is not a number" : ""}`,
      );
    }
  }
});

test("a sum is written from the side the accumulator already holds", async () => {
  // A sum takes its sides either way round, so the one the accumulator holds is
  // the one the operation is written from and the register the other is in is the
  // one the instruction names. A limb arithmetic is the shape that needs it: the
  // limb is bound to a name and the carry is read out of a register the build
  // gave it, and asking for the limb instead was a move out of the register the
  // statement before it had written the limb into. Both orders are the same
  // number, and a lowering that asked for the wrong side answers the limb alone.
  const carry: SemanticSlot = { kind: "value", name: "carry", mutable: true, type: I64 };
  const limb: SemanticSlot = { kind: "value", name: "limb", mutable: false, type: I64 };
  // The limb is written out first, so the accumulator holds it when the carry is
  // added, however the sum is written.
  for (const [left, right] of [["limb", "carry"], ["carry", "limb"]]) {
    const bound: SemanticBlock = {
      id: "entry", releases: [],
      statements: [{ k: "let", slot: { kind: "value", name: "kept", mutable: true, type: I64 }, value: local(left, I64), line: 1 }],
      terminator: { k: "return", value: { k: "arith", type: I64, op: "add", left: local("kept", I64), right: local(right, I64) } },
    };
    assert.equal(
      await lowered(subject(I64, bound, [carry, limb]), (name) => `printf("%lld", ${name}(4, 3));`),
      "7",
      `the limb and the carry, written ${left} then ${right}`,
    );
  }
});

test("a shift over a value the build gave a register of its own is written in that register", async () => {
  // The accumulator is where a whole number is read and written through, so a
  // shift over a name that has a register of its own was a load, a shift and a
  // store where a shift and a store are the same number. The carry a limb
  // arithmetic hands the next limb is that shape: `carry = sum >> 24` over a
  // `sum` in a register. The width the two are read at has to agree, or the
  // shift is of a narrower number than the one the source wrote.
  const wide: SemanticSlot = { kind: "value", name: "sum", mutable: true, type: I64 };
  const shifted: SemanticBlock = {
    id: "entry", releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "kept", mutable: true, type: I64 }, value: local("sum", I64), line: 1 },
      { k: "set", name: "sum", op: "=", value: { k: "arith", type: I64, op: "shr", left: local("kept", I64), right: number("24", I64) }, line: 2 },
    ],
    terminator: { k: "return", value: local("sum", I64) },
  };
  // A limb read as an i32 is a value the wider slot holds read at the narrower
  // width, so the shift is taken at that width: 1 shifted down by 24 answers 0,
  // and a shift written at the width of the slot would answer whatever the
  // upper half of it held.
  const narrow: SemanticSlot = { kind: "value", name: "n", mutable: true, type: I32 };
  const narrowed: SemanticBlock = {
    id: "entry", releases: [],
    statements: [
      { k: "let", slot: { kind: "value", name: "kept", mutable: true, type: I32 }, value: local("n", I32), line: 1 },
      { k: "set", name: "n", op: "=", value: { k: "arith", type: I32, op: "shr", left: local("kept", I32), right: number("24", I32) }, line: 2 },
    ],
    terminator: { k: "return", value: local("n", I32) },
  };
  assert.equal(
    await lowered(subject(I64, shifted, [wide]), (name) => `printf("%lld", ${name}((long long)1 << 40));`),
    "65536",
    "the shift is of the number the whole holds",
  );
  assert.equal(
    await lowered(subject(I32, narrowed, [narrow]), (name) => `printf("%d", ${name}(1));`),
    "0",
    "the shift is of the number at the width it is read at",
  );
});

test("a counter of a loop over buffers keeps its register away from the buffers", async () => {
  // A counter the body reaches only as an index is counted in a whole-number
  // register of its own, and that register is taken before the names of the
  // body are weighed for one: a function with several buffers had all four
  // preserved registers given to the buffers and its counters left in the frame
  // to be converted on every element they reached. Two values in one register is
  // two values in one piece of memory, so the answer the loop computes is what
  // this checks.
  const arrays = Array.from({ length: 5 }, () => ({ kind: "array" as const, of: F64, length: 8 }));
  const params: SemanticSlot[] = arrays.map((type, at) => ({ kind: "value", name: `v${String(at)}`, mutable: false, type }));
  const element = (of: SemanticValue, index: SemanticValue): SemanticValue => ({ k: "element", type: F64, of, index });
  const at = (name: string): SemanticValue => ({ k: "local", type: arrays[0] as SemanticType, name });
  const counted = (name: string, value: SemanticValue): SemanticStatement => ({
    k: "set", name, op: "+=", value, line: 4,
  });
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [
      counted("total", element(at("v0"), local("i", F64))),
      counted("total", element(at("v1"), local("i", F64))),
      counted("total", element(at("v2"), local("i", F64))),
      counted("total", element(at("v3"), local("i", F64))),
      counted("total", element(at("v4"), local("i", F64))),
    ],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        {
          k: "loop",
          line: 3,
          loop: {
            kind: "counted", variable: "i", type: F64,
            from: number("0"), to: number("8"), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    params,
  );
  // Every array holds n at index n, so the five sums over eight are each 28.
  assert.equal(
    await lowered(fn, (name) => `{ double a[8]={0,1,2,3,4,5,6,7}; printf("%g", ${name}(a, 8, a, 8, a, 8, a, 8, a, 8)); }`),
    "140",
    "five arrays of eight elements each",
  );
});

test("a compound assignment is written in the register the name has", async () => {
  // A name the build gave a register of its own is written in that register:
  // the value the name is given is in the accumulator and the name's own value
  // is in the register, so the operation is the one instruction that writes the
  // register from the accumulator. A difference is not commutative — the name
  // has to be on the left of it, and writing the other way round answers the
  // difference the other way about.
  //
  // The name is read and written often enough to be given a register, which is
  // what puts it in one: a name the census does not weigh is left in the frame
  // and the general form is what is written for it.
  const cases: { name: string; op: SemanticAssignOp; type: SemanticType; start: string; value: string; expected: string; written: RegExp }[] = [
    // A number the program wrote out is the instruction's own operand, read from
    // the read-only data: it never passes through the accumulator, so what is
    // written is the one instruction with the literal beside it as well as the
    // one with the accumulator.
    { name: "a float added", op: "+=", type: F64, start: "10", value: "3", expected: "25", written: /addsd\s+(%xmm0|0x[0-9a-f]+\(%rip\)),%xmm\d+/ },
    { name: "a float taken away", op: "-=", type: F64, start: "10", value: "3", expected: "-5", written: /subsd\s+(%xmm0|0x[0-9a-f]+\(%rip\)),%xmm\d+/ },
    { name: "a float multiplied", op: "*=", type: F64, start: "10", value: "3", expected: "2430", written: /mulsd\s+(%xmm0|0x[0-9a-f]+\(%rip\)),%xmm\d+/ },
    { name: "a whole number added", op: "+=", type: I64, start: "10", value: "3", expected: "25", written: /add\s+(\$0x3|%rax),%r[a-z0-9]+/ },
    { name: "a whole number taken away", op: "-=", type: I64, start: "10", value: "3", expected: "-5", written: /sub\s+(\$0x3|%rax),%r[a-z0-9]+/ },
    { name: "a whole number multiplied", op: "*=", type: I64, start: "10", value: "3", expected: "2430", written: /imul\s+(\$0x3|%rax),%r[a-z0-9]+/ },
  ];
  for (const entry of cases) {
    // Five turns of the loop, so the name is written five times and read once:
    // the census weighs a write in a loop above a write on a straight line, and
    // that is what gives the name a register.
    const body: SemanticBlock = {
      id: "body",
      releases: [],
      terminator: { k: "next" },
      statements: [{ k: "set", name: "total", op: entry.op, value: number(entry.value, entry.type), line: 2 }],
    };
    const fn = subject(
      entry.type,
      {
        id: "entry",
        releases: [],
        statements: [
          { k: "let", slot: { kind: "value", name: "total", mutable: true, type: entry.type }, value: number(entry.start, entry.type), line: 1 },
          {
            k: "loop",
            line: 2,
            loop: {
              kind: "counted", variable: "i", type: I64,
              from: number("0", I64), to: number("5", I64), inclusive: false, down: false, step: null,
              header: "b1", exit: "entry", body,
            },
          },
        ],
        terminator: { k: "return", value: local("total", entry.type) },
      },
      [],
    );
    const printed = await lowered(fn, (name) => `printf("%lld", (long long)${name}());`);
    assert.equal(printed, entry.expected, entry.name);
    const code = await instructions(fn);
    assert.match(code, entry.written, `${entry.name} is written at the register the name has`);
  }
});

test("a compound assignment in a register is the one instruction that writes it", async () => {
  // The compound assignment of a name that has a register of its own is written
  // as the instruction that writes that register from the accumulator. The
  // general form writes the value down, reads the name out and reads the value
  // back out again, and the difference is four instructions against one on every
  // turn of every loop that accumulates.
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [{ k: "set", name: "total", op: "+=", value: local("v"), line: 2 }],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted", variable: "i", type: I64,
            from: number("0", I64), to: number("5", I64), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [{ kind: "value", name: "v", mutable: false, type: F64 }],
  );
  const code = await instructions(fn);
  // The name is in a register of its own, so the addition is written at that
  // register with the accumulator as its operand: the general form writes the
  // accumulator into the register afterwards, and reads the name into the
  // scratch before it.
  assert.match(code, /addsd\s+%xmm0,%xmm\d+/, "the addition is written at a register");
  assert.doesNotMatch(code, /addsd\s+%xmm\d+,%xmm0/, "the addition is not written at the accumulator");
});

test("a counter the loop reads as a number is kept in a register", async () => {
  // A counter the body reaches only as an index is counted in whole numbers,
  // and where the loop cannot be counted that way the double is the counter the
  // test compares — which the test reads on every turn. The counter is then
  // given a register of its own: in the frame it is a load and a store on every
  // turn, and the load is on the path the loop carries its counter along.
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [
      { k: "set", name: "total", op: "+=", value: number("1"), line: 2 },
      { k: "setElement", buffer: "values", index: local("i", F64), op: "=", value: number("1"), line: 2 },
    ],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted", variable: "i", type: F64,
            from: number("0"), to: local("n"), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [{ kind: "value", name: "values", mutable: false, type: { kind: "array", of: F64, length: 8 } }, { kind: "value", name: "n", mutable: false, type: F64 }],
  );
  assert.equal(
    await lowered(fn, (name) => `{ double a[8]={0,0,0,0,0,0,0,0}; printf("%g", ${name}(a, 8, 8.0)); }`),
    "8",
    "the loop turns as many times as its bound says",
  );
  const code = await instructions(fn);
  // The counter is stepped where it lies, so the turn adds to a register rather
  // than to a double read out of the frame.
  assert.match(code, /addsd\s+0x[0-9a-f]+\(%rip\),%xmm\d+/, "the counter is stepped in a register");
});

test("the bound of a loop of doubles is held in a register", async () => {
  // The test of a loop of doubles needs the bound in a register: the
  // instruction that compares two doubles takes one of them as its destination
  // and the other as its source, and the condition that answers "less than"
  // without the parity bit needs the larger side in the destination. A bound
  // in the frame is read into the scratch first, which is a second instruction
  // on every turn of the loop.
  //
  // The body is two statements, so the loop is written the general way and the
  // bound is the one it holds.
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [
      { k: "set", name: "total", op: "+=", value: local("v"), line: 2 },
      { k: "set", name: "total", op: "+=", value: number("1"), line: 3 },
    ],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted", variable: "i", type: F64,
            from: number("0"), to: local("n"), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [{ kind: "value", name: "v", mutable: false, type: F64 }, { kind: "value", name: "n", mutable: false, type: F64 }],
  );
  assert.equal(
    await lowered(fn, (name) => `printf("%g", ${name}(2.5, 4.0));`),
    "14",
    "the loop turns as many times as its bound says",
  );
  const code = await instructions(fn);
  // The bound is not read out of the frame into the scratch before the test.
  assert.doesNotMatch(
    code,
    /movsd\s+0x[0-9a-f]+\(%rsp\),%xmm1\s*\n\s*[0-9a-f]+:\s*ucomisd/,
    "the bound is not read into the scratch on every turn",
  );
});

test("a loop that adds a progression counts the progression", async () => {
  // `sum += i * 2 + 1` over a counter is a sum of an arithmetic progression, and
  // the progression can be counted: the counter the loop counts is the
  // progression itself, moved by the step of the progression, and the bound it
  // stops at is the bound the progression stops at. The turn is then the
  // addition of the counter to the accumulator and nothing else.
  //
  // The progression has to be a whole number of steps for the two to be the
  // same number, and the arithmetic of the turn has to be exact over the whole
  // of the range the counter takes — which is why the bound has to be a number
  // the program wrote out.
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [
      { k: "set", name: "total", op: "+=", value: add(mul(local("i", I64), number("2")), number("1")), line: 2 },
    ],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted", variable: "i", type: I64,
            from: number("0", I64), to: number("10", I64), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [],
  );
  // The sum of the odd numbers up to nineteen: a hundred.
  assert.equal(await lowered(fn, (name) => `printf("%g", ${name}());`), "100", "the sum is the sum of the progression");
  const code = await instructions(fn);
  // The progression is counted, so the turn multiplies nothing and adds no
  // offset: the counter is the number the turn adds.
  assert.doesNotMatch(code, /\bmulsd\b/, "the progression is not multiplied out on every turn");
});

test("a loop that adds a progression over a bound it does not know is left alone", async () => {
  // The arithmetic of the turn has to be exact over the whole of the range the
  // counter takes, and a bound the program wrote is a range nothing knows at
  // the time the program is compiled. The loop is written as it was.
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [
      { k: "set", name: "total", op: "+=", value: add(mul(local("i", I64), number("2")), number("1")), line: 2 },
    ],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted", variable: "i", type: I64,
            from: number("0", I64), to: local("n", I64), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [{ kind: "value", name: "n", mutable: false, type: I64 }],
  );
  assert.equal(
    await lowered(fn, (name) => `printf("%g", ${name}(10));`),
    "100",
    "the sum is the sum of the progression",
  );
  const code = await instructions(fn);
  assert.match(code, /\bmulsd\b/, "the progression is multiplied out on every turn");
});

test("a loop inside a loop that holds its bound leaves the bound alone", async () => {
  // A bound held in a register is held for as long as its loop runs, and
  // everything written inside that loop has to leave it alone. The inner loop
  // is written a vector at a time, and the registers it borrows are not the one
  // the outer loop is holding its bound in.
  const inner: SemanticBlock = {
    id: "b3",
    releases: [],
    terminator: { k: "next" },
    statements: [{ k: "set", name: "total", op: "+=", value: mul(at("a", local("j")), number("2")), line: 5 }],
  };
  const outer: SemanticBlock = {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("outer") },
    statements: [
      { k: "let", slot: { kind: "value", name: "outer", mutable: true, type: F64 }, value: number("0"), line: 2 },
      {
        k: "loop",
        line: 3,
        loop: {
          kind: "counted", variable: "i", type: F64,
          from: number("0"), to: local("n"), inclusive: false, down: false, step: null,
          header: "b1", exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 4 },
              {
                k: "loop",
                line: 5,
                loop: {
                  kind: "counted", variable: "j", type: F64,
                  from: number("0"), to: local("m"), inclusive: false, down: false, step: null,
                  header: "b3", exit: "b2", body: inner,
                },
              },
              { k: "set", name: "outer", op: "+=", value: local("total"), line: 6 },
            ],
          },
        },
      },
    ],
  };
  const fn = subject(F64, outer, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: F64 },
    { kind: "value", name: "m", mutable: false, type: F64 },
  ]);
  const code = await instructions(fn);
  assert.match(code, /\bmovups\b/, "the inner loop is written a vector at a time");
  // Two turns of the outer loop, each summing the four elements of the array
  // doubled: twenty each, and forty in all.
  assert.equal(
    await lowered(fn, (name) => `{ double a[4]={1,2,3,4}; printf("%g", ${name}(a, 4, 2.0, 4.0)); }`),
    "40",
    "the outer loop counts its turns and the inner one its own",
  );
});

test("a compound assignment of a name to itself is the number twice", async () => {
  // The value the name is given is the name itself, so the operation reads the
  // name and writes it: the answer is the number twice. The register the name
  // has holds the number, and the accumulator holds a copy of it, and the
  // operation writes the register from the accumulator.
  const body: SemanticBlock = {
    id: "body",
    releases: [],
    terminator: { k: "next" },
    statements: [{ k: "set", name: "total", op: "+=", value: local("total"), line: 2 }],
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("3"), line: 1 },
        {
          k: "loop",
          line: 2,
          loop: {
            kind: "counted", variable: "i", type: I64,
            from: number("0", I64), to: number("4", I64), inclusive: false, down: false, step: null,
            header: "b1", exit: "entry", body,
          },
        },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [],
  );
  // Three doubled four times over: 3, 6, 12, 24, 48.
  assert.equal(await lowered(fn, (name) => `printf("%g", ${name}());`), "48", "the name is added to itself");
});

test("a conversion does not wait for what the register held", async () => {
  // The instruction that converts a whole number to a double writes the low
  // half of the register it writes into and leaves the half above it as it was,
  // so it waits for whatever last wrote there. In a loop that is the arithmetic
  // of the turn before, and the loop runs at a third of the speed it could.
  // Clearing the register first says the answer does not depend on what was
  // there.
  const fn = subject(F64, handsBack({ k: "arith", type: F64, op: "mul", left: local("v", I64), right: number("2") }), [
    { kind: "value", name: "v", mutable: false, type: I64 },
  ]);
  const code = await instructions(fn);
  assert.match(code, /pxor\s+%xmm\d+,%xmm\d+/, "the register is cleared before the conversion");
  assert.match(code, /cvtsi2sd\s+%rax,%xmm\d+/, "the conversion is written");
});

test("a packed loop reads a constant in one instruction", async () => {
  // The instruction that puts a number in both halves of a vector register is a
  // second one — the load and the interleave — and a loop that multiplies by
  // the same number on every turn pays for it on every turn. The number is
  // laid down in both halves of a pair in the read-only data instead, and read
  // from there in one instruction.
  const fn = sumSubject((i) => mul(at("a", i), number("2")));
  const code = await instructions(fn);
  assert.match(code, /\bmovaps\b[^\n]*\(%rip\)/, "the pair is read in one instruction");
  // The one interleave left is the pair of counters the loop counts on, which
  // is laid out once before the loop; the constant under the multiplication is
  // read out of the data in both of its halves.
  assert.equal((code.match(/\bunpcklpd\b/g) ?? []).length, 1, "the constant is not interleaved with itself");
});

test("a field is read through the register its object is in", async () => {
  // An object the build gave a register of its own is read through that
  // register: the address of the field is the register and a displacement,
  // where the general form copies the object into the accumulator first. The
  // copy is on every field of every object the program walks.
  const point: SemanticSlot = { kind: "value", name: "point", mutable: false, type: { kind: "ref", of: null, name: "Point" } };
  const pointLayout: ObjectLayout = {
    name: "Point",
    size: 16,
    align: 8,
    fields: [{ name: "x", type: "f64", offset: 0 }, { name: "y", type: "f64", offset: 8 }],
  };
  const field = (name: string): SemanticValue => ({
    k: "loadField",
    type: F64,
    object: local("point", { kind: "ref", of: null, name: "Point" }),
    layout: "Point",
    field: name,
  });
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 1 },
        // The object is read often enough to be given a register of its own,
        // which is what puts the field's address in that register.
        { k: "set", name: "total", op: "+=", value: field("x"), line: 1 },
        { k: "set", name: "total", op: "+=", value: field("x"), line: 2 },
        { k: "set", name: "total", op: "+=", value: field("x"), line: 3 },
        { k: "set", name: "total", op: "+=", value: field("x"), line: 4 },
      ],
      terminator: { k: "return", value: local("total") },
    },
    [point],
    { Point: pointLayout },
  );
  const code = await instructions(fn);
  // The field is read at the register the object is in, and the object is not
  // copied into the accumulator first.
  assert.match(code, /movsd\s+-?0x[0-9a-f]*\(%r[a-z0-9]+\),%xmm\d+/, "the field is read through the object's register");
  assert.doesNotMatch(code, /mov\s+%r[a-z0-9]+,%rax\s*\n\s*mov\s+\(%rax\)/, "the object is not copied into the accumulator first");
});

test("an object literal is filled in through the register it is kept in", async () => {
  // The register an object is filled in is one the convention asks a callee to
  // leave alone, so a call does not take it. Only an allocation does, and the
  // slot the object was kept in is read only where a field's value allocates:
  // where none does, the slot was written and never read.
  const objects: Record<string, ObjectLayout> = {
    Point: { name: "Point", size: 16, align: 8, fields: [{ name: "x", type: "f64", offset: 0 }, { name: "y", type: "f64", offset: 8 }] },
  };
  const fn = subject(
    F64,
    {
      id: "entry",
      releases: [],
      statements: [
        {
          k: "let",
          slot: { kind: "value", name: "point", mutable: true, type: { kind: "ref", of: null, name: "Point" } },
          value: {
            k: "newObject",
            type: { kind: "ref", of: null, name: "Point" },
            layout: "Point",
            fields: [
              { name: "x", value: number("1.5") },
              { name: "y", value: number("2.5") },
            ],
          },
          line: 1,
        },
      ],
      terminator: { k: "return", value: local("point", { kind: "ref", of: null, name: "Point" }) },
    },
    [],
  );
  fn.objects = objects;
  const code = await instructions(fn);
  // The object is kept in a register, and the slot it was kept in is not
  // written, because nothing reads it: no field of it allocates.
  assert.match(code, /mov\s+%rax,%r15/, "the object is kept in the register it is filled in");
  assert.doesNotMatch(code, /mov\s+%rax,0x[0-9a-f]+\(%rsp\)/, "the slot the object was kept in is not written");
});

test("a number beside a text is the test, and the text is the value", async () => {
  // `&&` and `||` hand back one of their arms rather than a truth, so what
  // they are written as is the type of the arm they hand back. An arm that is
  // a number is the test that decides whether the other arm is handed back,
  // and the other arm is a text: the number is the test, and the text is the
  // value the operator is written as. The number that answers is written as
  // the text of that number.
  const fn = subject(
    TEXT,
    {
      id: "entry",
      releases: [],
      statements: [
        {
          k: "let",
          slot: { kind: "text", name: "name", mutable: true, boxed: true },
          value: { k: "logical", type: TEXT, op: "or", left: local("n", F64), right: { k: "text", type: TEXT, parts: [{ k: "text", text: "none" }] } },
          line: 1,
        },
      ],
      terminator: { k: "return", value: local("name", TEXT) },
    },
    [{ kind: "value", name: "n", mutable: false, type: F64 }],
  );
  // A number that holds is the text of that number, and a number that does
  // not hold is the text beside it.
  assert.equal(await lowered(fn, (name) => `printf("%s", ${name}(0.0));`), "none", "a number that does not hold hands back the text");
  assert.equal(await lowered(fn, (name) => `printf("%s", ${name}(42.0));`), "42", "a number that holds hands back the text of that number");
});

/* -------------------------------------------------------------------------- */
/* Packed weighted division under AVX-512                                     */
/* -------------------------------------------------------------------------- */

/**
 * The loop the weighted form leaves behind, written out by hand so the packed
 * path can be asked for directly: `total += a[j] / weight; weight += step;
 * step += 1` over a counter of whole numbers.
 */
function packedWeightedSubject(): SemanticFunction {
  const counter = (name: string): SemanticValue => local(name, I64);
  return subject(F64, {
    id: "entry",
    releases: [],
    terminator: { k: "return", value: local("total") },
    statements: [
      { k: "let", slot: { kind: "value", name: "total", mutable: true, type: F64 }, value: number("0"), line: 2 },
      { k: "let", slot: { kind: "value", name: "weight", mutable: true, type: F64 }, value: number("1"), line: 3 },
      { k: "let", slot: { kind: "value", name: "step", mutable: true, type: F64 }, value: number("1"), line: 4 },
      {
        k: "loop",
        line: 5,
        loop: {
          kind: "counted",
          variable: "j",
          type: I64,
          from: number("0", I64),
          to: local("n", I64),
          inclusive: false,
          down: false,
          step: null,
          header: "b1",
          exit: "entry",
          body: {
            id: "b2",
            releases: [],
            terminator: { k: "next" },
            statements: [
              {
                k: "set",
                name: "total",
                op: "+=",
                line: 6,
                value: divide(wholeElement("a", counter("j")), local("weight")),
              },
              { k: "set", name: "weight", op: "+=", line: 7, value: local("step") },
              { k: "set", name: "step", op: "+=", line: 8, value: number("1") },
            ],
          },
        },
      },
    ],
  }, [
    { kind: "value", name: "a", mutable: false, type: ARRAY_OF_F64 },
    { kind: "value", name: "n", mutable: false, type: I64 },
  ]);
}

const AVX512: TargetSpec = { ...TARGET, features: ["avx512f"] };

test("a weight the loop maintains is divided eight elements at a time under AVX-512", async () => {
  const fn = packedWeightedSubject();
  const text = await emitted(fn, ["f", "g", "h9"], AVX512);
  assert.match(text, /\bvdivpd\b/, "eight divisions is one packed instruction");
  assert.match(text, /\bvbroadcastsd\b/, "the weight the turns divide by is broadcast to every lane");
  assert.match(text, /\bvmovupd\b/, "eight elements are read in one unaligned load");
});

test("without AVX-512 the same loop is written one division at a time", async () => {
  const fn = packedWeightedSubject();
  const text = await emitted(fn, ["f", "g", "h9"], TARGET);
  assert.doesNotMatch(text, /\bvdivpd\b/, "no packed division without the feature");
  assert.match(text, /\bdivsd\b/, "the turns divide one at a time");
});

test("the packed loop keeps the additions in the order the source wrote them", async () => {
  const fn = packedWeightedSubject();
  const text = await emitted(fn, ["f", "g", "h9"], AVX512);
  // Eight quotients are stored and read back one lane at a time, so the
  // additions into the accumulator are one per lane in the order the turns
  // came, and never a horizontal fold.
  const additions = (text.match(/\baddsd\b/g) ?? []).length;
  assert.ok(additions >= 8, `eight quotients are added one at a time, found ${additions}`);
  assert.doesNotMatch(text, /\bhaddpd\b/, "no horizontal fold reorders the additions");
  assert.doesNotMatch(text, /\bvhaddpd\b/, "no horizontal fold reorders the additions");
});

/* -------------------------------------------------------------------------- */
/* A wide kernel call and the slots it reads and writes                        */
/* -------------------------------------------------------------------------- */

const U256: SemanticType = { kind: "primitive", name: "u256" };
const U64W: SemanticType = { kind: "primitive", name: "u64" };
const WIDE_P = 115792089237316195423570985008687907853269984665640564039457584007908834671663n;

/** A wide number built from its four 64 bit limbs, which is how one is written. */
function wideOf(value: bigint): SemanticValue {
  const args: SemanticValue[] = [];
  for (let at = 0; at < 4; at += 1) {
    args.push(number(((value >> BigInt(at * 64)) & 0xffffffffffffffffn).toString(), U64W));
  }
  return {
    k: "call", type: U256,
    call: {
      callee: "u256_from_u64x4", builtin: true,
      signature: { name: "u256_from_u64x4", symbol: "u256_from_u64x4", params: [{ name: "l0", type: "u64" }, { name: "l1", type: "u64" }, { name: "l2", type: "u64" }, { name: "l3", type: "u64" }], returns: "u256" },
      args, argTypes: [U64W, U64W, U64W, U64W], returns: U256,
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

/** The hex limbs of a wide number, as the driver prints them. */
function wideLimbs(value: bigint): string {
  const limbs: string[] = [];
  for (let at = 3; at >= 0; at -= 1) limbs.push(((value >> BigInt(at * 64)) & 0xffffffffffffffffn).toString(16));
  return limbs.join(",");
}

/** A driver that calls the function and prints its four limbs in hex. */
function wideDriver(name: string): string {
  return `blaze_u256 answer = ${name}(); printf("%llx,%llx,%llx,%llx", (unsigned long long)answer.limbs[3], (unsigned long long)answer.limbs[2], (unsigned long long)answer.limbs[1], (unsigned long long)answer.limbs[0]);`;
}

test("a modular multiply by two is the doubling it is, and answers the same residue", async () => {
  // The formulas of an elliptic curve double a point on every turn, and the
  // multiply by two in them is the compiler's to answer with an addition. The
  // answer is checked against the product modulo the curve's prime, so the
  // rewrite is the same number and not just the same shape.
  const value = 12345n;
  const fn = optimizeSemanticFunction(wideSubjectOf(modularCall("u256_mul_mod", wideOf(2n), wideOf(value), wideOf(WIDE_P))));
  assert.equal(await lowered(fn, wideDriver), wideLimbs((2n * value) % WIDE_P));
  const text = await emitted(fn);
  assert.doesNotMatch(text, /u256_mul_mod/, "the multiply is not the kernel the code calls");
  // The modulus is the curve's prime, which the compiler read, so the
  // doubling is not a call at all: it is the four limb chain and the carry it
  // spends, written where the addition is.
  assert.doesNotMatch(text, /u256_add_mod/, "the doubling is not a call");
  assert.match(text, /^\s+[0-9a-f]+:\s+adc\s/m, "the doubling carries through its limbs");
});

test("a wide kernel answers four limbs, including the ones the reduction carried", async () => {
  // A product wider than one limb is the case the special-prime reduction
  // exists for, and the answer is read back limb by limb: a kernel that wrote
  // only the low limb, or the compiler that loaded only it, would pass a
  // one-limb test and fail this one.
  const value = 0x0123456789abcdefn;
  const fn = optimizeSemanticFunction(wideSubjectOf(modularCall("u256_mul_mod", wideOf(value), wideOf(value), wideOf(WIDE_P))));
  assert.equal(await lowered(fn, wideDriver), wideLimbs((value * value) % WIDE_P));
  assert.match(await emitted(fn), /u256_mul_mod/, "the kernel is the one the runtime provides");
});

test("a modular multiply by a count above three is the chain of additions it is, with a binding at every step", async () => {
  // Eight is three doublings only if each doubling is written down once and
  // read twice, which is what a binding does: the optimizer binds the value
  // and binds the chain's steps, so the turn is three additions rather than
  // the multiply's sixteen limb products or a tree of seven additions. The
  // value is a name of the body's, because a written-out one would be folded.
  const value = 0xdeadbeefcafebaben;
  const entry: SemanticBlock = {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", line: 1, slot: { kind: "value", name: "x", mutable: false, type: U256 }, value: wideOf(value) },
      { k: "let", line: 2, slot: { kind: "value", name: "p", mutable: false, type: U256 }, value: wideOf(WIDE_P) },
    ],
    terminator: { k: "return", value: modularCall("u256_mul_mod", wideOf(8n), local("x", U256), local("p", U256)) },
  };
  const fn = optimizeSemanticFunction({ ...wideSubjectOf(wideOf(0n)), entry });
  assert.equal(await lowered(fn, wideDriver), wideLimbs((8n * value) % WIDE_P));
  const text = await emitted(fn);
  assert.doesNotMatch(text, /u256_mul_mod/, "the multiply by eight is the additions it is");
  assert.match(text, /blaze_rt_u256_add_mod/, "the chain is the addition kernel's");
});

test("a modulus the compiler reads is lowered to the arithmetic of that prime", async () => {
  // P is 2^256 - c with c below 2^64, which is the shape whose reduction is a
  // word rather than the general bit-by-bit one. The modulus is a constant, so
  // the compiler is what knows it: a product is the special entry, and an
  // addition and a subtraction are the four limb chains they are rather than a
  // call that works out which kind of modulus it was handed. The answers are
  // checked against the same arithmetic over the whole numbers, so a shape
  // that is faster and wrong is not a shape this test accepts.
  // Two pairs: the first carries out of the sum and needs the modulus folded
  // back in, the second subtracts a larger residue from a smaller one and
  // borrows. The limb chains spend a carry and a borrow, and a lowering that
  // cleared the register the carry travels on after the addition that set it
  // would answer the first pair wrong.
  const pairs: readonly (readonly [bigint, bigint])[] = [
    [WIDE_P - 1n, WIDE_P - 2n],
    [1n, WIDE_P - 1n],
  ];
  for (const [a, b] of pairs) {
    const sum = await lowered(optimizeSemanticFunction(wideSubjectOf(modularCall("u256_add_mod", wideOf(a), wideOf(b), wideOf(WIDE_P)))), wideDriver);
    assert.equal(sum, wideLimbs((a + b) % WIDE_P), `the sum of ${a} and ${b}`);
    const difference = await lowered(optimizeSemanticFunction(wideSubjectOf(modularCall("u256_sub_mod", wideOf(a), wideOf(b), wideOf(WIDE_P)))), wideDriver);
    assert.equal(difference, wideLimbs(((a - b) % WIDE_P + WIDE_P) % WIDE_P), `the difference of ${a} and ${b}`);
  }
  const sumText = await emitted(optimizeSemanticFunction(wideSubjectOf(modularCall("u256_add_mod", wideOf(1n), wideOf(WIDE_P - 1n), wideOf(WIDE_P)))));
  assert.doesNotMatch(sumText, /u256_add_mod/, "a modular addition of a constant prime is the limb chain it is");
  const differenceText = await emitted(optimizeSemanticFunction(wideSubjectOf(modularCall("u256_sub_mod", wideOf(1n), wideOf(WIDE_P - 1n), wideOf(WIDE_P)))));
  assert.doesNotMatch(differenceText, /u256_sub_mod/, "a modular subtraction of a constant prime is the limb chain it is");

  const a = 0x0123456789abcdeffedcba9876543210fedcba98765432100123456789abcdefn;
  const b = 0x0fedcba9876543210123456789abcdef0123456789abcdef0fedcba987654321n;
  const product = await lowered(optimizeSemanticFunction(wideSubjectOf(modularCall("u256_mul_mod", wideOf(a), wideOf(b), wideOf(WIDE_P)))), wideDriver);
  assert.equal(product, wideLimbs((a * b) % WIDE_P));
  const productText = await emitted(optimizeSemanticFunction(wideSubjectOf(modularCall("u256_mul_mod", wideOf(a), wideOf(b), wideOf(WIDE_P)))));
  assert.match(productText, /u256_mul_mod_special/, "the product is the reduction for a special prime");
});

test("a modulus that is not a constant keeps the general kernel", async () => {
  // The lowering may only take the special shape when the modulus is a value
  // the compiler read. A modulus that is a name is any modulus, so the entry
  // the runtime provides for every modulus is the one to call.
  const value = 0x0123456789abcdefn;
  const fn = optimizeSemanticFunction({
    name: "subject", symbol: "subject", params: [{ kind: "value", name: "p", mutable: false, type: U256 }], returns: U256,
    requires: [], ensures: [], effects: [], allocates: false, prints: false, readsArgv: false,
    objects: {}, calls: [],
    entry: {
      id: "entry", releases: [],
      statements: [],
      terminator: { k: "return", value: modularCall("u256_mul_mod", wideOf(value), wideOf(value), local("p", U256)) },
    },
  });
  assert.match(await emitted(fn), /u256_mul_mod\b/, "the general entry is the one a modulus the compiler did not read reaches");
  assert.doesNotMatch(await emitted(fn), /u256_mul_mod_special/, "a modulus that is a name is not proved to be a special prime");
});

/** A no-parameter function of a wide number that answers a value written out. */
function wideSubjectOf(value: SemanticValue): SemanticFunction {
  return {
    name: "subject", symbol: "subject", params: [], returns: U256,
    requires: [], ensures: [], effects: [], allocates: false, prints: false, readsArgv: false,
    objects: {}, calls: [], entry: handsBack(value),
  };
}

test("a wide kernel is handed the slots its operands live in and writes the slot it is bound to", async () => {
  // A modular operation in a loop reads names that outlive the statement, so the
  // address the kernel is handed can be the slot the name already sits in. The
  // three constructors below write four limbs each; if the kernel copied its
  // operands there would be twelve more stores before its call, and if it
  // copied its answer back there would be four more after it. Neither copy
  // changes what the program computes, and the answer is checked against the
  // same arithmetic done a limb at a time.
  const a = 0x0123456789abcdefn;
  const b = 0xfedcba9876543210n;
  const entry: SemanticBlock = {
    id: "entry",
    releases: [],
    statements: [
      { k: "let", line: 1, slot: { kind: "value", name: "a", mutable: false, type: U256 }, value: wideOf(a) },
      { k: "let", line: 2, slot: { kind: "value", name: "b", mutable: false, type: U256 }, value: wideOf(b) },
      { k: "let", line: 3, slot: { kind: "value", name: "p", mutable: false, type: U256 }, value: wideOf(WIDE_P) },
      {
        k: "let", line: 4, slot: { kind: "value", name: "r", mutable: false, type: U256 },
        value: modularCall("u256_mul_mod", local("a", U256), local("b", U256), local("p", U256)),
      },
      {
        k: "let", line: 5, slot: { kind: "value", name: "s", mutable: false, type: U256 },
        value: modularCall("u256_add_mod", local("r", U256), local("a", U256), local("p", U256)),
      },
      {
        k: "let", line: 6, slot: { kind: "value", name: "t", mutable: false, type: U256 },
        value: modularCall("u256_add_mod", local("s", U256), local("b", U256), local("p", U256)),
      },
    ],
    terminator: { k: "return", value: local("t", U256) },
  };
  const fn = optimizeSemanticFunction({
    name: "subject", symbol: "subject", params: [], returns: U256,
    requires: [], ensures: [], effects: [], allocates: false, prints: false, readsArgv: false,
    objects: {}, calls: [], entry,
  });
  const product = (a * b) % WIDE_P;
  const expected = (product + a + b) % WIDE_P;
  assert.equal(await lowered(fn, wideDriver), wideLimbs(expected));
  const text = await emitted(fn);
  const beforeFirstCall = text.slice(0, text.indexOf("call"));
  const stores = beforeFirstCall.match(/mov\s+%r(?:8|9|10|11),0x[0-9a-f]+\(%rsp\)/g) ?? [];
  assert.equal(stores.length, 12, "the three constructors write four limbs each and the kernel is handed their slots, not copies");
  assert.match(text, /u256_mul_mod/, "the product is the kernel's");
});

/* -------------------------------------------------------------------------- */
/* A wide answer from a call, and the objects a wide number lives in           */
/* -------------------------------------------------------------------------- */

const WIDE_LAYOUT: ObjectLayout = {
  name: "WidePoint",
  size: 64,
  align: 8,
  fields: [
    { name: "x", type: "u256", offset: 0 },
    { name: "y", type: "u256", offset: 32 },
  ],
};
const WIDE_POINT: SemanticType = { kind: "ref", of: null, name: "WidePoint" };

/** A call of `wideAdd`, which the callee's own translation unit answers. */
function wideAddCall(left: SemanticValue, right: SemanticValue): SemanticValue {
  return {
    k: "call", type: U256,
    call: {
      callee: "wideAdd", builtin: false,
      signature: {
        name: "wideAdd",
        symbol: "wideAdd",
        params: [{ name: "left", type: "u256" }, { name: "right", type: "u256" }],
        returns: "u256",
      },
      args: [left, right], argTypes: [U256, U256], returns: U256,
      effects: [], ownership: "none", retain: false,
    },
  };
}

/** A driver that calls a function of two wide numbers and prints the answer. */
function wideCallDriver(name: string): string {
  return (
    "blaze_u256 a = {{2, 1, 0, 0}}; blaze_u256 b = {{4, 3, 0, 0}}; " +
    `blaze_u256 answer = ${name}(a, b); ` +
    'printf("%llx,%llx,%llx,%llx", (unsigned long long)answer.limbs[3], (unsigned long long)answer.limbs[2], (unsigned long long)answer.limbs[1], (unsigned long long)answer.limbs[0]);'
  );
}

const WIDE_PARAMS: SemanticSlot[] = [
  { kind: "value", name: "x", mutable: false, type: U256 },
  { kind: "value", name: "y", mutable: false, type: U256 },
];

test("a wide answer comes back through the pointer its caller set aside", async () => {
  // A u256 is thirty-two bytes, which no register returns: the convention hands
  // the callee a pointer to where the answer goes, ahead of every argument, and
  // the arguments of that size travel on the stack. The subject binds what the
  // call answers to a name, so the answer is written into the binding's slot
  // rather than copied to it from a temporary.
  const fn = subject(
    U256,
    {
      id: "entry",
      statements: [
        {
          k: "let", line: 1, slot: { kind: "value", name: "r", mutable: false, type: U256 },
          value: wideAddCall(local("x", U256), local("y", U256)),
        },
      ],
      releases: [],
      terminator: { k: "return", value: local("r", U256) },
    },
    WIDE_PARAMS,
  );
  assert.equal(await lowered(fn, wideCallDriver), wideLimbs(0x0000000000000004_0000000000000006n));
});

test("a wide field is written where the field is and read out of it", async () => {
  // A field of four limbs is not a value the accumulator carries: it is written
  // from the limb registers into the field's offset, and read back the same way.
  // The object is built from the two parameters and read for the call beside
  // it, so a field written into a copy of the object, or read at the wrong
  // offset, answers a different sum.
  const fn = subject(
    U256,
    {
      id: "entry",
      statements: [
        {
          k: "let", line: 1,
          slot: { kind: "object", name: "p", mutable: false, type: WIDE_POINT },
          value: {
            k: "newObject", type: WIDE_POINT, layout: "WidePoint",
            fields: [{ name: "x", value: local("x", U256) }, { name: "y", value: local("y", U256) }],
          },
        },
      ],
      releases: [],
      terminator: {
        k: "return",
        value: wideAddCall(
          { k: "loadField", type: U256, object: local("p", WIDE_POINT), layout: "WidePoint", field: "x" },
          { k: "loadField", type: U256, object: local("p", WIDE_POINT), layout: "WidePoint", field: "y" },
        ),
      },
    },
    WIDE_PARAMS,
    { WidePoint: WIDE_LAYOUT },
  );
  assert.equal(await lowered(fn, wideCallDriver), wideLimbs(0x0000000000000004_0000000000000006n));
});

test("a wide number written in base sixteen keeps the digits the source asked for", async () => {
  // A part of a template string is measured and written by the text lowering,
  // and reading through the conversion for the value alone dropped the digits:
  // `x.toString(16)` printed the number the shortest writing gives it. The
  // answer is the runtime's hexadecimal formatter's, which is the same one the
  // source's own `toString(16)` writes.
  const text = (value: SemanticValue): SemanticValue => ({
    k: "text", type: TEXT,
    parts: [{ k: "value", of: { k: "toText", type: TEXT, of: value, digits: -1 } }],
  });
  const fn = subject(TEXT, handsBack(text(local("x", U256))), [WIDE_PARAMS[0] as SemanticSlot]);
  assert.equal(
    await lowered(fn, (name) => `blaze_u256 x = {{255, 0, 0, 0}}; printf("%s", ${name}(x));`),
    "ff",
  );
});

test("a whole number narrowed to a machine word is written in base sixteen too", async () => {
  // The widening is the same one a wide number is built from a machine word
  // with: the word is the low limb and the three above it are nothing.
  const text = (value: SemanticValue): SemanticValue => ({
    k: "text", type: TEXT,
    parts: [{ k: "value", of: { k: "toText", type: TEXT, of: value, digits: -1 } }],
  });
  const fn = subject(TEXT, handsBack(text(local("v", I64))), [{ kind: "value", name: "v", mutable: false, type: I64 }]);
  assert.equal(await lowered(fn, (name) => `printf("%s", ${name}(255));`), "ff");
});

test("a promise handle is the number its address is, where the runtime reads it back", async () => {
  // The runtime makes a promise by answering the address it holds, and the
  // language holds a handle as the number that address is. The executor the
  // machine calls has to be handed that address back, and the call has to
  // answer the number a caller awaits — a handle written down in one form and
  // read in the other resolves a promise nothing points at.
  const directory = await scratch("blaze-machine-promise-");
  const runtime = await buildStandaloneRuntime(directory);
  const executor: SemanticValue = {
    k: "functionRef",
    type: { kind: "ref", of: null },
    name: "executor",
    captures: [],
  };
  const created: SemanticValue = {
    k: "call",
    type: F64,
    call: {
      callee: "Promise",
      builtin: true,
      signature: { name: "Promise", symbol: "Promise", params: [{ name: "executor", type: "ref<any>" }], returns: "f64" },
      args: [executor],
      argTypes: [{ kind: "ref", of: null }],
      returns: F64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const awaited: SemanticValue = {
    k: "call",
    type: F64,
    call: {
      callee: "Promise.await",
      builtin: true,
      signature: { name: "Promise.await", symbol: "Promise.await", params: [{ name: "promise", type: "f64" }], returns: "f64" },
      args: [created],
      argTypes: [F64],
      returns: F64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const fn = subject(F64, handsBack(awaited));
  const object = join(directory, "subject.o");
  await buildObject({
    fn,
    contract: contracted(fn),
    target: TARGET,
    callable: new Set(["executor"]),
    objectPath: object,
  });
  await writeFile(
    join(directory, "driver.c"),
    [
      "#include <stdio.h>",
      "#include \"blaze_rt.h\"",
      "extern double subject(void);",
      "void executor(void);",
      "void executor(void) { blaze_promise_resolve_current(6.0); }",
      "int main(void) { blaze_rt_initialize(); printf(\"%.1f\\n\", subject()); return 0; }",
      "",
    ].join("\n"),
    "utf8",
  );
  const binary = join(directory, "run");
  const linked = run(
    "gcc",
    ["-std=c11", "-O2", "-I", directory, join(directory, "driver.c"), object, runtime.objectPath, "-o", binary, "-lm"],
    { timeoutMs: 120_000 },
  );
  assert.equal(linked.code, 0, `the machine code must link:\n${linked.stderr}`);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, `the machine code must run:\n${result.stderr}`);
  assert.equal(result.stdout.trim(), "6.0");
});

test("dynamic handles use the C double ABI while named references remain pointers", async () => {
  const handle = local("h", ANY_REF);
  const number = runtimeCall("blaze_rt_to_number", [handle], F64, [ANY_REF]);
  const read = subject(
    F64,
    handsBack({ k: "arith", type: F64, op: "add", left: number, right: { k: "loadField", type: F64, object: local("p", POINT), layout: "Point", field: "x" } }),
    [
      { kind: "value", name: "h", mutable: false, type: ANY_REF },
      { kind: "value", name: "p", mutable: false, type: POINT },
    ],
    { Point: POINT_LAYOUT },
  );
  assert.equal(
    await lowered(read, (name) => `struct Point p = {3.0, 4.0}; double h = blaze_rt_box_number(7.0); printf("%.1f", ${name}(h, &p));`),
    "10.0",
    "the handle arrives in XMM0 and the record pointer in RDI",
  );

  const call: SemanticValue = {
    k: "call",
    type: F64,
    call: {
      callee: "f",
      builtin: false,
      signature: { name: "f", symbol: "f", params: [{ name: "value", type: "ref<any>" }], returns: "f64" },
      args: [handle],
      argTypes: [ANY_REF],
      returns: F64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const caller = subject(F64, handsBack(call), [{ kind: "value", name: "h", mutable: false, type: ANY_REF }]);
  assert.equal(
    await lowered(caller, (name) => `double h = blaze_rt_box_number(7.0); printf("%.1f", ${name}(h));`),
    "8.0",
    await emitted(caller, ["f"]),
  );

  const identity = subject(ANY_REF, handsBack(handle), [{ kind: "value", name: "h", mutable: false, type: ANY_REF }]);
  assert.equal(
    await lowered(identity, (name) => `double h = blaze_rt_box_number(9.0); printf("%.1f", blaze_rt_to_number(${name}(h)));`),
    "9.0",
    "a machine function returns its dynamic handle in XMM0",
  );
});

test("a text element compound assignment appends once in JavaScript order", async () => {
  const textPointer: SemanticType = { kind: "ptr", of: TEXT };
  const index = foreignCall("order", [], F64, []);
  const value = foreignCall("order", [], F64, []);
  const fn = subject(
    TEXT,
    {
      id: "entry",
      statements: [{ k: "setElement", line: 1, buffer: "a", index, op: "+=", value }],
      releases: [],
      terminator: { k: "return", value: { k: "element", type: TEXT, of: local("a", textPointer), index: number("1", USIZE) } },
    },
    [{ kind: "value", name: "a", mutable: false, type: textPointer }],
  );
  assert.equal(
    await lowered(fn, (name) => `uint8_t* a[] = {(uint8_t*)"a", (uint8_t*)"b"}; printf("%s", ${name}(a, 2));`),
    "b2",
    "the index is evaluated before the right side and neither is evaluated twice",
  );
  assert.match(await emitted(fn, ["order"]), /blaze_rt_string_append/, "text concatenation is the runtime append, not pointer addition");
});

test("a wide element compound assignment carries through every limb", async () => {
  const array: SemanticType = { kind: "array", of: U256, length: 1 };
  const fn = subject(
    U256,
    {
      id: "entry",
      statements: [{ k: "setElement", line: 1, buffer: "a", index: number("0", USIZE), op: "+=", value: wideOf(1n) }],
      releases: [],
      terminator: { k: "return", value: { k: "element", type: U256, of: local("a", array), index: number("0", USIZE) } },
    },
    [{ kind: "buffer", name: "a", mutable: false, element: U256, length: 1 }],
  );
  assert.equal(
    await lowered(fn, (name) => `blaze_u256 a[1] = {{UINT64_MAX, 0, 0, 0}}; blaze_u256 answer = ${name}(a, 1); printf("%llx,%llx,%llx,%llx", (unsigned long long)answer.limbs[3], (unsigned long long)answer.limbs[2], (unsigned long long)answer.limbs[1], (unsigned long long)answer.limbs[0]);`),
    wideLimbs(1n << 64n),
    "the low limb carries into the second limb and the other limbs are stored",
  );
});

test("a record descriptor lists only the fields its literal wrote, in source order", async () => {
  const layout: ObjectLayout = {
    name: "DescriptorPoint",
    size: 24,
    align: 8,
    fields: [
      { name: "a", type: "f64", offset: 0 },
      { name: "b", type: "f64", offset: 8 },
      { name: "synthetic", type: "u64", offset: 16 },
    ],
  };
  const type: SemanticType = { kind: "ref", of: null, name: "DescriptorPoint" };
  const record: SemanticValue = {
    k: "newObject",
    type,
    layout: "DescriptorPoint",
    fields: [{ name: "b", value: number("2") }, { name: "a", value: number("1") }],
  };
  const fn = subject(TEXT, handsBack(runtimeCall("JSON.stringify", [record], TEXT, [type])), [], { DescriptorPoint: layout });
  assert.equal(await lowered(fn, (name) => `printf("%s", ${name}());`), '{"b":2,"a":1}');
});

test("machine ELF definitions and relocations use the escaped C symbol names", async () => {
  const directory = await scratch("blaze-machine-escaped-");
  const objectPath = join(directory, "short.o");
  const call: SemanticValue = {
    k: "call",
    type: F64,
    call: {
      callee: "rename",
      builtin: false,
      signature: { name: "rename", symbol: "rename", params: [], returns: "f64" },
      args: [],
      argTypes: [],
      returns: F64,
      effects: [],
      ownership: "none",
      retain: false,
    },
  };
  const fn = { ...subject(F64, handsBack(call)), name: "short", symbol: "short" };
  await buildObject({ fn, contract: contracted(fn), target: TARGET, callable: new Set(["rename"]), objectPath });
  const defined = run("nm", ["--defined-only", "--extern-only", objectPath], { timeoutMs: 30_000 });
  assert.deepEqual(defined.stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).pop()), [cSymbolName("short")]);
  const undefined = run("nm", ["--undefined-only", objectPath], { timeoutMs: 30_000 });
  assert.ok(undefined.stdout.includes(cSymbolName("rename")), `the relocation names ${cSymbolName("rename")}`);
  assert.ok(!undefined.stdout.includes(" rename\n"), "the raw libc name is not referenced");
});

test("the secp256k1 multiplication answers the points the source reaches, a window at a time", async () => {
  // The whole benchmark, lowered by the rule-based half of the build with no
  // model in it: the multiplication is the one the source writes, and the
  // optimizer rewrites its bit loop as a window of four bits. The answers are
  // the points Deno prints for the same source and the same count, so a window
  // that names the wrong multiple, or that starts from a point that is not the
  // identity, is a different point here.
  const compiler = new URL("..", import.meta.url).pathname;
  const project = new URL("../../benchmarks/machine_backend/secp256k1/", import.meta.url).pathname;
  const work = await scratch("blaze-secp-window-");
  const built = run("node", ["offline-build.ts", project, work], { cwd: compiler, timeoutMs: 600_000 });
  assert.equal(built.code, 0, `the benchmark must build:\n${built.stderr}`);
  const binary = join(work, "program");
  const expected: readonly [string, string][] = [
    ["1", "bac4db182bd8e59da66ec3b0e1759a102ff7308a916cccb51c68253d4bf32c16,a6bf6c1c8c9261f65983cfb987e0e8b4b8a7cc34376454b27f5adf7e36dc15d0"],
    ["3", "1ac0065aab87b679a02159b6616e9df339711031dada7cdc63344b3df4aea179,283d854f98c2aa65f1fe04088fc2df92acad7d885146e65f2270466a87157537"],
    ["5", "cbcd7ddf696e223ea579ec797410b84b0da5b2e3b72f95c12d52971f34e23c03,9ab3948c53cdf313e1d2e92d33f4c2c326921ec7782f90115c757ce9855fd0ac"],
  ];
  for (const [count, point] of expected) {
    const ran = run(binary, [count], { timeoutMs: 120_000 });
    assert.equal(ran.code, 0, `the benchmark must run:\n${ran.stderr}`);
    assert.equal(ran.stdout.trim(), point, `${count} multiplication(s) reach the point the source does`);
  }
});
