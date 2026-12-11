/**
 * What the program does at each call its source wrote.
 *
 * The outline decides this once for the whole graph (see semantics/calls.ts),
 * and three things follow from the decision that a reader has to be able to
 * check: which symbols a candidate may reference, which bodies its prompt has
 * to carry, and which callee a stored object is keyed on. These tests state
 * the decision itself and the narrowing it causes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { programOf } from "./phase.ts";
import { callableSymbols } from "../toolchain/assembler.ts";
import { contractsByName, writtenOut } from "../semantics/calls.ts";
import { unitKeys, type UnitKeyInput } from "../incremental.ts";
import type { FunctionContract, ProgramContract, TargetSpec } from "../core/types.ts";

const TARGET: TargetSpec = { arch: "x86_64", os: "linux", abi: "sysv", cpu: "", features: [] };

/** The contracts of one program, with every call decided. */
function program(files: Record<string, string>, entry: string): ProgramContract {
  return programOf("typescript", files, entry);
}

/** One function of the program, which every one of these programs declares. */
function functionOf(of: ProgramContract, name: string): FunctionContract {
  const contract = of.files
    .flatMap((file) => Object.values(file.functions))
    .find((entry) => entry.function.name === name);
  assert.ok(contract !== undefined, `${name} is not a function of this program`);
  return contract;
}

/** The calls one function makes, as `callee:strategy` pairs. */
function calls(of: ProgramContract, name: string): string[] {
  return (functionOf(of, name).definition?.calls ?? []).map((edge) => `${edge.callee}:${edge.strategy}`);
}

