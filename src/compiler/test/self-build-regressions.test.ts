/**
 * Regressions found by asking the compiler to read its own sources.
 *
 * Each source here is a construct the compiler writes and the frontend used to
 * refuse, or a type rule that disagreed with itself. They are kept as small
 * programs so a change to the object pass, the boxing pass or the type rules is
 * caught without waiting for a whole self-build.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { phaseOf, programOf, semanticsOf } from "./phase.ts";
import { semanticFunctionProblems } from "../semantics/ir-validate.ts";
import { readTypeScriptModule } from "../semantics/typescript.ts";
import { parseSemanticFunction, printSemanticFunction } from "../semantics/ir-text.ts";
import { optimizeSemanticFunction } from "../semantics/optimize-ir.ts";

/** Contracts and resolves a program, returning the IR of one function. */
function resolved(source: string, name: string) {
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const fn = semanticsOf(phase)[name];
  assert.ok(fn !== undefined, `${name} is resolved`);
  const contract = phase.program.files[0].functions[name];
  assert.ok(contract !== undefined, `${name} has a contract`);
  return { fn, contract };
}

test("a counted loop's index is in scope in its bound and its step", () => {
  // The index is read in the `to` bound and the step of this `for`, not only in
  // its body. The object pass, the IR function and the IR validator each used
  // to refuse the loop as using an undeclared name; the frontend also has to
  // give up stating a reduction whose bound names its own index.
  const source = [
    "function scan(size: number): number {",
    "  let total = 0;",
    "  for (let offset = 0; offset < size + offset - offset; offset += offset - offset + 1) total += 1;",
    "  return total;",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "scan");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("a dynamic value is read as the text or number it is compared with", () => {
  const source = [
    "function probe(value: any, n: number): boolean {",
    '  return value === "known" && value > n;',
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "probe");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("a dynamic value is read as a truth beside a boolean", () => {
  const source = [
    "function probe(value: any): boolean {",
    "  return value === true;",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "probe");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("an exported object with a method is state read through its getter", () => {
  // A method in an object literal is code the defining module runs, not a const
  // value another module can copy. The scanner counts it as a field so the
  // object is state: the defining module writes the getter that builds the
  // whole literal, methods included. Missing it made `typeScriptFrontend` a
  // constant with only its one data field.
  const source = [
    "interface Tools { value: number; double(n: number): number }",
    "export const tools: Tools = {",
    "  value: 4,",
    "  double(n: number) { return n * 2; },",
    "};",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  assert.equal((read.analysis.state as ReadonlySet<string> | undefined)?.has("tools"), true, "the object is state");
  assert.equal((read.analysis.valueGetters as ReadonlyMap<string, unknown> | undefined)?.has("tools"), true, "the module writes a getter for it");
  assert.equal((read.analysis.constants as ReadonlyMap<string, unknown> | undefined)?.has("tools"), false, "the object is not a constant another module can copy");
});

test("a member read through a cast keeps the field's type", () => {
  // A cast to a declared type names its layout (`Piece__module`), while the
  // declaration is held under the bare name. The field a member read takes
  // from that layout used to be lost, so `Array.from` over a text field was
  // refused where the compiler source writes it.
  const source = [
    "interface Piece { value: string }",
    "interface Box { parts: Piece[] }",
    "function letters(box: Box): string[] {",
    "  return Array.from((box.parts[0] as { value: string }).value);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "letters");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("a conditional spread writes a field the expected type does not state", () => {
  // `...(rest ? { rest: true } : {})` writes a field the descriptor's type does
  // not declare. The arm that writes nothing leaves that type's zero, which is
  // taken from the value the written arm gives it.
  const source = [
    "interface Param { name: string; type: number }",
    "function make(rest: boolean): Param[] {",
    '  return [{ name: "x", type: 1, ...(rest ? { rest: true as const } : {}) }];',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "make");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("a conditional spread writes an unknown-typed field a declaration leaves out", () => {
  // The IR resolver writes a descriptor's `promise` field only when the held
  // value has one. The field's value is read through a `fieldOf` helper typed
  // `any`; its absence is the language's null, which is what `undefined` lowers
  // to, so the field can be written in both arms of the spread.
  const source = [
    "function fieldOf(value: unknown, key: string): any {",
    "  return (value as Record<string, unknown>)[key];",
    "}",
    "function descriptor(held: unknown): unknown {",
    "  return { kind: \"object\", ...(fieldOf(held, \"promise\") === undefined ? {} : { promise: fieldOf(held, \"promise\") }) };",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "descriptor");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("instanceof a built-in collection reads for a value the type does not name", () => {
  // A map and a set are one dictionary handle and a date is a number, so none
  // of them has a runtime kind to ask. The answer is the one the other built-in
  // classes give an untyped value: whether the value is there at all.
  const source = [
    "function tag(value: object): string {",
    "  return value instanceof Map ? `map` : value instanceof Set ? `set` : `object`;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "tag");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("an optional method parameter is callable without the argument", () => {
  // A method's `?` makes a shorter arity: the wrapper answers the zero of the
  // type it left out, so a call of the shorter form keeps its arity.
  const source = [
    "class Hub {",
    "  send(tag: string, extra?: number): string { return tag; }",
    "}",
    "export function demo(hub: Hub): string { return hub.send(`a`); }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "demo");
  const handle = fn?.handle as { body?: unknown } | undefined;
  assert.match(JSON.stringify(handle?.body ?? []), /Hub_send__1/, "the shorter arity is called");
});

test("a function type with no parameters takes no arguments", () => {
  const source = "export function f(x: unknown): void { (x as () => void)(); }\n";
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "f");
  const handle = fn?.handle as { body?: unknown } | undefined;
  const body = JSON.stringify(handle?.body ?? []);
  assert.match(body, /"params":\[\]/, "the invoke states no parameters");
});

test("a second cast still states the function's signature", () => {
  // `x as unknown as (n: number) => void` used to read the first assertion's
  // type, so the call became a named call and lost its function value.
  const source = "export function f(x: unknown): void { (x as unknown as (n: number) => void)(1); }\n";
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "f");
  const handle = fn?.handle as { body?: unknown } | undefined;
  const body = JSON.stringify(handle?.body ?? []);
  assert.match(body, /"k":"invoke"/, "the value is called through its signature");
});

test("a promise's settle functions read as callbacks", () => {
  // The machine's queue passes `resolve` and `reject` on to `then` inside the
  // executor that declares them. They are the builtins that settle the promise
  // rather than an invoke of a name the executor no longer holds.
  const source = [
    "export const take = <T>(task: () => T | Promise<T>): Promise<T> =>",
    "  new Promise<T>((resolve, reject) => {",
    "    Promise.resolve().then(task).then(resolve, reject).finally(() => {});",
    "  });",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  for (const fn of read.analysis.functions) {
    const handle = fn.handle as { body?: unknown } | undefined;
    const body = JSON.stringify(handle?.body ?? []);
    assert.doesNotMatch(body, /__refused_/, `${fn.name} has no refused hole`);
  }
  const settleCalls = read.analysis.functions.some((fn) => {
    const handle = fn.handle as { body?: unknown } | undefined;
    return JSON.stringify(handle?.body ?? []).includes('"name":"resolve"');
  });
  assert.ok(settleCalls, "the settle callback is a builtin call");
});

test("a call through valueOf and call keeps the value it names", () => {
  const source = [
    "export function demo(o: object, fn: (...args: unknown[]) => unknown): unknown {",
    "  const boxed = o.valueOf();",
    "  return fn.call(boxed, 1, 2);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "demo");
  const handle = fn?.handle as { body?: unknown } | undefined;
  const body = JSON.stringify(handle?.body ?? []);
  assert.match(body, /"k":"invoke"/, "the call goes through the function value");
});

test("a rest function type is called at the arity the source wrote", () => {
  const source = [
    "interface Emit { print: unknown }",
    "export function demo(emit: Emit): unknown[] {",
    "  return (emit.print as unknown as (...args: unknown[]) => unknown[])(1, 2, 3, 4, 5, 6);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "demo");
  const handle = fn?.handle as { body?: unknown } | undefined;
  const invokes: { args: unknown[]; params: { kind?: string; of?: unknown }[] }[] = [];
  const arityOf = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const one of value) arityOf(one);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const call = value as { k?: string; args?: unknown[]; params?: { kind?: string; of?: unknown }[] };
    if (call.k === "invoke" && call.args !== undefined) {
      invokes.push({ args: call.args, params: call.params ?? [] });
    }
    for (const one of Object.values(value)) arityOf(one);
  };
  arityOf(handle?.body ?? []);
  assert.equal(invokes.length, 1, "the call is through the function value");
  for (const invoke of invokes) {
    // The rest signature states the unknown element type for each argument the
    // call writes, so the invoke has the same six parameters as arguments.
    assert.equal(invoke.params.length, 6, "the invoke states one parameter per argument");
    assert.equal(invoke.args.length, 6, "six arguments were written");
    for (const parameter of invoke.params) {
      assert.equal(parameter.kind, "ref");
      assert.equal(parameter.of, null, "each parameter is the unknown reference type");
    }
  }
});

test("a text and a reference pass to a dynamic number parameter", () => {
  const source = [
    "function takesNumber(n: number): number { return n; }",
    "export function demo(text: string, value: unknown): number {",
    "  return takesNumber(text) + takesNumber(value);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the calls resolve");
});

test("the length of a dynamic value asks the runtime", () => {
  const source = [
    "export function demo(value: unknown): number {",
    "  if (!Array.isArray(value) || value.length === 0) return 0;",
    "  return value.length;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the length reads resolve");
});

test("an index that arrived as text is read as a number", () => {
  const source = [
    "function entry(): [string, string] { return [`a`, `b`]; }",
    "export function demo(): string {",
    "  const pair = entry();",
    "  const at = pair[0] as unknown as number;",
    "  const words = [`x`, `y`];",
    "  return words[at];",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the element read resolves");
});

test("fieldOf on a named record reads the field at its type", () => {
  const source = [
    "function fieldOf(value: unknown, key: string): any { return value; }",
    "interface Size { value: number; next: number }",
    "function read(): Size { return { value: 2, next: 3 }; }",
    "export function demo(): number {",
    "  const size = read();",
    "  return (fieldOf(size, `next`) as number) + (fieldOf(size, `value`) as number);",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the two fields add as numbers");
});

test("a wide result answers a function declared to return a number", () => {
  const source = [
    "function wide(text: string): bigint { return BigInt(text); }",
    "export function demo(text: string): number | bigint { return wide(text); }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the wide result converts");
});

test("a block of bytes passes where a text is expected", () => {
  const source = [
    "function write(_path: string, _text: string): void { return; }",
    "export function demo(path: string): void {",
    "  const bytes: number[] = [72, 105];",
    "  write(path, bytes as unknown as string);",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the byte block converts to text");
});

test("a wide number shifts by a machine-word count", () => {
  const source = [
    "export function demo(n: bigint, shift: bigint): bigint {",
    "  return n << shift;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the shift count narrows");
});

test("an absent conditional arm takes the type the other arm answers", () => {
  const source = [
    "export function demo(flag: boolean): string[] {",
    "  const held: string[] | undefined = flag ? [`a`] : undefined;",
    "  return held ?? [`b`];",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "both arms read at the list type");
});

test("a folded typeof comparison is a boolean a logical accepts", () => {
  const source = [
    "export function demo(text: string, flag: boolean): boolean {",
    "  return typeof text !== `string` || flag;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the folded truth is boolean");
});

test("a folded Array.isArray test is a boolean a negation accepts", () => {
  const source = [
    "function fieldOf(v: unknown, k: string): any { return v; }",
    "export function demo(candidate: unknown): void {",
    "  const candidates = fieldOf(candidate, 'candidates') as unknown[];",
    "  if (!Array.isArray(candidates)) return;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the folded truth negates");
});

test("fieldOf's field shape decides a chained method on an unshaped read", () => {
  const source = [
    "function fieldOf(v: unknown, k: string): any { return v; }",
    "interface L { params: string[] }",
    "export function demo(l: L, n: number): unknown {",
    "  return fieldOf(l, 'params').slice(n);",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "slice is the list's method");
});

test("negating an unsigned wide number writes its two's complement", () => {
  const source = [
    "export function demo(n: u256): u256 { return -n; }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the negation resolves");
});

test("a dynamic value written into a list slot reads its block", () => {
  const source = [
    "function fieldOf(value: unknown, key: string): unknown { return value; }",
    "export function demo(value: unknown): number {",
    "  let items: number[] = [];",
    "  items = fieldOf(value, `items`) as number[];",
    "  return items.length;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the assignment resolves");
});

test("a dynamic value asserted as a list reads through the runtime", () => {
  const source = [
    "function fieldOf(value: unknown, key: string): unknown { return value; }",
    "export function demo(parsed: unknown): number {",
    "  const lines = fieldOf(parsed, `requires`) as string[];",
    "  return lines.length;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the asserted list resolves");
});

test("a machine whole passed to a wide parameter is widened", () => {
  const source = [
    "function takesWide(n: u256): u256 { return n; }",
    "export function demo(n: bigint): u256 { return takesWide(n); }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the wide call resolves");
});

test("keys of an empty literal are an empty list", () => {
  const source = [
    "export function demo(): number {",
    "  const selected = {} as Record<string, string>;",
    "  return Object.keys(selected).length;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "demo");
  const handle = fn?.handle as { body?: unknown } | undefined;
  assert.doesNotMatch(JSON.stringify(handle?.body ?? []), /__refused_/, "the read has no refused hole");
});

test("a dictionary handle viewed as a named record crosses at the declare", () => {
  // The contract pass reads the result of `unitContract` as a dictionary
  // handle; viewing it as a named record crosses through the pointer it names.
  const source = [
    "interface Contract { name: string }",
    "function unitContract(unit: unknown): Record<string, unknown> { return {}; }",
    "export function demo(): string {",
    "  const contract = unitContract(1) as unknown as Contract;",
    "  return contract.name;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the declare resolves");
});

test("a cast of a call result does not cross a reference to a pointer", () => {
  const source = [
    "interface T { name: string }",
    "function get(o: unknown): unknown { return o; }",
    "export function f(o: unknown): T { return get(o) as T; }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "f");
  const handle = fn?.handle as { body?: unknown } | undefined;
  assert.doesNotMatch(JSON.stringify(handle?.body ?? []), /blaze_pointer_of_handle/, "the call result keeps its reference");
});

test("a reference written into a number slot crosses as its handle", () => {
  // `Record<string, unknown>` is a dictionary handle in the contract, while a
  // named record is a reference. Writing one into the other asks the runtime
  // for the handle the reference names.
  const source = [
    "interface Project { name: string }",
    "export function demo(p: Project): string {",
    "  let fields: Record<string, unknown> = {};",
    "  fields = p;",
    '  return String(fields["name"]);',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the assignment resolves");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /blaze_rt_number_of_ref/, "the reference becomes a handle");
});

test("a field read on an empty fallback goes by name", () => {
  // `fieldOf(x, "left") ?? {}` narrows to an empty object in one arm, and the
  // body reads `k` on the choice. The descriptor answers absence for that arm
  // instead of laying a field the literal never wrote.
  const source = [
    "export function tag(x: unknown): string {",
    "  const left = x as { left?: { k: string } };",
    "  const chosen = left.left ?? {};",
    '  return String(chosen.k);',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "tag");
  const handle = fn?.handle as { body?: unknown } | undefined;
  assert.doesNotMatch(JSON.stringify(handle?.body ?? []), /__refused_/, "the read has no refused hole");
});

test("a recursive arrow passed to some reads through an array test", () => {
  // `Array.isArray` narrows an untyped value to a list in the branch it holds,
  // so `some` is the collection method and the self-reference is its callback.
  const source = [
    "export function walk(n: unknown): boolean {",
    "  const visit = (node: unknown): boolean =>",
    "    Array.isArray(node) ? node.some(visit) : node !== null;",
    "  return visit(n);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  assert.ok(read.analysis.functions.length > 0, "the walker and its arrow are read as functions");
  for (const fn of read.analysis.functions) {
    const handle = fn.handle as { body?: unknown } | undefined;
    assert.doesNotMatch(JSON.stringify(handle?.body ?? []), /__refused_/, `${fn.name} has no hole`);
  }
});

test("a map and a set narrow through instanceof", () => {
  const source = [
    "export function read(value: object): string {",
    "  if (value instanceof Map) return [...value.entries()].length.toString();",
    "  if (value instanceof Set) return [...value].length.toString();",
    "  return `none`;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "read");
  const handle = fn?.handle as { body?: unknown } | undefined;
  const body = JSON.stringify(handle?.body ?? []);
  assert.doesNotMatch(body, /__refused_/, "neither branch has a refusal hole");
  assert.match(body, /"name":"__collect_module_0"/, "the map branch is lowered to a collection helper");
  assert.match(body, /blaze_rt_dict_key_at|blaze_rt_dict_value_at_ref/, "the map entries are read as key/value pairs");
  assert.match(body, /"name":"__collect_module_1"/, "the set branch is lowered to a collection helper");
  assert.match(body, /"element":"text"/, "the set branch collects texts");
});

test("a number added to or compared with a text writes as text", () => {
  const source = [
    "export function demo(index: number): string {",
    '  return `item ${index}` + (index === 1 ? `!` : `?`);',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the addition resolves");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /concat\[text\]/, "the addition is a text concatenation");
  assert.match(ir, /to_text/, "the number is written as text");
});

test("an object returned at a declared type lays out its optional fields", () => {
  // Two literals that write the same declared interface must be one layout,
  // even where one leaves an optional field out: a read of that field through
  // an unshaped reference then has one offset to choose.
  const source = [
    "interface Call { name: string; grid?: number; awaiting?: boolean }",
    "export function a(): Call { return { name: `a`, grid: 1, awaiting: true }; }",
    "export function b(): Call { return { name: `b` }; }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  for (const name of ["a", "b"]) {
    const fn = read.analysis.functions.find((one) => one.name === name);
    const handle = fn?.handle as { body?: { value?: { fields?: { name: string }[] } }[] } | undefined;
    const fields = (handle?.body?.[0]?.value?.fields ?? []).map((field) => field.name);
    assert.deepEqual(fields, ["name", "grid", "awaiting"], `${name} writes every declared field`);
  }
});

test("an object with no fields still has a size", () => {
  // Every layout a contract holds is allocated by a backend, so an empty
  // object is a byte rather than a zero-sized layout no backend can pass.
  const program = programOf("typescript", { "1.ts": "function f(): any { const empty = {}; return empty; }\nmain();\n" }, "1.ts");
  const objects = program.files[0]?.functions["f"]?.definition.objects ?? {};
  assert.ok(Object.values(objects).length > 0, "the empty object has a layout");
  for (const layout of Object.values(objects)) {
    assert.ok(Number(layout.size) > 0, "the layout can be allocated");
  }
});

test("a block refuses a name it declares twice", () => {
  // The program-body parser refused the duplicate, and the function-body
  // parser kept both with the last winning. JavaScript refuses the program,
  // and the native host had a duplicate `const timedOut` the hole hid.
  const source = [
    "function twice(): number {",
    "  const value = 1;",
    "  const value = 2;",
    "  return value;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.ok(
    read.refused.some((one) => /declared twice/.test(one.message)),
    `the duplicate is refused: ${read.refused.map((one) => one.message).join("; ")}`,
  );
});

test("an indexed access type names the field's declaration", () => {
  // `value as Analysis["classes"]` names the type the declaration gives the
  // field. The cast used to read as an unshaped handle, and the literal was
  // laid out with a handle where the reader expected the class table pointer.
  const source = [
    "interface ClassTable { names: string[] }",
    "interface Analysis { path: string; classes?: ClassTable }",
    "function make(table: unknown): Analysis {",
    "  return { path: `x`, classes: table as Analysis[\"classes\"] };",
    "}",
    "function main(): void { console.log(make({ names: [] }).path); }",
    "main();",
    "",
  ].join("\n");
  const program = programOf("typescript", { "1.ts": source }, "1.ts");
  const objects = program.files[0]?.functions["make"]?.definition.objects ?? {};
  const layout = Object.values(objects).find((one) => (one.fields ?? []).some((field) => field.name === "classes"));
  const field = (layout?.fields ?? []).find((one) => one.name === "classes");
  assert.match(String(field?.type), /^ref<ClassTable/, "the field is the class table pointer");
});

test("a class list of records names the element's layout", () => {
  // `Token[]` is a list whose element the `Token` declaration lays out. The
  // list shape carries no name of its own, so reading it through the shape
  // alone made the element an unshaped handle and the parser read token
  // pointers as boxed values.
  const source = [
    "interface Item { value: number }",
    "class Bag {",
    "  items: Item[];",
    "  constructor(items: Item[]) { this.items = items; }",
    "}",
    "const bag = new Bag([]);",
    "",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": source }, "1.ts");
  const constructor = phase.program.files[0]?.functions["Bag"];
  assert.ok(constructor !== undefined, "the class constructor has a contract");
  const items = constructor.function.params.find((param) => param.name === "items");
  assert.equal(items?.type, "slice<ref<Item__1>>", "the constructor takes the list of the declared record");
  const program = programOf("typescript", { "1.ts": source }, "1.ts");
  const layout = program.files[0]?.functions["Bag"]?.definition.objects?.["Bag"];
  const field = (layout?.fields ?? []).find((one) => one.name === "items");
  assert.equal(field?.type, "slice<ref<Item__1>>", "the field holds the list of the declared record");
});

test("a field of globalThis reads through its host service", () => {
  // The wasm boundary reads the host's WebAssembly off `globalThis`. A field of
  // the host object is a service the platform answers, not a name a compiled
  // function holds, so the cast and the bracket read still lower to that call.
  const source = [
    "interface Engine { validate(bytes: number[]): boolean }",
    "export function probe(bytes: number[]): boolean {",
    '  const engine = (globalThis as unknown as Record<string, unknown>)["WebAssembly"] as Engine | undefined;',
    "  return engine === undefined ? false : engine.validate(bytes);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "probe");
  const handle = fn?.handle as { body?: unknown } | undefined;
  assert.match(JSON.stringify(handle?.body ?? []), /webAssemblyEngine/);
});

test("a recursive arrow passed as a callback reads as a function value", () => {
  // The probe walker hands itself to `some`. Inside its own body the name is a
  // function value, not an unbound name the object pass would refuse.
  const source = [
    "export function walk(value: unknown[]): boolean {",
    "  const visit = (node: unknown): boolean => {",
    "    if (Array.isArray(node)) return node.some(visit);",
    "    return node !== null;",
    "  };",
    "  return visit(value);",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const closure = read.analysis.functions.find((one) => one.name.startsWith("__closure_module"));
  assert.ok(closure !== undefined, "the arrow is lifted to a function");
  const handle = closure.handle as { body?: unknown } | undefined;
  const body = JSON.stringify(handle?.body ?? []);
  assert.doesNotMatch(body, /"name":"visit"/, "the self-reference is not an unbound name");
});

test("a callback read through a cast is called through the value", () => {
  // The target review callback is read off an opaque request with a cast to a
  // function type. The cast's shape has to survive the handle-to-pointer read,
  // so an optional call of the local is an `invoke` of the value and not a call
  // of a function the program does not compile.
  const source = [
    "interface Progress { stage: string }",
    "export function review(request: unknown): void {",
    "  const notify = (request as { onReview?: ((progress: Progress) => void) }).onReview;",
    '  notify?.({ stage: "target" });',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const fn = read.analysis.functions.find((one) => one.name === "review");
  const handle = fn?.handle as { body?: unknown } | undefined;
  const body = JSON.stringify(handle?.body ?? []);
  assert.match(body, /"k":"invoke"/, "the callback is called through its value");
});

test("a function reading a module collection stays a function of the module", () => {
  // A map the module writes is read through its getter, which a compiled
  // function can call. A function that reads it is not one the running program
  // holds as a name, so it stays with the module rather than its program body.
  const source = [
    "const tags = new Map<string, string>();",
    "function add(key: string, value: string): void { tags.set(key, value); }",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  assert.ok(read.analysis.functions.some((fn) => fn.name === "add"), "the reader is a module function");
  assert.equal(read.analysis.body.length, 0, "a library module has no program body");
});

test("a non-exported generator is a function of the module", () => {
  // A library module has no program body: a function written after `function*`
  // must be prescanned as the module's function, not left as top-level code.
  const source = [
    "export function head(): string {",
    "  return first().join(\",\");",
    "}",
    "function* first(): Generator<string> {",
    '  yield "a";',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  assert.ok(read.analysis.functions.some((fn) => fn.name === "first"), "the generator is a module function");
  assert.equal(read.analysis.body.length, 0, "a library module has no program body");
});

test("a generator reads as the list its yields write", () => {
  // The JSON store walks a value in bounded batches with `yield` and `yield*`.
  // A generator is read as the list it yields, so the `Generator<string>` a
  // function states is the list a caller walks with for..of.
  const source = [
    "function* chunks(): Generator<string> {",
    '  yield "a";',
    "  yield* more();",
    "}",
    "function* more(): Generator<string> {",
    '  yield "b";',
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const collected = read.analysis.functions.find((fn) => fn.name === "chunks");
  assert.deepEqual(collected?.returns, { kind: "slice", of: { kind: "text" } });
});

test("in asks whether an index is one a list holds", () => {
  // The structural hash walks a sparse list with `index in array`. A list holds
  // the indexes it wrote, so the question is the bounds question, and the index
  // is read once for the two comparisons.
  const source = [
    "function present(list: number[], index: number): boolean {",
    "  return index in list;",
    "}",
    "",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "present");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("a function reference held in a module object's field is callable", () => {
  const source = [
    "function f(): number { return 1; }",
    "const table = { fn: f };",
    "export function call(): number { return table.fn(); }",
    "main();",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const { fn, contract } = resolved(source, "call");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the field holds the function");
});

test("a pair map's index parameter is the position, not the element", () => {
  const source = [
    "interface Row { export: string }",
    "function rows(): Row[] { return [{ export: `a` }]; }",
    "export function demo(): number {",
    "  const base = 10;",
    "  const map = new Map(rows().map((one, index) => [one.export, base + index]));",
    "  return map.get(`a`) ?? 0;",
    "}",
    "main();",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const functions = read.analysis.functions.map((one) => one.name);
  const collect = functions.find((name) => name.startsWith("__collect_"));
  assert.ok(collect !== undefined, "a collect helper was written");
  const helper = read.analysis.functions.find((one) => one.name === collect) as { handle?: { body?: unknown } } | undefined;
  const body = JSON.stringify(helper?.handle?.body ?? []);
  assert.match(body, /"right":\{"k":"ident","name":"at"\}/, "the index is the loop position");
});

test("Object.hasOwn on an object a function returns reads the keys it declared", () => {
  const source = [
    "const T = { a: 1, b: 2 };",
    "function table(): { a: number; b: number } { return T; }",
    "export function demo(k: string): boolean { return Object.hasOwn(table(), k); }",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the declared keys answer the question");
});

test("a class method's unannotated default parameter takes the default's type", () => {
  const source = [
    "class C { used = 0;",
    "  private reserve(bytes: number, alignment = 8): number {",
    "    this.used = Math.ceil((this.used + bytes) / alignment) * alignment;",
    "    return this.used - bytes;",
    "  }",
    "  run(): number { return this.reserve(4); }",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "C_reserve");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the alignment is a number");
});

test("Map.delete answers the truth a boolean method declares", () => {
  const source = [
    "class SetOf {",
    "  private map: Map<string, number> = new Map();",
    "  delete(key: string): boolean { return this.map.delete(key); }",
    "}",
    "export function demo(): boolean { const s = new SetOf(); return s.delete(`a`); }",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "SetOf_delete");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "delete is a truth");
});

test("an untyped field read is a number when it is added", () => {
  const source = [
    "function fieldOf(v: unknown, k: string): any { return v; }",
    "export function demo(arg: unknown, bytes: number): number {",
    "  return bytes + (fieldOf(arg, `at`) as number);",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the dynamic operand reads as a number");
});

test("BigInt of a number passed to a machine word is that number", () => {
  // A `bigint` parameter is the machine word a compiled function reads, so the
  // call reaches the IR: the wide carrier `BigInt(count)` built only for the
  // source's type is the number it was built from.
  const source = [
    "function move(register: number, value: bigint): number { return register; }",
    "export function demo(count: number): number { return move(0, BigInt(count)); }",
    "",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the call resolves");
  const ir = printSemanticFunction(fn);
  assert.match(
    ir,
    /call\[f64\] move \[arg\[f64\] const\[f64\] 0 arg\[i64\] local\[f64\] count\]/,
    "the argument is the number, not its wide carrier",
  );
  assert.doesNotMatch(ir, /BigInt/, "no wide value is built for the machine word");
});

test("a dynamic loop bound rounds at a number, not a reference", () => {
  const source = [
    "function fieldOf(v: unknown, k: string): any { return v; }",
    "export function demo(value: unknown): number {",
    "  const bound = fieldOf(value, `limbs`);",
    "  let sum = 0;",
    "  for (let i = 0; i < bound; i += 1) sum += i;",
    "  return sum;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the bound converts to a number");
});

test("a negated literal beside a wide number widens with its sign folded in", () => {
  const source = [
    "export function demo(flag: boolean, wide: u256): u256 {",
    "  return (flag ? -1n : 1n) * wide;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the small side widens");
});

test("a deep copy of a list of untyped values validates", () => {
  // The compiler's own frontend copies the call arguments it read — a list of
  // untyped values — with structuredClone. The builtin is declared to take the
  // untyped reference because the contract language has no one type for a
  // number, text, reference and list, but the call carries the list's real
  // type. The validator used to hold it against the builtin's reference and
  // refuse the function.
  const source = [
    "export function demo(values: any[]): any[] {",
    "  const copy = structuredClone(values);",
    "  return copy;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "a list is a value the deep copy takes");
});

test("a union of a record and primitives is the dynamic value it is", () => {
  // `Value = number | boolean | string | Bytes` is the verifier's value: a
  // function that returns one may hand back a truth, a number, a text or the
  // record. Naming the record's layout as the return type made the C function
  // answer a `struct Value *` where the source answered `true`, and the
  // self-build reached `parseScalar` exactly that way.
  const source = [
    "interface Bytes { data: number[] }",
    "type Value = number | boolean | string | Bytes;",
    "function parse(type: string, text: string): Value {",
    "  if (type === `bool`) return text === `1`;",
    "  if (type === `num`) return 3;",
    "  return { data: [1] };",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "parse");
  assert.equal(fn.returns.kind, "ref", "the value is a reference");
  assert.equal(fn.returns.of, null, "the reference names no element");
  assert.equal(fn.returns.name, undefined, "the reference names no layout");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});

test("a union's shape does not type a numeric field read as the union", () => {
  // The compiler's own program parser reads `fieldOf(value, "offset")` where
  // `value` is a union with one variant holding a `ProgramValue` under that
  // key. The read's shape names the union, but the `let` of a choice between
  // it and zero holds a number. The declaration used to take the shape's
  // named reference as its type, so `offset += 1` was a write through a record
  // reference rather than a number.
  const source = [
    "type P = { k: `a`; offset: P } | { k: `b`; offset: number };",
    "function fieldOf(value: unknown, key: string): any { return (value as any)[key]; }",
    "export function demo(v: P): number {",
    "  let offset = v.k === `a` ? fieldOf(v, `offset`) : 0;",
    "  offset += 1;",
    "  return offset;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the decision holds a number");
});

test("a wide value beside a machine-word field reads as its low limb", () => {
  // The bitset utility shifts a wide whole and writes it into a `bigint` field
  // the file laid out at a machine word, and complements the wide mask before
  // an `&=`. The wide value is read at its low limb in both, the same narrowing
  // a wide number already makes when it is written into a narrow slot.
  const source = [
    "class Bits {",
    "  private bits: bigint = 0n;",
    "  add(n: number): void { this.bits |= 1n << BigInt(n); }",
    "  remove(n: number): void { this.bits &= ~(1n << BigInt(n)); }",
    "}",
    "main();",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": source }, "1.ts");
  for (const name of ["Bits_add", "Bits_remove"]) {
    const fn = semanticsOf(phase)[name];
    const contract = phase.program.files[0].functions[name];
    assert.ok(fn !== undefined, `${name} is resolved`);
    assert.deepEqual(semanticFunctionProblems(fn, contract), [], `${name} writes one machine word`);
  }
});

test("an async arrow carries its text payload beside a promise handle", () => {
  // An async arrow is lifted like any other closure. Its own signature must
  // still answer the promise handle, with the text payload beside the contract;
  // otherwise a caller's await hands the text to Promise.await.value, which
  // takes the handle, and the validator refuses the function.
  const source = [
    "export async function demo(flag: boolean): Promise<string | undefined> {",
    "  const maybe = async (): Promise<string | undefined> => flag ? `x` : undefined;",
    "  const value = await maybe();",
    "  return value;",
    "}",
    "main();",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": source }, "1.ts");
  const semantics = semanticsOf(phase);
  const lifted = Object.entries(semantics).find(([name]) => name.startsWith("__closure_"));
  assert.ok(lifted !== undefined, "the async arrow was lifted");
  const [name] = lifted as [string, ReturnType<typeof semanticsOf>[string]];
  const contract = phase.program.files[0].functions[name];
  assert.equal(contract.function.returns, "ref<any>", "the arrow answers a promise handle");
  // `string | undefined` is the dynamic value, so the payload is the word the
  // promise carries beside the handle; the await reads it as a text.
  assert.equal(contract.promise, "ref<any>", "the text payload travels beside it");
  const demo = semantics["demo"];
  const demoContract = phase.program.files[0].functions["demo"];
  assert.deepEqual(semanticFunctionProblems(demo, demoContract), [], "await reads the handle as text");
  assert.match(printSemanticFunction(demo), /Promise\.await\.(?:text|value) \[arg\[ref<any>\] \[call\[ref<any>\]/, "the await takes the closure's handle");
});

test("an awaited record keeps the payload's named layout", () => {
  // Promise.await.value answers an opaque handle, but the contract names the
  // record it carries. The await must keep that named reference so a field read
  // is a number rather than a read through ref<any>.
  const source = [
    "interface Result { value: number }",
    "async function get(): Promise<Result> { return { value: 7 }; }",
    "export async function demo(): Promise<number> {",
    "  const result = await get();",
    "  return result.value;",
    "}",
    "main();",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the awaited record keeps its layout");
  assert.match(printSemanticFunction(fn), /Promise\.await\.value \[arg\[ref<any>\]/);
  assert.match(printSemanticFunction(fn), /load_field\[f64\] local\[ref<Result/, "the field is read at its declared type");
});

test("a walk over a union's list keeps its elements unshaped", () => {
  // The list's element is an unshaped handle, but the synthetic local was
  // bound to the frontend's layout for `{ value: string }`. The annotation then
  // read `item.value` as text instead of asking the record it is.
  const source = [
    'type Node = { k: "list"; items: { value: string }[] } | { k: "text"; value: string };',
    "function count(node: Node): number {",
    "  let n = 0;",
    '  if (node.k === "list") {',
    "    for (const item of node.items) n += item.value.length;",
    "  }",
    "  return n;",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const fn = semanticsOf(phase)["count"];
  assert.ok(fn !== undefined, "count is resolved");
  const text = printSemanticFunction(fn);
  assert.match(text, /for_of\[ref<any>\]/);
  assert.doesNotMatch(text, /for_of\[ref<Record_value/);
});

test("a named reference field is read by name when its layouts disagree", () => {
  // An unshaped value's field read at a named reference type must not pick the
  // first layout whose field is text: many layouts hold a field of that name at
  // other offsets and types, so the read goes through the record's descriptor.
  const source = [
    'type Expr = { kind: "text"; text: string } | { kind: "number"; value: number };',
    "interface RefA { value: Expr; pad: number }",
    "interface RefB { pad: number; value: Expr }",
    "interface TextPart { k: string; value: string }",
    "function take(value: Expr): string { return value.kind; }",
    "function part(p: TextPart): string { return p.value; }",
    "function a(x: RefA): string { return take(x.value); }",
    "function b(x: RefB): string { return take(x.value); }",
    "function walk(pairs: any[]): string {",
    '  let out = "";',
    "  for (const pair of pairs) out += take(pair.value as Expr);",
    "  return out;",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const fn = semanticsOf(phase)["walk"];
  assert.ok(fn !== undefined, "walk is resolved");
  const contract = phase.program.files[0].functions["walk"];
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the descriptor read is a value the call takes");
  const text = printSemanticFunction(fn);
  assert.match(text, /blaze_rt_object_get_from_handle/);
});

test("a named reference field no layout holds at its kind is read by name", () => {
  // The layouts write `value` only as text, so filtering the read to the
  // reference's kind leaves no candidate. Answering with the reference itself
  // dropped the field: `take(pair.value as Expr)` passed `pair`. The record
  // still carries the field, so the read is asked of it by name.
  const source = [
    "interface Expr { kind: string }",
    "interface TextPart { k: string; value: string }",
    "function take(value: Expr): string { return value.kind; }",
    "function walk(pairs: any[]): string {",
    '  let out = "";',
    "  for (const pair of pairs) out += take(pair.value as Expr);",
    "  return out;",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const fn = semanticsOf(phase)["walk"];
  assert.ok(fn !== undefined, "walk is resolved");
  const contract = phase.program.files[0].functions["walk"];
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the descriptor read is a value the call takes");
  assert.match(printSemanticFunction(fn), /blaze_rt_object_get_from_handle/);
});

test("an exhaustive switch over a tagged union leaves the function", () => {
  // The compiler's own scanners switch on a union's tag and return from every
  // arm. The frontend used to lower the chain without an else, so the IR
  // validator saw a function that could fall past its last statement.
  const source = [
    "interface NumberItem { k: \"number\"; n: number }",
    "interface TextItem { k: \"text\"; s: string }",
    "type Item = NumberItem | TextItem;",
    "function name(item: Item): string {",
    "  switch (item.k) {",
    "    case \"number\": return \"number\";",
    "    case \"text\": return \"text\";",
    "  }",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "name");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
  assert.match(printSemanticFunction(fn), /a value the switch does not name/, "the impossible arm leaves");
});

test("an arm that calls a never-returning helper leaves the block", () => {
  // `fail(...): never` is how the compiler's sources refuse. A body that ends
  // in one of those calls does not fall out of its end, even though the IR
  // writes an ordinary call statement.
  const source = [
    "function fail(message: string): never { throw message; }",
    "function answer(ok: boolean): number {",
    "  if (ok) return 1;",
    "  fail(`no`);",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const semantics = semanticsOf(phase);
  const fn = semantics["answer"];
  const contract = phase.program.files[0].functions["answer"];
  assert.ok(fn !== undefined && contract !== undefined, "answer is resolved");
  assert.deepEqual(
    semanticFunctionProblems(fn, contract, new Map(Object.entries(semantics))),
    [],
    "the never-returning call leaves the arm",
  );
});

test("a tail switch of a function that states no result falls off", () => {
  // An unannotated function states no result, and a switch that is its whole
  // tail is not a claim that every value is named: falling past it is the
  // source's own `undefined`. Reading the claim used to read the absent return
  // type and throw before the body was read.
  const fallOff = [
    "function fallOff(value: string) {",
    "  switch (value) {",
    '    case "text": return;',
    "  }",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(fallOff, "fallOff");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
  assert.doesNotMatch(printSemanticFunction(fn), /a value the switch does not name/);
  // A stated non-void result is the claim, and its tail still leaves by an arm.
  const answered = [
    "function answered(value: string): number {",
    "  switch (value) {",
    '    case "text": return 1;',
    "  }",
    "}",
  ].join("\n");
  const declared = resolved(answered, "answered");
  assert.match(printSemanticFunction(declared.fn), /a value the switch does not name/);
});

test("a loop that returns does not prove its caller never answers", () => {
  // `while (true) { return 1; }` never leaves by its condition, but its body
  // returns, so the caller of it continues. Reading the loop as a raise let a
  // non-void function that fell off its end pass the return check.
  const source = [
    "function first(): number {",
    "  while (true) {",
    "    return 1;",
    "  }",
    "}",
    "function caller(): number {",
    "  if (process.argv.length < 0) return 2;",
    "  first();",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const semantics = semanticsOf(phase);
  const fn = semantics["caller"];
  const contract = phase.program.files[0].functions["caller"];
  assert.ok(fn !== undefined && contract !== undefined, "caller is resolved");
  const problems = semanticFunctionProblems(fn, contract, new Map(Object.entries(semantics)));
  assert.ok(
    problems.some((one) => one.includes("the body returns nothing")),
    `the fallthrough is refused: ${problems.join("; ")}`,
  );
});

test("a loop buffer is a read, so the binding it names survives", () => {
  // A `for..of` names its buffer as a bare string rather than as a value, so a
  // census of the values alone did not see the read. Hoisting the loop's length
  // left the binding read only by the loop, and the pass that drops unread
  // bindings dropped it: the IR then walked `__walk0`, which the function never
  // declared. The compiler writes this shape as
  // `for (const line of target.closeProgram(releases))`.
  const source = [
    "function pages(): any {",
    '  return ["a", "b"];',
    "}",
    "function lines(): string {",
    '  let text = "";',
    "  for (const line of pages()) text += line;",
    "  return text;",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const semantics = semanticsOf(phase);
  const fn = semantics["lines"];
  const contract = phase.program.files[0].functions["lines"];
  assert.ok(fn !== undefined && contract !== undefined, "lines is resolved");
  const optimized = optimizeSemanticFunction(fn, new Map(Object.entries(semantics)));
  assert.deepEqual(semanticFunctionProblems(optimized, contract, new Map(Object.entries(semantics))), []);
});

test("a dynamic value read as a list states the list the call answers", () => {
  // `for (const value of (fieldOf(service, "extra") as number[]) ?? [])` reads
  // the runtime's dynamic block at the list type the other arm gives it. The
  // block service answers the elements the value holds, so the call a read
  // types as `[f64; 0]` is the carried form of the builtin's untyped
  // reference, not a second return type. The text writes the element type and
  // the read that called it, so the block it states has to read back.
  const source = [
    "function fieldOf(value: unknown, key: string): any {",
    "  return (value as Record<string, unknown>)[key];",
    "}",
    "function total(service: any): number {",
    "  let sum = 0;",
    '  for (const value of (fieldOf(service, "extra") as number[] | undefined) ?? []) sum += value;',
    "  return sum;",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const semantics = semanticsOf(phase);
  const fn = semantics["total"];
  const contract = phase.program.files[0].functions["total"];
  assert.ok(fn !== undefined && contract !== undefined, "total is resolved");
  assert.deepEqual(semanticFunctionProblems(fn, contract, new Map(Object.entries(semantics))), []);
  const text = printSemanticFunction(fn);
  assert.deepEqual(
    semanticFunctionProblems(parseSemanticFunction(text, phase.program), contract, new Map(Object.entries(semantics))),
    [],
    "the call states the list the printed value is",
  );
});

test("a text codec a module holds is the zero its contract states", () => {
  // `new TextEncoder()` is a compile-time marker, and a module value built by
  // a call is read through the getter the module writes for it. The getter
  // returned `ref<__TextEncoder>`, a layout no contract can name, and the IR
  // reader refused the text before the C backend could lower it.
  const lib = [
    "const ENCODER = new TextEncoder();",
    "export function bytes(text: string): number {",
    "  return ENCODER.encode(text).length;",
    "}",
  ].join("\n");
  const phase = phaseOf(
    "typescript",
    { "1.ts": 'import { bytes } from "./lib.ts";\nconsole.log(bytes("x"));\n', "lib.ts": lib },
    "1.ts",
  );
  const semantics = semanticsOf(phase);
  const name = Object.keys(semantics).find((one) => one.startsWith("__value_ENCODER"));
  assert.ok(name !== undefined, "the module wrote a getter for the encoder");
  const fn = semantics[name as string];
  const contract = phase.program.files.flatMap((file) => Object.entries(file.functions)).find(([one]) => one === name)?.[1];
  assert.ok(fn !== undefined && contract !== undefined, "the getter is resolved");
  assert.deepEqual(semanticFunctionProblems(fn, contract, new Map(Object.entries(semantics))), []);
  const text = printSemanticFunction(fn);
  assert.doesNotMatch(text, /__TextEncoder/, "the contract's number is what the getter holds");
  assert.deepEqual(
    semanticFunctionProblems(parseSemanticFunction(text, phase.program), contract, new Map(Object.entries(semantics))),
    [],
    "the printed IR reads back",
  );
});

test("a void callback's concise body runs a value-returning call", () => {
  // The compiler's own frontend hands `(name) => called.add(name)` to a walk
  // that takes a void callback. The arrow is void, but the call its concise
  // body answers is the dictionary's f64. The lowering used to hand that value
  // back and the validator refused a void body with a return value; the call
  // has to run for what it does instead.
  const source = [
    "function each(f: (n: number) => void): void { f(1); }",
    "export function demo(): void {",
    "  const nums = new Map<number, number>();",
    "  each((n) => nums.set(n, 1));",
    "}",
    "main();",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\n` }, "1.ts");
  const lifted = Object.entries(semanticsOf(phase)).find(([name]) => name.startsWith("__closure_"));
  assert.ok(lifted !== undefined, "the concise arrow was lifted");
  const [name, fn] = lifted as [string, ReturnType<typeof semanticsOf>[string]];
  const contract = phase.program.files[0].functions[name];
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the void arrow returns nothing");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /blaze_rt_dict_set_numkey/, "the map update still runs for its effect:\n" + ir);
});

test("an empty list in an annotated record is built at the union's layout", () => {
  // The compiler writes the entry block as `const entry: SemanticBlock = {
  // id: "entry", statements: [], ... }`, and `SemanticStatement` is a union
  // alias imported from another module. The expected type of the record's
  // field used to be read through the shape alone, which erased the union to
  // the unshaped handle: the empty list was the dynamic array, and the block a
  // program built wrote a dynamic handle where a compiled block is read.
  const types = 'export type Tagged = { k: "one"; n: number } | { k: "two"; text: string };';
  const source = [
    'import type { Tagged } from "./types.ts";',
    "interface Block { statements: Tagged[] }",
    "export function demo(): number {",
    "  const block: Block = { statements: [] };",
    '  block.statements.push({ k: "one", n: 1 });',
    "  return block.statements.length;",
    "}",
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n`, "types.ts": types }, "1.ts");
  const semantics = semanticsOf(phase);
  const fn = semantics["demo"];
  const contract = phase.program.files[0].functions["demo"];
  assert.ok(fn !== undefined && contract !== undefined, "the function is resolved");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the list resolves as the block it is");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /element\[ref<Tagged__types>\]/, "the empty list is built at the union's layout");
  assert.doesNotMatch(ir, /element\[ref<any>\]/, "the element is not erased to an unshaped handle");
});

test("a later body's wide operand does not widen an earlier body's declaration", () => {
  // The declarations a body writes were a map of the whole file. A `left` in
  // a function folding a wide whole number found the `left` a function above
  // it declared, and declared that one wide: the first body then handed a
  // record back where its slot read four limbs.
  const source = [
    "interface Node { n: number }",
    "function first(value: Node): Node | null {",
    "  const left: Node | null = value;",
    "  return left;",
    "}",
    "function second(left: bigint): bigint {",
    "  return left << BigInt(2);",
    "}",
    "export function demo(value: Node): number {",
    "  const found = first(value);",
    "  return found === null ? 0 : found.n + Number(second(1n));",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "first");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the record stays the slot's type");
});

test("a function hands back the absent reference a void helper answers", () => {
  // A helper declared to answer nothing answers a void, and a body that
  // returns its call answers the absent value its own declaration names. The
  // call ran and the body handed back a void where the declaration read a
  // reference, which the validator refused.
  const source = [
    "function skip(): void { return; }",
    "export function demo(flag: boolean): { n: number } | null {",
    "  if (!flag) return skip();",
    "  return { n: 1 };",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the return is the absent reference");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /call skip/, "the helper runs for what it does");
  assert.match(ir, /nothing\[ref</, "the body hands back the absent reference");
});

test("an arrow in a class method captures the instance as the class", () => {
  // `this` inside a method is lowered to the method's instance parameter.
  // An arrow the method writes captures that name, so the lifted function
  // takes it at the class reference rather than as an unshaped dynamic word:
  // the dynamic carry turned every call of the arrow into a descriptor copy of
  // the parser object.
  const source = [
    "class Parser {",
    "  value = 7;",
    "  read(): number { return this.value; }",
    "  later(): () => number { return () => this.read(); }",
    "}",
    "export function demo(): number { return new Parser().later()(); }",
  ].join("\n");
  const read = readTypeScriptModule(`${source}\nmain();\n`, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const lifted = (read.analysis.functions as { name: string; handle?: { captures?: string[]; params?: { name: string; type: unknown }[] } }[])
    .find((entry) => entry.name.startsWith("__closure_module_") && entry.handle?.captures?.includes("self"));
  assert.ok(lifted !== undefined, "the arrow capturing the instance is lifted");
  const self = lifted.handle?.params?.find((param) => param.name === "self");
  assert.deepEqual(self?.type, { kind: "ref", of: null, name: "Parser" }, "the captured instance keeps its class reference");
});

test("a map entry's record keeps its declared layout through the loop", () => {
  // The map's value type is an inline record. The loop reads the entry out of
  // the dictionary by position; without the declared type on that read the
  // entry was an unshaped handle, and `entry.type` was matched to whichever
  // layout had a text field of that name instead of the record's reference.
  const source = [
    "interface Expr { kind: string; name?: string }",
    "class Table {",
    "  private readonly entries = new Map<string, { name: string; type: Expr }>();",
    "  fill(key: string): void {",
    '    this.entries.set(key, { name: key, type: { kind: "text" } });',
    "  }",
    "  count(): number {",
    "    let total = 0;",
    "    for (const [name, entry] of this.entries) {",
    '      if (entry.type.kind === "text") entry.type = { kind: "number" };',
    "      total += name.length;",
    "    }",
    "    return total;",
    "  }",
    "}",
    'export function demo(): number { const table = new Table(); table.fill("a"); return table.count(); }',
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const fn = semanticsOf(phase)["Table_count"];
  const contract = phase.program.files[0].functions["Table_count"];
  assert.ok(fn !== undefined && contract !== undefined, "the loop method is resolved");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the record field reads and writes at its layout");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /let object\[ref<Record_name_type__\d+>\] entry/, "the loop's value binding is the record type");
  assert.match(ir, /load_field\[text\][^\n]*entry Record_name_type__\d+ type/, "the field is read at the record's offset");
  assert.match(ir, /store_field local\[ref<Record_name_type__\d+>\] entry Record_name_type__\d+ type/, "the field is written at the record's offset");
  assert.doesNotMatch(ir, /blaze_rt_object_get_from_handle/, "no descriptor read guesses at the field");
});

test("a forward-declared list binding is captured at its annotated record type", () => {
  // The arrow is declared before the local it captures, so the declaration
  // scan types the caption before the body is read. The scan used the shape
  // alone and lost `Fn["params"]`'s record element, and the inline record in
  // the return interface could also lose the named type of its fields. The
  // arrow's parameter then became `[]ref<any>` and its result was laid out
  // apart from the interface the function answers.
  const source = [
    "interface TypeExpr { kind: string; name?: string }",
    "interface Param { name: string; type: TypeExpr }",
    "interface NumRange { element: number; fixed: number }",
    "interface Fn {",
    "  name: string;",
    "  params: { name: string; type: TypeExpr }[];",
    "  returns: TypeExpr;",
    "  body: string[];",
    "  line: number;",
    "  variadic?: { element: TypeExpr; fixed: number };",
    "}",
    "function make(name: string, returns: TypeExpr, rest: { element: TypeExpr; fixed: number } | null): Fn {",
    "  const declared = (range: NumRange): Fn => {",
    "    const fn: Fn = { name, params, returns, body: [], line: 1 };",
    "    if (range.fixed > 0 && rest !== null) fn.variadic = rest;",
    "    return fn;",
    "  };",
    '  const params: Fn["params"] = [];',
    "  return declared({ element: 0, fixed: 0 });",
    "}",
    'export function demo(): string { return make("x", { kind: "text" }, null).name; }',
  ].join("\n");
  const phase = phaseOf("typescript", { "1.ts": `${source}\nmain();\n` }, "1.ts");
  const semantics = semanticsOf(phase);
  const lifted = Object.entries(semantics).find(([name]) => name.startsWith("__closure_"));
  assert.ok(lifted !== undefined, "the arrow that captures the later binding is lifted");
  const [name, fn] = lifted as [string, ReturnType<typeof semanticsOf>[string]];
  const contract = phase.program.files[0].functions[name];
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the lifted body validates");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /params: \[\]ref<Param__1>/, "the capture keeps the list's declared element layout");
  assert.match(ir, /variadic: ref<Record_element_fixed__\d+>/, "the optional inline record keeps its declaration");
  const objects = phase.program.files[0].functions["make"]?.definition?.objects ?? {};
  const fixed = Object.values(objects).find((layout) => layout.name.startsWith("Record_element_fixed"));
  assert.ok(fixed !== undefined, "the inline record has a layout");
  assert.equal(fixed.fields.find((field) => field.name === "element")?.type, "ref<TypeExpr__1>", "the named field type is not erased to a number");
});

test("a promise continuation with a void arm keeps the dynamic result", () => {
  // `worker.done.catch(() => {})` has one arm carrying the promise's named
  // record and the other a callback that answers nothing. Holding the result at
  // the named layout made the void call an invalid store into it; the result
  // of a choice with a void arm is the dynamic reference.
  const source = [
    "interface Outcome { value: number }",
    "async function get(): Promise<Outcome> { return { value: 1 }; }",
    "export function demo(): void {",
    "  void get().catch(() => {});",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "demo");
  assert.deepEqual(semanticFunctionProblems(fn, contract), [], "the catch result validates");
  const ir = printSemanticFunction(fn);
  assert.match(ir, /blaze_rt_dict_set_ref|Promise\.failed/, "the continuation is lowered");
  assert.doesNotMatch(ir, /holds a ref<Outcome[^>]*>, not a void/);
});

test("a method in a module value answers the record its callee answers", () => {
  // The module value is read before the module loop reaches the declarations,
  // so a method whose body calls a function was typed from an empty table of
  // declared results and answered the dynamic reference. The closure then
  // returned a boxed handle where its caller expected the named record's
  // pointer. The signatures are read before the state getter's initializer.
  const source = [
    "interface Outcome { value: number }",
    "interface Tools { read(): Outcome }",
    "export const tools: Tools = { read() { return make(); } };",
    "function make(): Outcome { return { value: 1 }; }",
  ].join("\n");
  const read = readTypeScriptModule(source, "module.ts", false);
  assert.equal(read.count, 0, read.refused.map((one) => `${one.line}: ${one.message}`).join("; "));
  const closure = read.analysis.functions.find((fn) => fn.name.startsWith("__closure_module_") && !fn.name.startsWith("__closure_code_"));
  assert.ok(closure !== undefined, "the method lifted to a closure");
  assert.deepEqual(closure.returns, { kind: "ref", of: null, name: "Outcome__module" });
});

test("a map of truths reads an absent key as the false it holds", () => {
  // A boolean entry is read as the question of whether the stored one is not
  // zero, and the absent arm is the zero of that same truth. Writing the
  // absent arm as the number zero made the selection's two arms different
  // types, and the comparison beside it refused the function.
  const source = [
    "function probe(table: Map<string, boolean>, key: string): boolean {",
    "  return table.get(key) === true;",
    "}",
  ].join("\n");
  const { fn, contract } = resolved(source, "probe");
  assert.deepEqual(semanticFunctionProblems(fn, contract), []);
});
