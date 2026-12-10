import assert from "node:assert/strict";
import { test } from "node:test";
import { statementValues, walkValues, type SemanticFunction, type SemanticValue } from "../core/semantic-ir.ts";
import { PROMISE_REJECT, PROMISE_RESOLVE, builtinFor } from "../semantics/builtins.ts";
import { resolveProgram } from "../semantics/ir-resolve.ts";
import { semanticFunctionProblems, semanticIrProblems, semanticModuleProblems } from "../semantics/ir-validate.ts";
import { parseSemanticFunction, printSemanticFunction } from "../semantics/ir-text.ts";
import { phaseOf, semanticsOf } from "./phase.ts";

/** Resolves a source program and checks every function without invoking a backend. */
function resolved(source: string) {
  const phase = phaseOf("typescript", { "main.ts": source }, "main.ts");
  const semantics = semanticsOf(phase);
  assert.deepEqual(
    semanticModuleProblems({ path: "main.ts", functions: Object.values(semantics) }, phase.program),
    [],
    "the source resolves to valid semantic IR",
  );
  return { phase, semantics };
}

/** Every call held by a value, including calls nested in its arguments. */
function calls(value: SemanticValue) {
  const found: Extract<SemanticValue, { k: "call" }>[] = [];
  walkValues(value, (one) => {
    if (one.k === "call") found.push(one);
  });
  return found;
}

/** A dynamic value read at a named reference crosses through one of the bridges. */
function crossesReference(one: { call: { callee: string } }): boolean {
  return one.call.callee === "blaze_pointer_of_handle" || one.call.callee === "blaze_rt_pointer_or_handle";
}

/** Every call in a function's statements and return value. */
function functionCalls(fn: SemanticFunction) {
  const found: Extract<SemanticValue, { k: "call" }>[] = [];
  for (const statement of fn.entry.statements) {
    for (const value of statementValues(statement)) walkValues(value, (one) => {
      if (one.k === "call") found.push(one);
    });
  }
  const terminator = fn.entry.terminator;
  if (terminator.k === "return" && terminator.value !== null) {
    for (const one of calls(terminator.value)) found.push(one);
  }
  return found;
}

/** The value a function hands back. */
function returned(fn: SemanticFunction): SemanticValue {
  const terminator = fn.entry.terminator;
  assert.equal(terminator.k, "return");
  if (terminator.k !== "return") throw new Error("expected a return");
  assert.ok(terminator.value !== null);
  return terminator.value;
}

/** The value returned by a state getter's already-initialized arm. */
function stateAnswer(fn: SemanticFunction): SemanticValue {
  const statement = fn.entry.statements[0];
  assert.ok(statement?.k === "if");
  if (statement?.k !== "if") throw new Error("expected the state guard");
  const terminator = statement.then.terminator;
  assert.equal(terminator.k, "return");
  if (terminator.k !== "return") throw new Error("expected a return");
  assert.ok(terminator.value !== null);
  return terminator.value;
}

/** The state-get call for a value cell, rather than its initialization flag. */
function stateRead(fn: SemanticFunction, key: string) {
  const found: Extract<SemanticValue, { k: "call" }>[] = [];
  for (const one of calls(stateAnswer(fn))) {
    if (one.call.callee !== "blaze_rt_state_get") continue;
    const argument = one.call.args[0];
    if (argument?.k === "text" && argument.parts.some((part) => part.k === "text" && part.value === key)) found.push(one);
  }
  assert.equal(found.length, 1, `${key} is read once`);
  return found[0] as Extract<SemanticValue, { k: "call" }>;
}