/** A program of one caller over one callee, and the caller's call to it. */
function overCallee(callee: readonly string[], effect = "let total = 0;\n  for (let i = 0; i < n; i++) {\n    total = total + leaf(i);\n  }\n  return total;"): ProgramContract {
  return program(
    {
      "main.ts": [
        "export function leaf(n: number): number {",
        ...callee,
        "}",
        "export function report(n: number): number {",
        `  ${effect}`,
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
}

/** A program with no callee at all, so the decisions are not about a call. */
function alone(): ProgramContract {
  return program(
    {
      "main.ts": [
        "export function report(n: number): number {",
        "  let total = 0;",
        "  for (let i = 0; i < n; i++) { total = total + i; }",
        "  return total;",
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
}

test("a call is a call, because the callee is verified on its own vectors", () => {
  // `leaf` is stated as one expression, so its contract is a postcondition and
  // its body is checked against vectors. Writing it out would replace a proved
  // body with a second one only the program can see, so the call stands and
  // every caller gets whichever candidate won.
  const of = overCallee(["  return n * 2;"]);
  assert.deepEqual(calls(of, "report"), ["leaf:call"]);
  // A function that states a result is straight-line, so it calls nothing at
  // all and there is no edge to decide.
  assert.deepEqual(calls(of, "leaf"), []);
});

test("a call to a function the compiler cannot verify is written out instead", () => {
  // `leaf` branches, so it is contracted as a definition: there are no vectors
  // for it, so nothing about it is proved but by the program. Its caller would
  // stop being checked at all if it called it, and writing it out is what gives
  // the caller its own run back.
  const of = overCallee(["  if (n > 2) { return 3; }", "  return 1;"]);
  assert.deepEqual(calls(of, "report"), ["leaf:inline"]);
});

test("a recursive callee is called, however little of it there is", () => {
  const of = overCallee(["  if (n <= 0) { return 0; }", "  return leaf(n - 1);"]);
  assert.deepEqual(calls(of, "report"), ["leaf:call"]);
});

test("a callee that allocates is called, because what it returns is owned by its frame", () => {
  const of = overCallee(["  if (n > 0) { return { count: n }; }", "  return { count: 0 };"], "let total = 0;\n  for (let i = 0; i < n; i++) {\n    total = total + leaf(i).count;\n  }\n  return total;");
  assert.deepEqual(calls(of, "report"), ["leaf:call"]);
});

test("a callee that prints is called, for the same reason it allocates", () => {
  const of = overCallee(["  console.log(n);", "  return n;"], "let total = 0;\n  for (let i = 0; i < n; i++) {\n    total = total + leaf(i);\n  }\n  return total;");
  assert.deepEqual(calls(of, "report"), ["leaf:call"]);
});

test("mutual recursion is called, because neither body ends", () => {
  const of = program(
    {
      "main.ts": [
        "export function left(n: number): number {",
        "  if (n <= 0) { return 0; }",
        "  return right(n - 1);",
        "}",
        "export function right(n: number): number {",
        "  if (n <= 0) { return 0; }",
        "  return left(n - 1);",
        "}",
        "export function report(n: number): number {",
        "  let total = 0;",
        "  for (let i = 0; i < n; i++) { total = total + left(i); }",
        "  return total;",
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
  assert.deepEqual(calls(of, "report"), ["left:call"]);
  assert.deepEqual(calls(of, "left"), ["right:call"]);
});

test("a builtin is not a call the outline decides anything about", () => {
  // `Math.max` is answered by the driver, so it is not a symbol this build
  // emits and there is nothing to decide about how it is reached.
  const of = program(
    {
      "main.ts": [
        "export function report(n: number): number {",
        "  let total = 0;",
        "  for (let i = 0; i < n; i++) { total = Math.max(total, i); }",
        "  return total;",
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
  assert.deepEqual(calls(of, "report"), []);
});

test("a candidate may reference the symbols of the calls it is told to make, and no others", () => {
  const of = program(
    {
      "main.ts": [
        "export function pick(n: number): number {",
        "  if (n > 2) { return 3; }",
        "  return 1;",
        "}",
        "export function twice(n: number): number { return n * 2; }",
        "export function report(n: number): number {",
        "  let total = 0;",
        "  for (let i = 0; i < n; i++) { total = total + pick(i) + twice(i); }",
        "  return total;",
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
  const contracts = contractsByName(of.files);
  // `twice` is called and `pick` is written out, and both are symbols this
  // function may name: a revision takes either road, and the rewrite that
  // writes `pick` out is one the compiler can refuse.
  assert.deepEqual([...callableSymbols(functionOf(of, "report"), contracts)].sort(), ["pick", "twice"]);
  // The same narrowing holds for the callee itself: `twice` is straight-line
  // and states a result, so it calls nothing and may reference nothing.
  assert.deepEqual([...callableSymbols(functionOf(of, "twice"), contracts)], []);
});

/** The key a build stores one function's object under. */
function keyOf(of: ProgramContract, name: string, file: string): string {
  const input: UnitKeyInput = {
    contract: functionOf(of, name),
    file,
    program: of,
    target: TARGET,
    output: "machine",
    mode: "debug",
    backend: "c",
    runtime: "none",
    test: { randomCases: 0, maxLength: 0, seed: 0 },
    benchmark: { iterations: 1 },
    generation: { maxCandidates: 2, maxAttempts: 3, maxRetries: 2, candidateConcurrency: 2, functionConcurrency: 2, timeoutSeconds: 120 },
    model: "test",
    compilerVersion: "0.0.0",
    review: "test",
    lowering: "test",
  };
  return unitKeys(input).review;
}

test("a caller's stored object is keyed on the body of a callee it writes out", () => {
  // `leaf` is written out, so its body is inside the caller's object. A fix to
  // it has to invalidate the caller, or the caller keeps the body it was given
  // before the fix while the callee is rebuilt beside it.
  const before = keyOf(overCallee(["  if (n > 2) { return 3; }", "  return 1;"]), "report", "main.ts");
  const after = keyOf(overCallee(["  if (n > 2) { return 4; }", "  return 1;"]), "report", "main.ts");
  assert.notEqual(before, after);
});

test("a caller's stored object is keyed on the body of a callee it calls too", () => {
  // The text of a called callee is not inside the caller's object, but the
  // compiler reads that body when it decides what the caller's own IR is:
  // `parallel.ts` and `region.ts` mark the caller's loops by reading the
  // functions they call. A callee edited into one that writes, or one that keeps
  // what it is given, therefore changes what is emitted for the caller, and a
  // key that stopped at the ABI left the caller linked with the object it was
  // built from before the edit — a threaded loop over a callee that may not be
  // threaded, and a rewind over a block that is still held.
  const before = keyOf(overCallee(["  return n * 2;"]), "report", "main.ts");
  const after = keyOf(overCallee(["  return n * 3;"]), "report", "main.ts");
  assert.notEqual(before, after);
});

test("what a candidate has to write out is the whole closure, not the direct callees", () => {
  const of = program(
    {
      "main.ts": [
        "export function base(n: number): number {",
        "  if (n > 2) { return 3; }",
        "  return 1;",
        "}",
        "export function middle(n: number): number {",
        "  if (n > 1) { return base(n); }",
        "  return base(n);",
        "}",
        "export function report(n: number): number {",
        "  let total = 0;",
        "  for (let i = 0; i < n; i++) { total = total + middle(i); }",
        "  return total;",
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
  assert.deepEqual(calls(of, "report"), ["middle:inline"]);
  // `middle` is written out and it calls `base`, which is written out too, so
  // the candidate needs both bodies: what lands inside its object is the whole
  // thing, and what it is given has to be the whole thing.
  const written = writtenOut(contractsByName(of.files), functionOf(of, "report")).map((contract) => contract.function.name);
  assert.deepEqual(written.sort(), ["base", "middle", "report"]);
});

/**
 * A program where the body a candidate writes out is itself a caller: `report`
 * writes out `leaf`, and `leaf` calls `twice`.
 */
function overTransitiveCallee(): ProgramContract {
  return program(
    {
      "main.ts": [
        "export function twice(n: number): number { return n * 2; }",
        "export function leaf(n: number): number {",
        "  if (n > 2) { return twice(n); }",
        "  return twice(n);",
        "}",
        "export function report(n: number): number {",
        "  let total = 0;",
        "  for (let i = 0; i < n; i++) { total = total + leaf(i); }",
        "  return total;",
        "}",
        "console.log(`${report(3)}`);",
        "",
      ].join("\n"),
    },
    "main.ts",
  );
}

test("a call inside a written-out body is a call the candidate still has to make", () => {
  // `report` writes out `leaf`, so `leaf`'s body lands inside `report`'s object,
  // and the call `twice` is one `report` makes rather than one `leaf` makes. A
  // candidate shown only its own edges is shown a body it cannot implement,
  // and the assembler turns away the candidate that implemented it anyway.
  const of = overTransitiveCallee();
  assert.deepEqual(calls(of, "report"), ["leaf:inline"]);
  assert.deepEqual(calls(of, "leaf"), ["twice:call"]);
  const contracts = contractsByName(of.files);
  assert.deepEqual([...callableSymbols(functionOf(of, "report"), contracts)].sort(), ["leaf", "twice"]);
});

test("a written-out body is referenceable as well as the calls it makes", () => {
  // `report` writes `leaf` out and `leaf` calls `twice`, so a revision of
  // `report` may name all three: `leaf` when the rule that writes it out is
  // refused and the call stays, and `twice` either way.
  const of = overTransitiveCallee();
  const contracts = contractsByName(of.files);
  assert.deepEqual([...callableSymbols(functionOf(of, "report"), contracts)].sort(), ["leaf", "twice"]);
});

test("a candidate with no calls is left with its own symbol and the runtime", () => {
  const of = alone();
  const contracts = contractsByName(of.files);
  assert.deepEqual([...callableSymbols(functionOf(of, "report"), contracts)], []);
  assert.deepEqual(writtenOut(contracts, functionOf(of, "report")).map((c) => c.function.name), ["report"]);
});

test("a private shorter-arity wrapper called from a throw is contracted", () => {
  // `helper("x")` is a call of the optional parameter's shorter arity, and it
  // is written inside a throw. The wrapper was created but nothing marked it
  // reachable, so the contract held the full function and the call failed its
  // arity. The call names the arity wrapper even when the base name is all the
  // source wrote.
  const of = program({
    "main.ts": [
      "function helper(message: string, detail?: string): string {",
      "  return detail === undefined ? message : `${message}: ${detail}`;",
      "}",
      "export function use(): string {",
      "  throw new Error(helper(`x`));",
      "}",
      "console.log(use());",
      "",
    ].join("\n"),
  }, "main.ts");
  const wrapper = of.files
    .flatMap((file) => Object.values(file.functions))
    .find((entry) => entry.function.name === "helper__1");
  assert.ok(wrapper !== undefined, "the shorter arity is a function of the program");
  assert.deepEqual((functionOf(of, "use").definition?.calls ?? []).map((edge) => edge.callee).includes("helper__1"), true);
});

test("a unique shorter-arity wrapper carries the qualified base symbol", () => {
  // Two files declare a private `helper`, so both base symbols are made
  // unique. The three-parameter helper's two-argument wrapper exists in one
  // file only, and it still has to be named with its base's qualified symbol:
  // the call names the base symbol with the arity after it.
  const of = program({
    "a.ts": [
      "import { helper as other } from `./b.ts`;",
      "function helper(message: string, detail?: string, functionName?: string): string {",
      "  return detail === undefined ? message : `${message}: ${detail}: ${functionName}`;",
      "}",
      "export function useA(): string {",
      "  return helper(`a`, `b`);",
      "}",
      "console.log(useA(), other(`x`));",
      "",
    ].join("\n").replaceAll("`", "\""),
    "b.ts": [
      "export function helper(message: string, detail?: string): string {",
      "  return detail === undefined ? message : `${message}: ${detail}`;",
      "}",
      "",
    ].join("\n").replaceAll("`", "\""),
  }, "a.ts");
  const wrapper = of.files
    .flatMap((file) => Object.values(file.functions))
    .find((entry) => entry.function.name === "helper__2");
  assert.equal(wrapper?.function.symbol, "a_ts__helper__2");
  assert.ok((functionOf(of, "useA").definition?.calls ?? []).some((edge) => edge.callee === "a_ts__helper__2"));
});