test("named-record reads convert the typed value for elements, choices, coalesces and fields", () => {
  const { semantics } = resolved([
    "interface Item { name: string; n: number }",
    "interface Box { item: unknown }",
    "function make(): Box { return { item: null }; }",
    "function element(values: any[]): Item { return values[0] as Item; }",
    "function select(values: any[], flag: boolean): Item { return (flag ? values[0] : values[1]) as Item; }",
    "function coalesce(values: any[]): Item { return (values[0] ?? { name: `fallback`, n: 1 }) as Item; }",
    "function field(box: Box): Item { return box.item as Item; }",
    "function dynamic(values: any): Item { return values[0] as Item; }",
    "function declaration(values: any[]): number { const item = values[0] as Item; return item.n; }",
    "function argument(values: any[]): number { return read(values[0] as Item); }",
    "function read(item: Item): number { return item.n; }",
    "element([{ name: `a`, n: 1 }]);",
    "select([{ name: `a`, n: 1 }], true);",
    "coalesce([{ name: `a`, n: 1 }]);",
    "field(make());",
    "dynamic([{ name: `a`, n: 1 }]);",
    "declaration([{ name: `a`, n: 1 }]);",
    "argument([{ name: `a`, n: 1 }]);",
    "",
  ].join("\n"));

  for (const [name, shape] of [
    ["element", "element"],
    ["select", "select"],
    ["coalesce", "element"],
    ["field", "loadField"],
    ["dynamic", "call"],
  ] as const) {
    const pointers = functionCalls(semantics[name] as SemanticFunction).filter(crossesReference);
    assert.ok(pointers.some((one) => one.call.args[0]?.k === shape), `${name} crosses the handle carried by ${shape}`);
  }

  const declaration = semantics.declaration?.entry.statements.find((one) => one.k === "let");
  assert.ok(declaration?.k === "let");
  assert.ok(calls(declaration.value).some((one) => crossesReference(one) && one.call.args[0]?.k === "element"));

  const argument = returned(semantics.argument as SemanticFunction);
  assert.equal(argument.k, "call");
  if (argument.k !== "call") throw new Error("expected a call");
  assert.equal(argument.call.callee, "read");
  assert.equal(argument.call.args[0]?.k, "call");
  assert.ok(calls(argument.call.args[0] as SemanticValue).some(crossesReference));
});

test("numeric-key array reads keep a dynamic handle and convert at text, number, bool and record uses", () => {
  const { semantics } = resolved([
    "interface Item { n: number }",
    "function text(values: any): string { return values[0] ?? `fallback`; }",
    "function number(values: any): number { return values[0] + 1; }",
    "function bool(values: any): boolean { return values[0] ?? false; }",
    "function record(values: any): Item { return values[0] as Item; }",
    "text([]);",
    "number([2]);",
    "bool([]);",
    "record([{ n: 7 }]);",
    "",
  ].join("\n"));

  for (const name of ["text", "number", "bool", "record"]) {
    const reads = functionCalls(semantics[name] as SemanticFunction).filter((one) => one.call.callee === "blaze_rt_array_get");
    assert.equal(reads.length, 1, `${name} reads one dynamic element`);
    assert.equal(reads[0]?.type.kind, "ref");
    assert.equal(reads[0]?.call.returns.kind, "ref");
    assert.equal(reads[0]?.call.signature.returns, "ref<any>");
  }

  const text = returned(semantics.text as SemanticFunction);
  assert.equal(text.k, "coalesce");
  if (text.k === "coalesce") {
    assert.equal(text.type.kind, "text");
    // The deciding arm is read where the operator is, not hoisted into the
    // block, and the arm that answers is the text the value is written as.
    let converted = false;
    walkValues(text.left, (one) => {
      if (one.k === "toText") converted = true;
    });
    assert.ok(converted, "the deciding arm crosses to the text it answers as");
  }
  const number = returned(semantics.number as SemanticFunction);
  assert.ok(calls(number).some((one) => one.call.callee === "blaze_rt_to_number" && one.call.args[0]?.k === "call"));
  const bool = returned(semantics.bool as SemanticFunction);
  assert.equal(bool.k, "coalesce");
  if (bool.k === "coalesce") {
    assert.equal(bool.type.kind, "primitive");
    // The arm that answers is the dynamic element read as a truth, in the arm
    // the operator hands back rather than in a binding above it.
    assert.ok(calls(bool.left).some((one) => one.call.callee === "blaze_rt_to_number"));
  }
  assert.ok(calls(returned(semantics.record as SemanticFunction)).some(crossesReference));
});

test("state getters read dynamic cells at record, text, bool and sequence types", () => {
  const { semantics } = resolved([
    "interface Item { n: number }",
    "let item: Item = { n: 7 };",
    "let text: string = `hello`;",
    "let flag: boolean = true;",
    "let list: number[] = [1, 2];",
    "function readItem(): Item { return item; }",
    "function readText(): string { return text; }",
    "function readFlag(): boolean { return flag; }",
    "function readList(): number[] { return list; }",
    "readItem(); readText(); readFlag(); readList();",
    "",
  ].join("\n"));

  // A state cell is read at the type the getter states. A record, a text, a
  // truth and a sequence are each the cell's own value, and the backend asks
  // for the pointer behind the handle where the type is one. The old getter
  // read the cell as an opaque dynamic word and converted it at every use; a
  // module table of rows read on its second use answered the handles the box
  // held rather than the rows.
  const expected: readonly [string, string][] = [
    ["__value_item", "ref"],
    ["__value_text", "text"],
    ["__value_list", "slice"],
  ];
  for (const [name, kind] of expected) {
    const answer = stateAnswer(semantics[name] as SemanticFunction);
    assert.equal(answer.k, "call", `${name} answers the cell read`);
    if (answer.k === "call") {
      assert.equal(answer.call.callee, "blaze_rt_state_get", `${name} reads its cell`);
      assert.equal(answer.type.kind, kind, `${name} reads the cell at the type it states`);
    }
  }
  // A truth is not a pointer: the cell is the dynamic word and the read is
  // the truth of it, which is the conversion the source's condition states.
  const flag = stateRead(semantics.__value_flag as SemanticFunction, "main.ts:flag");
  const flagAnswer = stateAnswer(semantics.__value_flag as SemanticFunction);
  assert.equal(flagAnswer.k, "select");
  assert.ok(calls(flagAnswer).some((one) => one.call.callee === "blaze_rt_to_number" && one.call.args[0] === flag));
  const item = stateRead(semantics.__value_item as SemanticFunction, "main.ts:item");
  assert.equal(item.type.kind, "ref");
  assert.equal(item.call.returns.kind, "ref");
});

test("promise executors use source-impossible settle names without shadowing user functions", () => {
  assert.equal(builtinFor("__promise_resolve"), null);
  assert.equal(builtinFor("__promise_reject"), null);
  assert.ok(builtinFor(PROMISE_RESOLVE));
  assert.ok(builtinFor(PROMISE_REJECT));

  const source = [
    "function __promise_resolve(value: number): number { return value + 1; }",
    "function __promise_reject(value: number): number { return value + 2; }",
    "async function demo(): Promise<number> { return new Promise((resolve) => { resolve(__promise_resolve(3)); }); }",
    "async function failed(): Promise<number> { return new Promise((resolve, reject) => { reject(__promise_reject(4)); }); }",
    "console.log(await demo());",
    "",
  ].join("\n");
  const { phase, semantics } = resolved(source);
  const settleCalls = Object.values(semantics).flatMap(functionCalls);
  const resolve = settleCalls.find((one) => one.call.callee === PROMISE_RESOLVE);
  const reject = settleCalls.find((one) => one.call.callee === PROMISE_REJECT);
  assert.ok(resolve);
  assert.ok(reject);
  assert.equal(resolve.call.builtin, true);
  assert.equal(reject.call.builtin, true);
  assert.equal(resolve.call.args[0]?.k, "call");
  assert.equal(reject.call.args[0]?.k, "call");
  if (resolve.call.args[0]?.k === "call") {
    assert.equal(resolve.call.args[0].call.callee, "__promise_resolve");
    assert.equal(resolve.call.args[0].call.builtin, false);
  }
  if (reject.call.args[0]?.k === "call") {
    assert.equal(reject.call.args[0].call.callee, "__promise_reject");
    assert.equal(reject.call.args[0].call.builtin, false);
  }

  const executor = Object.values(semantics).find((fn) => functionCalls(fn).some((one) => one.call.callee === PROMISE_RESOLVE));
  assert.ok(executor);
  const reparsed = parseSemanticFunction(printSemanticFunction(executor), phase.program);
  assert.deepEqual(semanticFunctionProblems(reparsed), [], "the settle signature survives IR text");
  assert.ok(functionCalls(reparsed).some((one) => one.call.callee === PROMISE_RESOLVE && one.call.builtin));

  assert.ok(phase.body !== undefined);
  const program = resolveProgram(phase.body, phase.program, phase.objectNames, phase.objectLayouts, phase.objectKeys);
  assert.deepEqual(semanticIrProblems(program, phase.program), [], "the program still resolves its awaited promises");
});
