/**
 * The language features a source may use without a source rewrite: a default
 * parameter, a result a function does not state, and a constant a function
 * reads from the file it was written in.
 *
 * Each is checked through the IR and then through a program the build delivers,
 * because the two halves are different claims: the IR says what the compiler
 * read, and the program says the value the language would have computed.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runBuild } from "../compiler.ts";
import { run } from "../core/process.ts";
import { irOf, phaseOf, programOf } from "./phase.ts";
import { scratch } from "./scratch.ts";
import { writeProject } from "./project.ts";

const REPLAY = new URL("./fixtures/dot-product-replay.json", import.meta.url).pathname;
const QUIET = () => {};

/** Builds a program and answers the binary and the directory it was built in. */
async function build(
  source: string,
  backend?: "c" | "machine",
  files: Record<string, string> = {},
  verifyProgram = true,
  reviewed = true,
  verifyCandidates = true,
): Promise<{ directory: string; binary: string; status: { backend: string; reason?: string } }> {
  const directory = await scratch("blaze-language-feature-");
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text, "utf8");
  await writeFile(join(directory, "main.ts"), source, "utf8");
  await writeProject(join(directory, "blaze.toml"), {
    language: "typescript",
    sourceFile: "main.ts",
    ...(reviewed ? { model: { provider: "replay", file: REPLAY } } : {}),
    output: "machine",
    ...(verifyProgram ? {} : { verifyProgram: false }),
    ...(verifyCandidates ? {} : { verifyCandidates: false }),
    ...(backend === undefined ? {} : { backend }),
  });
  const outcome = await runBuild(
    "blaze.toml",
    { cwd: directory, reuse: false, ...(reviewed ? { model: `replay:${REPLAY}` } : {}) },
    QUIET,
    "build",
  );
  assert.ok(outcome.outputPath !== null, "a program build delivers its binary");
  return {
    directory,
    binary: outcome.outputPath as string,
    status: { backend: outcome.build.backend, reason: outcome.build.backendFallback?.reason },
  };
}

/** Builds a program and checks it prints what the source prints under node. */
async function agreesWithNode(
  source: string,
  files: Record<string, string> = {},
  backend?: "c" | "machine",
  reviewed = true,
  verifyCandidates = true,
): Promise<string> {
  const { directory, binary } = await build(source, backend, files, true, reviewed, verifyCandidates);
  const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(original.code, 0, original.stderr);
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout, original.stdout);
  return delivered.stdout;
}

test("a cast call ignores arguments beyond an arrow's declared arity", async () => {
  // JavaScript ignores extra arguments. A cast can widen the call signature
  // without changing the arrow itself, so a lifted zero-parameter arrow must not
  // receive the extra value as an argument its body never declared.
  const source = [
    "function named(): number {",
    "  const run = (): number => 7;",
    "  return (run as unknown as (capture: undefined) => number)(undefined);",
    "}",
    "function direct(): number {",
    "  return (((): number => 7) as unknown as (capture: undefined) => number)(undefined);",
    "}",
    "console.log(named(), direct());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7 7", `the ${backend} backend ignores the extra arrow argument`);
  }
});

test("a dynamic handle returned at a record type crosses through its pointer", async () => {
  // `identity` answers the runtime's dynamic handle. Returning that call at a
  // named record type must read the pointer out of the handle, not relabel the
  // handle's double as the record pointer.
  const source = [
    "function identity(value: unknown): unknown { return value; }",
    "function shape(value: unknown): { n: number } {",
    "  return identity(value) as { n: number };",
    "}",
    "console.log(shape({ n: 7 }).n);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend returns the record behind the handle`);
  }
});

test("a dynamic undefined is tested as the handle the language answers", async () => {
  // `undefined` crossing a dynamic value is the runtime's boxed null handle,
  // not the number zero: its payload is a live registry slot, so comparing the
  // double with zero says the value is present. The test asks the handle what
  // it is.
  const source = [
    "function nothing(): unknown { return undefined; }",
    "function check(): number {",
    "  const value = nothing();",
    "  return value === undefined ? 1 : 0;",
    "}",
    "console.log(check());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend, false);
    assert.equal(output.trim(), "1", `the ${backend} backend reads a dynamic undefined as absent`);
  }
});

test("a type predicate is a truth", async () => {
  // `value is string` declares the function's answer as a truth, not an
  // unshaped reference, so a call of it can be tested as a condition.
  const source = [
    "function isText(value: unknown): value is string {",
    "  return typeof value === `string`;",
    "}",
    "console.log(isText(`a`), isText(1), isText(`a`) ? `yes` : `no`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true false yes", `the ${backend} backend reads a predicate as a truth`);
  }
});

test("a dynamic condition reads a boxed truth", async () => {
  // A field read through `any` carries a boxed truth: the condition asks the
  // truth the box holds, not whether its handle word is nonzero.
  const source = [
    "function fieldOf(value: any, key: string): any {",
    "  return value[key];",
    "}",
    "function truthOf(value: boolean): boolean {",
    "  return fieldOf({ flag: value }, `flag`) ? true : false;",
    "}",
    "console.log(truthOf(false), truthOf(true));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "false true", "the C backend reads a boxed truth as the truth it holds");
});

test("a dotted type assertion keeps its union", async () => {
  // The dot of a qualified type annotation is part of the type, not the start
  // of a member read on the asserted value; the union beside it is erased
  // with the assertion rather than read as a bitwise OR.
  const source = [
    "function check(value: unknown): boolean {",
    "  const error = value as Missing.Type | undefined;",
    "  return error === undefined;",
    "}",
    "console.log(check(undefined), check({} as unknown));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true false", `the ${backend} backend erases a dotted assertion`);
  }
});

test("an absent dynamic text reaches a text parameter as undefined", async () => {
  // A field read from a record the source cannot shape is a dynamic value. An
  // absent one handed to a text parameter is `undefined`, not the text "0":
  // the call keeps the absence as the null pointer the callee tests.
  const source = [
    "function label(value: string | undefined): string {",
    "  return value === undefined ? `none` : value;",
    "}",
    "function read(fields: Record<string, unknown>): string {",
    "  return label(fields[`label`] as string | undefined);",
    "}",
    "function pick(fields: Record<string, unknown>): string {",
    "  return (fields[`label`] as string | undefined) ?? `none`;",
    "}",
    "function choose(fields: Record<string, unknown>, override: string | undefined): string {",
    "  return label(override ?? (fields[`label`] as string | undefined));",
    "}",
    "console.log(read({}));",
    "console.log(read({ label: `x` }));",
    "console.log(pick({}));",
    "console.log(pick({ label: `y` }));",
    "console.log(choose({}, undefined));",
    "console.log(choose({}, `z`));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend, false);
    assert.equal(output.trim().split("\n").join("|"), "none|x|none|y|none|z", `the ${backend} backend keeps an absent dynamic text absent`);
  }
});

test("an awaited record keeps its pointer representation", async () => {
  // The promise service answers a dynamic handle even when the awaited payload
  // names a record. Returning or reading that record must cross through the
  // pointer the handle holds instead of casting the handle's double.
  const source = [
    "async function make(): Promise<{ n: number }> { return { n: 7 }; }",
    "async function pass(): Promise<{ n: number }> { return await make(); }",
    "async function read(): Promise<number> { const record = await pass(); return record.n; }",
    "console.log(await read());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend returns the awaited record`);
  }
});

test("a promise executor receives a captured array and its length", async () => {
  // A lifted executor takes each capture as a leading parameter. Arrays carry a
  // hidden length beside their pointer, including when new Promise invokes the
  // executor directly.
  const source = [
    "const values = [1, 2];",
    "const answer: Promise<number> = new Promise((resolve) => { resolve(values[0] + values[1]); });",
    "console.log(await answer);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3", `the ${backend} backend passes the captured array length`);
  }
});

test("an executor's settle call stays a builtin when a module shadows its name", async () => {
  // The executor parameter shadows the module function while its body is read.
  // After the parameter is dropped, resolve must still settle the current
  // promise rather than call the module's same-named function.
  const source = [
    "function resolve(value: string): string { return value; }",
    "async function demo(): Promise<number> {",
    "  const answer: Promise<{ n: number }> = new Promise((resolve) => { resolve({ n: 7 }); });",
    "  const record = await answer;",
    "  return record.n;",
    "}",
    "console.log(await demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend settles the executor's promise`);
  }
});

test("a function named after a C library symbol keeps its own link name", async () => {
  const source = [
    "function rename(value: string): string { return `${value}!`; }",
    "console.log(rename(`ok`));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend, false);
    assert.equal(output.trim(), "ok!", `the ${backend} backend escapes the libc name`);
  }
});

test("fs.existsSync answers whether a path names anything", async () => {
  // The probe is the runtime's: a file the test made is found, and the name
  // beside it is not. Both lowerings answer the same.
  for (const backend of ["machine", "c"] as const) {
    const directory = await scratch(`blaze-file-exists-${backend}-`);
    const present = join(directory, "present.txt");
    await writeFile(present, "x", "utf8");
    const absent = join(directory, "absent.txt");
    const { binary } = await build(
      [
        'const fs = require("fs");',
        `console.log(fs.existsSync(${JSON.stringify(present)}) ? "yes" : "no");`,
        `console.log(fs.existsSync(${JSON.stringify(absent)}) ? "yes" : "no");`,
        "",
      ].join("\n"),
      backend,
    );
    const ran = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(ran.stdout, "yes\nno\n");
  }
});


test("an imported module value is read through its getter", async () => {
  // The value is held by the module that wrote it; a file that imports the
  // name reads it through the getter, and the getter's call is the link edge.
  const output = await agreesWithNode(
    ['import { read } from "./use.ts";', "console.log(read());", ""].join("\n"),
    {
      "lib.ts": [
        "function make(): number {",
        "  return 7;",
        "}",
        "export const value = make();",
        "",
      ].join("\n"),
      "use.ts": [
        'import { value } from "./lib.ts";',
        "export function read(): number {",
        "  return value;",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "7");
});

test("a module table read twice is the rows it holds", async () => {
  // The first read of a module value computes it; every read after answers
  // the cell. A table of rows was boxed into a dynamic array and read back
  // through the dictionary reader, which answered the handles the box held
  // rather than the row pointers: the second row indexed a box and faulted.
  const output = await agreesWithNode(
    ['import { name } from "./use.ts";', "console.log(name());", ""].join("\n"),
    {
      "lib.ts": 'export const levels: string[][] = [["a"], ["b"]];\n',
      "use.ts": 'import { levels } from "./lib.ts";\nexport function name(): string { return levels[0][0] + levels[1][0]; }\n',
    },
    "c",
  );
  assert.equal(output.trim(), "ab");
});

test("a template interpolation reads an imported value through its getter", async () => {
  // A template string is read by a nested parser, and that parser has to know
  // the module values the file imports. Without them it read the getter as the
  // function it is and interpolated the closure's address: `${suffix}` became
  // the pointer's digits rather than the value.
  const output = await agreesWithNode(
    ['import { name } from "./use.ts";', "console.log(name());", ""].join("\n"),
    {
      "lib.ts": "export const suffix = String(1);\n",
      "use.ts": 'import { suffix } from "./lib.ts";\nexport function name(): string { return `x${suffix}`; }\n',
    },
  );
  assert.equal(output.trim(), "x1");
});

test("a module value another file initializes is read by its getter", async () => {
  // A compiled function has no environment: a top-level value the module holds
  // is computed where the module wrote it, and a function that reads it calls
  // the getter the module offers.
  const output = await agreesWithNode(
    ['import { read } from "./lib.ts";', "console.log(read());", ""].join("\n"),
    {
      "lib.ts": [
        "function make(): number {",
        "  return 7;",
        "}",
        "const value = make();",
        "export function read(): number {",
        "  return value;",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "7");
});

test("two files' module-level counters are two cells", async () => {
  // A compiled function has no environment, so a top-level number is a cell
  // the runtime holds. The cells are the program's, not a file's: two files
  // that each count start from their own zero.
  const output = await agreesWithNode(
    [
      'import { nextA } from "./a.ts";',
      'import { nextB } from "./b.ts";',
      "console.log(nextA());",
      "console.log(nextA());",
      "console.log(nextB());",
      "",
    ].join("\n"),
    {
      "a.ts": ["let count = 0;", "export function nextA(): number {", "  count += 1;", "  return count;", "}", ""].join("\n"),
      "b.ts": ["let count = 0;", "export function nextB(): number {", "  count += 1;", "  return count;", "}", ""].join("\n"),
    },
  );
  assert.equal(output.trim(), "1\n2\n1");
});

test("fs.writeFileSync writes the text a program names", async () => {
  // The write is a host service: the path and the text are the texts they are,
  // and the file the program names holds what it wrote when it ends. Both a
  // machine object and a C object write it.
  for (const backend of ["machine", "c"] as const) {
    const directory = await scratch(`blaze-file-write-${backend}-`);
    const path = join(directory, "written.txt");
    const { binary } = await build(
      [
        'const fs = require("fs");',
        "function save(target: string): void {",
        '  fs.writeFileSync(target, "hello");',
        "}",
        `save(${JSON.stringify(path)});`,
        'console.log("written");',
        "",
      ].join("\n"),
      backend,
    );
    const ran = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(ran.stdout, "written\n");
    assert.equal(await readFile(path, "utf8"), "hello");
  }
});

test("a default parameter makes a function callable at the shorter arity", () => {
  // The full function takes every parameter, and each shorter arity is a
  // function of the module whose body fills the defaults the source wrote. A
  // parameter with a default and no type is held at the type the default is.
  const source = [
    "export function add(a: number, b: number = 10): number { return a + b; }",
    "export function scale(a: number, by = 2): number { return a * by; }",
    "",
  ].join("\n");
  const functions = programOf("typescript", { "module.ts": source }, "module.ts").files[0]?.functions ?? {};
  assert.ok(functions["add__1"], "the shorter arity is a function of the module");
  assert.ok(functions["scale__1"], "an untyped default still makes the shorter arity");
  assert.equal(functions["add"]?.function.params.length, 2);
  assert.equal(functions["add__1"]?.function.params.length, 1);
  assert.equal(functions["scale"]?.function.params[1]?.type, "f64");
});

test("an optional parameter makes a function callable at the shorter arity", async () => {
  // `detail?: string` states the call may leave the parameter out, and the
  // shorter arity hands the absence the body reads. Erasing the `?` made the
  // call look like a call of the full function with one argument.
  const output = await agreesWithNode([
    "function label(message: string, detail?: string): string {",
    "  return detail === undefined ? message : `${message}: ${detail}`;",
    "}",
    "console.log(label(\"one\"));",
    "console.log(label(\"two\", \"more\"));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "one\ntwo: more");
});

test("an explicit undefined argument takes the parameter default", async () => {
  // JavaScript treats a written undefined like an omitted argument for a
  // default parameter. The call selects the shorter wrapper, whose default
  // expression reads the earlier parameter.
  const output = await agreesWithNode([
    "function label(a: string, extra: string = `${a}!`): string {",
    "  return `${a}:${extra}`;",
    "}",
    'function second(): string { return label("y", undefined); }',
    'console.log(label("x"), second(), label("z", "z"));',
    "",
  ].join("\n"));
  assert.equal(output.trim(), "x:x! y:y! z:z");
});

test("a function that states no result is typed by the returns it has", () => {
  // A return over two `u256` names is a `u256`, which is what lets `invert`
  // answer a wide number without the source writing the annotation.
  const source = [
    "function half(n: u256, d: u256) { return n % d; }",
    "console.log(half(7n, 2n).toString(16));",
    "",
  ].join("\n");
  assert.match(irOf("typescript", { "main.ts": source }, "main.ts", "half"), /^function half\(n: u256, d: u256\) -> u256$/m);
});

test("a function reads a constant the file declares, in the source's order", async () => {
  // The constant is written after the function that reads it, which is the
  // order the benchmark writes its curve. A compiled function has no scope to
  // read the file from, so the value the constant is written as is read where
  // the source reads the name.
  const output = await agreesWithNode([
    "function floorValue(a: u256): u256 { return a % CURVE.P; }",
    "const CURVE = { P: 2n ** 32n + 1n };",
    "console.log(floorValue(0x1234567890abcdefn).toString(16));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), ((0x1234567890abcdefn % (2n ** 32n + 1n)).toString(16)));
});

test("a function that reads a value the program holds stays a function of the program", async () => {
  // A constant written as a constant expression is the module's, and a function
  // that reads one is compiled with the module. A value the program computes
  // while it runs is not: the function that reads it is compiled where the
  // value is, so the name it reads is the one the program holds, not a name the
  // module has no scope for.
  const output = await agreesWithNode([
    "const base = Math.floor(2.5) + 10;",
    "function bump(x: number): number { return x + base; }",
    "console.log(bump(1));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "13");
});

test("a function declared after a statement is compiled with the module", async () => {
  // A function declaration is hoisted: the file's functions are the module's
  // wherever they are written, so the statements that run before one do not
  // decide whether it is compiled, and a program and the functions it calls are
  // one source rather than one source reordered.
  const source = [
    "console.log(later() + 1);",
    "function later(): number { return 2; }",
    "",
  ].join("\n");
  const functions = phaseOf("typescript", { "main.ts": source }, "main.ts").program.files[0]?.functions ?? {};
  assert.ok(functions["later"], "the function written after the statement is the module's");
  const output = await agreesWithNode(source);
  assert.equal(output.trim(), "3");
});

test("a module function that calls a text method is a function of the module", async () => {
  // A text method is carried by the frontend now, so a function that reads one
  // is a function of the module and is contracted, compiled and linked like any
  // other. The file is one source: a function of it is a function of the module
  // whatever it calls.
  const source = [
    "function nameOf(header: string): string {",
    '  const at = header.indexOf("=");',
    '  return at < 0 ? "" : header.slice(at + 1, header.length);',
    "}",
    "function greeting(header: string): string {",
    "  const name = nameOf(header);",
    '  return name === "" ? "hello" : `hello ${name}`;',
    "}",
    'console.log(greeting("who=blaze"));',
    'console.log(greeting("none"));',
    "",
  ].join("\n");
  const phase = phaseOf("typescript", { "main.ts": source }, "main.ts");
  assert.deepEqual(
    Object.keys(phase.program.files[0]?.functions ?? {}).sort(),
    ["greeting", "nameOf"],
    "a body of text methods is a function of the module",
  );
  assert.equal(await agreesWithNode(source), "hello blaze\nhello\n");
});

test("a function declared before the program that calls a text method is a function of the module", async () => {
  // A declaration is hoisted from wherever it is written, so a function at the
  // top of a program is read by the module when it can be. A text method is a
  // construct the module carries, so both the caller and the callee are.
  const source = [
    "function fromText(text: string): number {",
    '  const at = text.indexOf("3");',
    "  return at < 0 ? 0 : 3;",
    "}",
    "function twice(raw: number): number {",
    "  return fromText(`${raw}`) * 2;",
    "}",
    "console.log(twice(3));",
    "",
  ].join("\n");
  const phase = phaseOf("typescript", { "main.ts": source }, "main.ts");
  assert.deepEqual(
    Object.keys(phase.program.files[0]?.functions ?? {}).sort(),
    ["fromText", "twice"],
    "the caller and its callee are functions of the module",
  );
  assert.equal(await agreesWithNode(source), "6\n");
});

test("a parameter named like a value the program holds is the parameter", () => {
  // A name a function declares is its own, whatever the file calls it. A
  // parameter spelled like a value the program computes while it runs is the
  // parameter, so the function that reads it needs no scope to read it from
  // and the module can hold it.
  const source = [
    "const total = Math.floor(2.5);",
    "function bump(total: number): number { return total + 1; }",
    "console.log(bump(total));",
    "",
  ].join("\n");
  const functions = phaseOf("typescript", { "main.ts": source }, "main.ts").program.files[0]?.functions ?? {};
  assert.ok(functions["bump"], "the parameter is the function's own name, not the file's value");
});

test("a name a block declares is that block's, not the whole function's", async () => {
  // A function that declares `total` in one arm still reads the file's
  // `total` outside it. Counting every declaration a function writes as its
  // own classified the function as a module function, which then had no scope
  // for the value it read: the build refused a program the source wrote.
  const source = [
    "const total = Math.floor(2.5);",
    "function read(x: number): number {",
    "  if (x > 0) { const total = 100; }",
    "  return total;",
    "}",
    "console.log(read(1));",
    "console.log(read(0));",
    "",
  ].join("\n");
  const functions = phaseOf("typescript", { "main.ts": source }, "main.ts").program.files[0]?.functions ?? {};
  // The block's own `total` is that block's, so the file's `total` is still the
  // value the reader reaches: through the getter the module offers for it.
  assert.ok(functions["read"], "the reader is a function of the module");
  assert.match(irOf("typescript", { "main.ts": source }, "main.ts", "read"), /call\[f64\] __value_total/, "the reader reads the value the file holds");
  assert.equal(await agreesWithNode(source), "2\n2\n");
});

test("a name a function declares is not the file's constant", async () => {
  // A parameter spelled like a constant of the file is the parameter: the
  // constant is not read where the body declared its own name.
  const output = await agreesWithNode([
    "const P = 100n;",
    "console.log(kept(3n));",
    "function kept(P: u256): u256 { return P; }",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3n");
});

test("a default that calls is evaluated once, with the receiver still intact", async () => {
  // A wide default is a call of its own. A call written among the arguments
  // runs while the receiver is pinned in a register the callee writes over, so
  // the default is read under a name before the call: the value the callee is
  // handed outlives every call between the two.
  const output = await agreesWithNode([
    "function twice(a: u256): u256 { return a + a; }",
    "function times(x: u256, factor: u256 = twice(x)): u256 { return x * factor; }",
    "console.log(times(3n).toString(16));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12");
});

test("an object and an array pattern are the declarations they bind", async () => {
  // A pattern reads its value once where the value is a call, and each name is
  // the field or the element the source asked for.
  const output = await agreesWithNode([
    "class P { x: number; y: number; constructor(x: number, y: number) { this.x = x; this.y = y; } }",
    "function sum(p: P): number { const { x, y } = p; return x + y; }",
    "function swapped(): number { let a = 1; let b = 2; [a, b] = [b, a]; return a * 10 + b; }",
    "console.log(sum(new P(3, 4)));",
    "console.log(swapped());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7\n21");
});

test("a bracketed field name reads the class field the name declares", async () => {
  // `value["field"]` names the same field as `value.field`. A field a class
  // keeps private is read from outside it through a key, which is the form the
  // compiler reads its own parser's token list with.
  const source = [
    "class Box {",
    "  private value: number;",
    "  private items: number[];",
    "  private counts: Map<string, number>;",
    "  constructor(value: number) {",
    "    this.value = value;",
    "    this.items = [value];",
    "    this.counts = new Map();",
    "    this.counts.set(\"value\", value);",
    "  }",
    "}",
    "function read(box: Box): number {",
    "  return box[\"value\"] + box[\"items\"][0] + (box[\"counts\"].get(\"value\") ?? 0);",
    "}",
    "function make(): number {",
    "  const local = new Box(7);",
    "  return local[\"value\"] + local[\"items\"][0];",
    "}",
    "console.log(read(new Box(4)), make());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "12 14", `the ${backend} backend reads a bracketed class field`);
  }
});

test("a list field read through a dynamic bridge is the block it holds", async () => {
  // `fieldOf` reads a field through a Record view, so the value crosses as a
  // dynamic word. A compiled list field is the address of its block, and the
  // block's header says how many elements it holds.
  const source = [
    "function fieldOf(value: unknown, key: string): unknown {",
    "  return (value as Record<string, unknown>)[key];",
    "}",
    "class Bag { items: number[] = [3, 4]; }",
    "function count(bag: Bag): number {",
    "  return (fieldOf(bag, `items`) as number[]).length;",
    "}",
    "console.log(count(new Bag()));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2", `the ${backend} backend reads the list block`);
  }
});

test("a record field read through the dynamic bridge is the record", async () => {
  // The field is written through a dynamic layout and read at the record the
  // cast names: the handle the field carries is the pointer the reader loads.
  const source = [
    "function fieldOf(value: unknown, key: string): unknown {",
    "  return (value as Record<string, unknown>)[key];",
    "}",
    "class Box { value: number = 7; }",
    "class Holder { box: Box = new Box(); }",
    "function read(): number {",
    "  const holder = new Holder();",
    "  const box = fieldOf(holder, `box`) as Box;",
    "  return box.value;",
    "}",
    "console.log(read());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend reads the record field`);
  }
});

test("a dynamic array of records is read as the records it holds", async () => {
  // An untyped list field grows through the runtime's dynamic array, which
  // boxes each record as a handle. A cast to a record list reads the block of
  // the records themselves, not the handles.
  const source = [
    "function fieldOf(value: unknown, key: string): unknown {",
    "  return (value as Record<string, unknown>)[key];",
    "}",
    "class Bag {",
    "  items: any[] = [];",
    "  add(n: number): void { this.items.push({ n }); }",
    "}",
    "function first(bag: Bag): number {",
    "  const items = fieldOf(bag, `items`) as { n: number }[];",
    "  return items.length;",
    "}",
    "const bag = new Bag();",
    "bag.add(7);",
    "console.log(first(bag));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1", `the ${backend} backend reads the record list`);
  }
});

test("a list cast to a structural record shape reads the fields the elements were written with", async () => {
  // The params list holds records whose `type` is the dynamic text-or-null
  // value. A cast of the list to `{ name: string; type: string }[]` describes
  // the elements structurally; it does not move the dynamic field to the text
  // offset of the cast layout. Reading the elements through the layout that
  // wrote them converts the dynamic field to text.
  const source = [
    "interface Param { name: string; type: string | null; default?: any }",
    "interface Statement { kind: string; params: Param[] }",
    "function fieldOf(value: unknown, key: string): any { return (value as Record<string, unknown>)[key]; }",
    "function make(name: string, type: string | null): Param { return { name, type }; }",
    'function makeStatement(): Statement { return { kind: "function", params: [make("x", "number"), make("y", null)] }; }',
    "function scan(statement: Statement): number {",
    "  let count = 0;",
    '  for (const param of fieldOf(statement, "params") as readonly { readonly name: string; readonly type: string }[]) {',
    '    const paramName = String(fieldOf(param, "name"));',
    '    if (String(fieldOf(param, "type")) === "number") count += 1;',
    '    if (paramName === "x") count += 10;',
    "  }",
    "  return count;",
    "}",
    "console.log(scan(makeStatement()));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend, false);
    assert.equal(output.trim(), "11", `the ${backend} backend reads the element layout it was written with`);
  }
});

test("a walk visits an element its body appends", async () => {
  // A for-of reads the list's length on every turn, so the element a body
  // appends is visited. The length held above the loop walked three elements
  // of the four the source visits.
  const source = [
    "function grow(): number {",
    "  const values: number[] = [1, 2, 3];",
    "  let seen = 0;",
    "  for (const value of values) {",
    "    seen += 1;",
    "    if (seen === 3) values.push(4);",
    "  }",
    "  return seen;",
    "}",
    "console.log(grow());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "4", "the C backend re-reads the length of the walk");
});

test("a class field declared as a list grows the block it declares", async () => {
  // `this.items.push(x)` grows the field's block of the element the field
  // declares, not a dynamic array of handles the reader would cast back.
  const source = [
    "class Bag {",
    "  items: number[] = [];",
    "  add(value: number): void { this.items.push(value); }",
    "  size(): number { return this.items.length; }",
    "}",
    "const bag = new Bag();",
    "bag.add(3);",
    "bag.add(4);",
    "console.log(bag.size());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2", `the ${backend} backend grows the field's block`);
  }
});

test("a list read through a name still grows the field it came from", async () => {
  // `const items = bag.items; items.push(v)` grows the field's list, as the
  // source's shared array does. The grown block is written back to the field,
  // not only to the name that aliases it.
  const source = [
    "class Bag {",
    "  items: number[] = [];",
    "}",
    "function grow(bag: Bag): number {",
    "  const items = bag.items;",
    "  items.push(4);",
    "  items.push(5);",
    "  return bag.items.length;",
    "}",
    "console.log(grow(new Bag()));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2", `the ${backend} backend grows the field through its name`);
  }
});

test("a callback parameter over an interface is the record pointer the caller passes", async () => {
  // A callback parameter written as an interface is the layout's pointer, not
  // the opaque reference a record without a name becomes: the caller hands it
  // the pointer and the arrow reads the fields through it.
  const source = [
    "interface Item {",
    "  n: number;",
    "}",
    "function walk(items: Item[], fn: (item: Item) => void): void {",
    "  for (const item of items) fn(item);",
    "}",
    "function use(): number {",
    "  let total = 0;",
    "  walk([{ n: 3 }, { n: 4 }], (item) => {",
    "    total += item.n;",
    "  });",
    "  return total;",
    "}",
    "console.log(use());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend passes the interface pointer`);
  }
});

test("a callback parameter over a union alias is the record pointer the caller passes", async () => {
  // A union of records is one layout at a callback boundary; the alias name is
  // what makes the arrow's parameter the pointer the caller passes.
  const source = [
    "type Item = { k: `a`; n: number } | { k: `b`; s: string };",
    "function walk(items: Item[], fn: (item: Item) => void): void {",
    "  for (const item of items) fn(item);",
    "}",
    "function use(): number {",
    "  let total = 0;",
    "  walk([{ k: `a`, n: 3 }, { k: `b`, s: `x` }], (item) => {",
    "    if (item.k === `a`) total += item.n;",
    "  });",
    "  return total;",
    "}",
    "console.log(use());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3", `the ${backend} backend passes the union pointer`);
  }
});

test("a callback inside a callback keeps the enclosing parameter and its answer", async () => {
  // The inner callback reads `held`, a parameter of `check`, while a module
  // value of the same spelling exists. It also answers a boolean from a call:
  // the callback is not the void walker around it, and its name is the
  // parameter rather than the module getter.
  const source = [
    "function owns(value: number, held: Set<string>): boolean {",
    "  return held.has(String(value));",
    "}",
    "function walk(values: number[], fn: (value: number) => void): void {",
    "  for (const value of values) fn(value);",
    "}",
    "function check(values: number[], held: Set<string>): boolean {",
    "  let keeps = false;",
    "  walk(values, (inner) => {",
    "    if (keeps) return;",
    "    if (values.some((argument) => owns(argument, held))) keeps = true;",
    "  });",
    "  return keeps;",
    "}",
    "const held = new Set<string>();",
    "held.add(`1`);",
    "console.log(check([1, 2], held), check([2, 3], held));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true false", `the ${backend} backend keeps the enclosing parameter and the callback's answer`);
  }
});

test("a closure keeps a captured dynamic handle", async () => {
  // A map is a dynamic handle. The closure carries the handle's word; boxing
  // that word again as a buffer gave the closure a value the map was not.
  const source = [
    "function make(): number {",
    "  const values = new Map<string, number>();",
    "  values.set(`a`, 7);",
    "  const read = (): number => values.get(`a`) ?? 0;",
    "  return read();",
    "}",
    "function makeAny(): number {",
    "  const value: any = { n: 5 };",
    "  const read = (): number => value.n;",
    "  return read();",
    "}",
    "console.log(make(), makeAny());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7 5", `the ${backend} backend keeps the captured handle`);
  }
});

test("a closure that appends to a captured list grows it for the reader", async () => {
  // The list is captured by the arrow, so the append writes through the box.
  // A for-of over the captured list reads the box's list, not the box itself.
  const source = [
    "function collect(): number {",
    "  const values: number[] = [];",
    "  const add = (n: number): void => { values[values.length] = n; };",
    "  add(1);",
    "  add(2);",
    "  let total = 0;",
    "  for (const value of values) total += value;",
    "  return total;",
    "}",
    "console.log(collect());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3", `the ${backend} backend iterates the grown captured list`);
  }
});

test("a write at a list's length appends the value", async () => {
  // `values[values.length] = x` is the append `values.push(x)` is: the list
  // grows by one and the write keeps the grown list. A slice's length is the
  // block it names, so a write that did not grow would write the first element
  // and leave the length where it was.
  const source = [
    "function build(n: number): number[] {",
    "  const values: number[] = [];",
    "  for (let i = 0; i < n; i += 1) values[values.length] = i * 2;",
    "  return values;",
    "}",
    "function show(): string { return build(3).join(`,`); }",
    "console.log(show());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "0,2,4", `the ${backend} backend appends at the list's length`);
  }
});

test("a throw is the program ending where the source raises it", async () => {
  // The raised value is text nothing observes, and the block after it is not
  // code anything reaches: a function declared to return a number still
  // returns on the path that does not raise.
  const output = await agreesWithNode([
    "function guarded(n: number): number {",
    "  if (n < 0) throw new Error(`negative ${n}`);",
    "  return n;",
    "}",
    "console.log(guarded(5));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "5");
});

test("a raised error reports the message it was constructed with", async () => {
  // The message is the text the runtime reports, not the source text of the
  // constructor call. Every built-in error names it as its first argument; a
  // class of one names it as the constructor parameter called `message`,
  // wherever that is.
  const base = await build([
    "function fail(): number {",
    "  throw new Error(`plain ${2}`);",
    "}",
    "fail();",
    "",
  ].join("\n"), "c", {}, false);
  const raised = run(base.binary, [], { timeoutMs: 60_000 });
  assert.equal(raised.code, 2);
  assert.match(raised.stderr, /plain 2/);
  assert.doesNotMatch(raised.stderr, /new Error/);

  const builtin = await build([
    "function fail(): number {",
    "  throw new TypeError(`bad ${3}`);",
    "}",
    "fail();",
    "",
  ].join("\n"), "c", {}, false);
  const typed = run(builtin.binary, [], { timeoutMs: 60_000 });
  assert.equal(typed.code, 2);
  assert.match(typed.stderr, /bad 3/);
  assert.doesNotMatch(typed.stderr, /new TypeError/);

  const shaped = await build([
    "class CompilerError extends Error {",
    "  constructor(public readonly category: string, public readonly stage: string, public readonly message: string) {",
    "    super(message);",
    "  }",
    "}",
    "function fail(): number {",
    "  throw new CompilerError(`InputError`, `ir`, `has no function called ${7}`);",
    "}",
    "fail();",
    "",
  ].join("\n"), "c", {}, false);
  const named = run(shaped.binary, [], { timeoutMs: 60_000 });
  assert.equal(named.code, 2);
  assert.match(named.stderr, /has no function called 7/);
  assert.doesNotMatch(named.stderr, /new CompilerError|InputError/);
});

test("a quoted string is the text it holds, and BigInt reads the digits", async () => {
  // `BigInt('0x...')` is the value the digits name, and a quote is the text
  // it was written with whichever quote the source used.
  const digits = "123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const output = await agreesWithNode([
    `function wide(): bigint { return BigInt('0x${digits}'); }`,
    "console.log(wide().toString(16));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), digits);
});

test("typeof reads the type a name is declared at, and the dead arm is not compiled", async () => {
  // `typeof` is answered from the declared type, so a branch that says the
  // other type cannot be reached is not a construct the build refuses. The
  // `Number.isSafeInteger` call in it is text the dead arm holds.
  const output = await agreesWithNode([
    "function whose(num: number | bigint): number {",
    "  if (typeof num === 'number' && num > 0 && Number.isSafeInteger(num)) return 1;",
    "  if (typeof num === 'bigint') return 2;",
    "  return 3;",
    "}",
    "console.log(whose(3n));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2");
});

test("a bigint annotation is the width the file's own values reach", async () => {
  // The language's bigint is arbitrary precision. A file whose values reach
  // past the machine word holds its bigints at the wide whole number, so the
  // annotation is the width its values are.
  const wide = "0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const output = await agreesWithNode([
    `function addWide(a: bigint, b: bigint): bigint { return a + b; }`,
    `console.log(addWide(${wide}n, 1n).toString(16));`,
    "",
  ].join("\n"));
  assert.equal(output.trim(), (BigInt(wide) + 1n).toString(16));
});

test("a constant instance read once is the constructor where it is read", async () => {
  // An object has an identity, so a constructor is inline-able only where the
  // file reads the name once. It is then the same object the source made, and
  // a function that reads it needs no scope to read it from.
  const output = await agreesWithNode([
    "class Point { x: number; y: number; constructor(x: number, y: number) { this.x = x; this.y = y; } }",
    "const G = new Point(3, 4);",
    "function sum(): number { return G.x + G.y; }",
    "console.log(sum());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7");
});

test("a switch runs the case its value matches, and falls through the cases that do not break", async () => {
  // The lowering is the comparisons the source wrote: a case with no break runs
  // the case after it, and the default runs when none matches.
  const output = await agreesWithNode([
    "function label(x: number): number {",
    "  switch (x) {",
    "    case 0: return 10;",
    "    case 1:",
    "    case 2: return 20;",
    "    default: return 30;",
    "  }",
    "}",
    "console.log(label(0), label(1), label(2), label(9));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10 20 20 30");
});

test("a nullish write keeps a value the target already holds", async () => {
  // `value ??= x` is `value = value ?? x`, and zero is a value the target
  // holds rather than the absence of one. A name that is absent takes the
  // write, and one that is there keeps what it held.
  const output = await agreesWithNode([
    "function fill(value: number, x: number): number { value ??= x; return value; }",
    "function choose(name: string | undefined, x: string): string {",
    "  let current: string | undefined = name;",
    "  current ??= x;",
    '  return `${current} ${current === undefined ? `none` : `has`}`;',
    "}",
    'console.log(fill(0, 4), fill(9, 4), choose(undefined, `x`), choose(`a`, `x`));',
    "",
  ].join("\n"));
  assert.equal(output.trim(), "0 9 x has a has");
});

test("an object literal names a field by the name it holds", async () => {
  // `{ line }` is `{ line: line }`, and the value is the name the source wrote.
  const output = await agreesWithNode([
    "function make(line: number, message: string): string {",
    "  const entry = { line, message };",
    "  return `${entry.line}:${entry.message}`;",
    "}",
    "console.log(make(3, `ok`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3:ok");
});

test("a text method is the runtime call that answers it", async () => {
  // `trim`, `indexOf` and `slice` are the runtime's text helpers; `includes`,
  // `startsWith` and `endsWith` are written over `indexOf` and `slice`.
  const output = await agreesWithNode([
    "const s = ` ab `;",
    "const n = `ab`;",
    "const head = s.slice(0, 1);",
    "console.log(s.includes(n), s.startsWith(n), s.endsWith(n), s.trim(), s.indexOf(n), head.length);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "true false false ab 1 1");
});

test("a top-level constant a function reads is the value it was written with", async () => {
  // A function is compiled on its own, so a top-level constant it reads is
  // written into the body where the source read the name. The `export` says
  // another module may read it, which is a question for the import phase; for
  // the function in this file, the value is the one written here.
  const output = await agreesWithNode([
    "export const BASE = 10;",
    "export const TABLE = { a: 1, b: 2 };",
    "export function add(x: number): number { return x + BASE + TABLE.b; }",
    "console.log(add(1));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "13");
});

test("a text is trimmed at one end and keeps the other", async () => {
  // A line read out of a file carries its newline at the back, and a field cut
  // out of a line carries the space that was written in front of it: one end
  // at a time is what the source asks for.
  const output = await agreesWithNode([
    "export function cut(line: string): string {",
    "  return line.trimStart() + `|` + line.trimEnd();",
    "}",
    "console.log(cut(`  hi  `));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "hi  |  hi");
});

test("a number is read out of a text in base ten", async () => {
  // `Number.parseInt(text, 10)` is the number the text states, which is the
  // reading `parseInt` already does. The radix is the one the language writes.
  const output = await agreesWithNode(
    ['import { read } from "./lib.ts";', "console.log(read(`42`));", ""].join("\n"),
    {
      "lib.ts": [
        "export function read(text: string): number {",
        "  return Number.parseInt(text, 10);",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "42");
});

test("a push with a spread joins the list it names", async () => {
  // The elements a spread stands for are the ones the list holds, so the push
  // is the list it appends to joined with the one it was handed: the
  // concatenation two lists added are. Values written beside a spread join as
  // one-element lists, in the order the source wrote them.
  const output = await agreesWithNode([
    "function total(): number {",
    "  const all: number[] = [1];",
    "  const more: number[] = [2, 3];",
    "  all.push(...more);",
    "  all.push(4, ...more);",
    "  let sum = 0;",
    "  for (const x of all) sum += x;",
    "  return sum;",
    "}",
    "console.log(total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "15");
});

test("a place that is not a name is stepped by one", async () => {
  // `this.tokens[i++]` is the element at the old `i`, and `i` is one more
  // afterwards. The place is read into a name of the statement's own and the
  // step happens beside the statement, so the value is the one the source read
  // even where the statement returns.
  const output = await agreesWithNode([
    "interface Cursor { position: number; tokens: string[] }",
    "export function demo(): string {",
    "  const cursor: Cursor = { position: 1, tokens: [`a`, `b`, `c`] };",
    "  const first = cursor.tokens[cursor.position++];",
    "  const second = cursor.tokens[cursor.position++];",
    "  return `${first}${second}${cursor.position}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "bc3");
});

test("a write goes through the place the source named in full", async () => {
  // A write is written to a place, and the place may be named by anything the
  // language names a value with: a cast, a field of a field, an element of a
  // field. The place is read into a name of the statement's own, so the value
  // before the last field is read once, and the write goes through that name —
  // which is the value the source named, because an object is a reference.
  const output = await agreesWithNode([
    "interface Nested { at: number }",
    "interface Box { value: number; nested: Nested }",
    "interface Holder { items: number[] }",
    "export function demo(): string {",
    "  const box: Box = { value: 0, nested: { at: 0 } };",
    "  const holder: Holder = { items: [1, 2, 3] };",
    "  (box as Box).nested.at = 7;",
    "  holder.items[1] = 9;",
    "  holder.items[2] += 4;",
    "  return `${box.nested.at + holder.items[1] + holder.items[2]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "23");
});

test("a constructor with more than one default parameter is read", async () => {
  // A parameter default ends at the comma of its own parameter list, and a
  // field initialised with a generic call keeps the comma inside its type
  // arguments: the one ends the parameter and the other is part of the value.
  const output = await agreesWithNode([
    "class Box {",
    "  private readonly label: string;",
    "  private readonly count: number;",
    "  private readonly table = new Map<string, number>([[\`a\`, 1]]);",
    "  constructor(label: string = \`c\`, count: number = 2) {",
    "    this.label = label;",
    "    this.count = count;",
    "  }",
    "  value(): string { return \`\${this.label} \${this.count} \${this.table.size}\`; }",
    "}",
    "export function demo(): string { return new Box().value(); }",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "c 2 1");
});

test("a program erases the type of a value it casts and of a parameter it types", async () => {
  // A program has one type for a number and one for a text, so an annotation is
  // read and erased: a union of types is the token run the type is, and `as`
  // says a type the value already has.
  const output = await agreesWithNode([
    "function label(value: string | undefined): string {",
    "  if (value === undefined) return `none`;",
    "  return value;",
    "}",
    "const total = (2 + 3) as number;",
    "console.log(`${label(`x`)} ${total}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "x 5");
});

test("`in` on a union reads the arm the value is", async () => {
  // A union of shapes is one layout: every field of every arm, zero where the
  // arm that wrote the value did not write it, and a tag that says which arm it
  // is. `"refused" in outcome` is the tag naming an arm that has the field, so
  // the field of another arm is a field the value really holds as zero rather
  // than a read past the object it was laid out as.
  const output = await agreesWithNode([
    "type Outcome = { refused: string } | { applied: number };",
    "function pick(flag: boolean): Outcome {",
    "  if (flag) return { refused: `no` };",
    "  return { applied: 7 };",
    "}",
    "export function demo(): string {",
    "  const a = pick(true);",
    "  const b = pick(false);",
    "  const first = (\"refused\" in a) ? a.refused : `applied`;",
    "  const second = (\"refused\" in b) ? b.refused : `${b.applied}`;",
    "  return `${first}|${second}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "no|7");
});

test("a union lays one field name out once when two arms write different types", async () => {
  // `index` is a text in a `fill` statement and a value in a `setElement` one.
  // The union layout has one offset for the field, so the value both fit in is
  // the dynamic one: the arm the tag names decides how the read is converted.
  const output = await agreesWithNode([
    "type Item = { k: `text`; data: string } | { k: `record`; data: { n: number } };",
    "function pick(flag: boolean): Item {",
    "  if (flag) return { k: `text`, data: `hello` };",
    "  return { k: `record`, data: { n: 5 } };",
    "}",
    "export function demo(): string {",
    "  const text = pick(true);",
    "  const record = pick(false);",
    "  const first = text.k === `text` ? text.data : `none`;",
    "  const second = record.k === `record` ? `${record.data.n}` : `none`;",
    "  return `${first}|${second}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "hello|5");
});

test("a union arm written inside another object is laid out at the union's layout", async () => {
  // The outer `Stmt` literal holds a `Shape` arm, and the arm writes three of
  // the union's nine fields. Building the outer literal at its own shape typed
  // the field as the arm's object, and building the arm at its own shape put
  // `of` at +16 while the reader of `Shape` read +64. A use that names a union
  // builds the object at the union's layout, cleared, so the fields the arm did
  // not write are the zero the source reads.
  const output = await agreesWithNode([
    "type Shape =",
    "  | { k: `circle`; radius: number; ox: number; oy: number; name: string; tag: string; extra: string; meta: string }",
    "  | { k: `square`; of: number; digits: number };",
    "type Stmt = { k: `print`; shape: Shape } | { k: `skip` };",
    "function area(shape: Shape): number {",
    "  switch (shape.k) {",
    "    case `square`: return shape.of + shape.digits;",
    "    case `circle`: return shape.radius;",
    "  }",
    "}",
    "function run(stmt: Stmt): number {",
    "  if (stmt.k === `print`) return area(stmt.shape);",
    "  return 0;",
    "}",
    "function demo(): number {",
    "  return run({ k: `print`, shape: { k: `square`, of: 7, digits: 2 } });",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "9");
});

test("a union of a class and a bigint is a value typeof names at run time", async () => {
  // The class arm is a pointer and the bigint is four limbs, so the two are
  // held as the dynamic value. The boxed bigint keeps the kind `typeof`
  // answers, and a read in the bigint arm parses the digits back into limbs.
  const output = await agreesWithNode([
    "class Held { n = 1; }",
    "function pick(flag: boolean): Held | bigint {",
    "  if (flag) return 7n;",
    "  return new Held();",
    "}",
    "export function demo(): string {",
    "  const a = pick(true);",
    "  if (typeof a !== `bigint`) return `wrong`;",
    "  return a === 7n ? `big` : `wrong`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "big");
});

test("a field named with a C keyword is written in the program body", async () => {
  // The driver's object writer escapes a member name once; the program body
  // used to escape it before handing it over, which made `short` a member
  // named after its own escape.
  const output = await agreesWithNode([
    "interface Opt { type: string; short: string }",
    "const opts = { help: { type: `boolean`, short: `h` } };",
    "console.log(`${opts.help.short}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "h");
});

test("a record passed to a Record parameter is read by key", async () => {
  // `Record<string, T>` is the dictionary handle; a compiled record passed
  // there is the same pointer carried as a handle, and the dictionary
  // services read its descriptor's fields.
  const output = await agreesWithNode([
    "interface Opt { type: string }",
    "function read(options: Record<string, Opt>): string {",
    "  const spec = options[`help`];",
    "  const keys = Object.keys(options);",
    "  return `${keys.length} ${spec === undefined ? `none` : spec.type}`;",
    "}",
    "const opts = { help: { type: `boolean` } };",
    "console.log(read(opts));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1 boolean");
});

test("a Record literal in a function builds its values at the record they name", async () => {
  // The option table's values are records, not nested dictionaries: the
  // field's declared value type is the shape each value is written at.
  const output = await agreesWithNode([
    "interface Opt { type: string; short?: string }",
    "function read(options: Record<string, Opt>): string {",
    "  let found = `none`;",
    "  for (const candidate of Object.keys(options)) {",
    "    const declared = options[candidate];",
    "    if (declared !== undefined && declared.short === `h`) found = candidate;",
    "  }",
    "  return found;",
    "}",
    "function demo(): string {",
    "  const opts = { help: { type: `boolean`, short: `h` } };",
    "  return read(opts);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "help");
});

test("a Record argument keeps a key that is not an identifier", async () => {
  // A literal written at a `Record` parameter is the dictionary its type
  // names, so a key like `max-candidates` is an entry and not a field the
  // record layout would have to name. The rules alone build it: a replayed
  // model answer for this new source is not the compiler's own lowering.
  const source = [
    "interface Opt { type: string; short?: string }",
    "function read(options: Record<string, Opt>): string {",
    "  let found = `none`;",
    "  for (const candidate of Object.keys(options)) {",
    "    const declared = options[candidate];",
    "    if (declared !== undefined && declared.short === `h`) found = candidate;",
    "  }",
    "  return `${found} ${Object.keys(options).join(`,`) }`;",
    "}",
    "function demo(): string {",
    "  return read({ help: { type: `boolean`, short: `h` }, \"max-candidates\": { type: `string` } });",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "help help,max-candidates");
});

test("a record read from a dynamic field keeps its layout at the cast", async () => {
  // A record a field holds is the address the pointer bridge answers. The
  // record view reads that address as the record it is, not as a handle.
  const source = [
    "interface Holder { input: unknown }",
    "interface Input { entry: string }",
    "function wrap(value: unknown): Input {",
    "  return value as Input;",
    "}",
    "function make(): Holder {",
    "  const input: Input = { entry: `main` };",
    "  return { input };",
    "}",
    "function main(): void {",
    "  const holder = make();",
    "  const input = wrap(holder.input);",
    "  console.log(input.entry);",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "main");
});

test("a rest parameter of a method is handed the arguments as one list", async () => {
  // `push(...text)` is a method closure. The call names the trailing
  // arguments separately; the lifted body reads the one list they are, with
  // its hidden length.
  const source = [
    "interface Emitter { push(...text: string[]): void; finish(): string }",
    "function emitter(): Emitter {",
    "  const chunks: string[] = [];",
    "  let current = ``;",
    "  return {",
    "    push(...text: string[]): void {",
    "      for (const part of text) current += part;",
    "      if (current.length >= 3) { chunks.push(current); current = ``; }",
    "    },",
    "    finish(): string {",
    "      if (current !== ``) chunks.push(current);",
    "      return chunks.join(``);",
    "    },",
    "  };",
    "}",
    "function main(): void {",
    "  const out = emitter();",
    "  out.push(`a`, `b`);",
    "  out.push(`c`);",
    "  out.push(`d`);",
    "  console.log(out.finish());",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "abcd");
});

test("a dictionary entry read at a text parameter is the text", async () => {
  // The compiler reads a project's `output` from its record and hands it to
  // a function taking text. The read is the dictionary's text read, not a
  // handle the text conversion would have to unbox.
  const source = [
    "function make(): Record<string, unknown> {",
    "  const parsed: Record<string, unknown> = {};",
    "  parsed[`output`] = `c`;",
    "  return parsed;",
    "}",
    "function kind(value: string): string { return value; }",
    "function main(): void {",
    "  const fields = make();",
    "  console.log(kind(fields[`output`] as string));",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "c");
});

test("a Record a call answers is not boxed as a number", async () => {
  // `parseToml` answers a dictionary. The call's value crosses to an
  // `unknown` local as the handle it is, so the keyed read after it takes the
  // dictionary's entries rather than a number's bits.
  const source = [
    "function source(): Record<string, unknown> {",
    "  const parsed: Record<string, unknown> = {};",
    "  parsed[`text`] = `hello`;",
    "  return parsed;",
    "}",
    "function main(): void {",
    "  let parsed: unknown;",
    "  parsed = source();",
    "  const fields = parsed as Record<string, unknown>;",
    "  console.log(String(fields[`text`]));",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "hello");
});

test("a static member write on a Record is a dictionary entry", async () => {
  // `copy.error = value` on a `Record<string, V>` names an entry, not a field
  // of a layout: the dictionary has no fields to lay out, and a key is any
  // text the source writes.
  const source = [
    "function keep(value: unknown): Record<string, unknown> {",
    "  const copy: Record<string, unknown> = {};",
    "  copy.error = value;",
    "  return copy;",
    "}",
    "function main(): void {",
    "  const copy = keep({ code: `bad` });",
    "  const fields = copy as Record<string, unknown>;",
    "  const error = fields[`error`] as { code: string };",
    "  console.log(error.code === `bad` ? `bad` : `other`);",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "bad");
});

test("a dictionary value read at a text is the text the value prints as", async () => {
  // `parseArgs` stores a flag as a boxed truth. The dictionary's text read
  // says `true`, which is what the comparison against the literal writes, so
  // a present `--help` is the help it is.
  const source = [
    "function main(): void {",
    "  const values: Record<string, string | boolean> = {};",
    "  values[`help`] = true;",
    "  console.log(values[`help`] === true ? `help` : `nohelp`);",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "help");
});

test("a dynamic object asserted as a record is read by its fields", async () => {
  // TOML is parsed into a dictionary and the compiler's sources assert the
  // shape of an interface such as `SourceInput`. The record the assertion
  // names is materialized from the dictionary's entries, so a direct field
  // read has the layout it states.
  const source = [
    "interface Input { entry: string; generation?: number }",
    "interface Project { input: Input }",
    "function wrap(parsed: unknown): Project {",
    "  const input = parsed as Input;",
    "  return { input };",
    "}",
    "function make(): Record<string, unknown> {",
    "  const parsed = Object.create(null) as Record<string, unknown>;",
    "  parsed[`entry`] = `main`;",
    "  parsed[`generation`] = 3;",
    "  return parsed;",
    "}",
    "function main(): void {",
    "  const project = wrap(make());",
    "  console.log(`${project.input.entry} ${project.input.generation}`);",
    "}",
    "main();",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "main 3");
});

test("a function named for a POSIX call does not capture the runtime's call", async () => {
  // The runtime's file services call `stat` by its bare name. A source function
  // called `stat` must keep a C name of its own, or `blaze_rt_file_exists` calls
  // the source function and the source function the file service, forever.
  const source = [
    "function stat(path: string): boolean {",
    "  return fs.existsSync(path);",
    "}",
    "console.log(stat(`/etc/passwd`) ? `yes` : `no`);",
    "console.log(stat(`/definitely/not/there/blaze`) ? `yes` : `no`);",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false);
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout, "yes\nno\n");
});

test("a list a call answers is handed to a function with its length", async () => {
  // The driver passes the pointer and the hidden length. A call has no name
  // whose length sidecar exists, so the length is the count the block's header
  // measures, and the call is bound once.
  const output = await agreesWithNode([
    "function make(): number[] { return [1, 2, 3]; }",
    "function total(values: number[]): number {",
    "  let sum = 0;",
    "  for (const value of values) sum += value;",
    "  return sum;",
    "}",
    "console.log(`${total(make())}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("JSON.stringify boxes the list it is handed", async () => {
  // A list is a block pointer, not the handle the runtime reads: the value
  // crosses to the dynamic argument as the block boxed element by element.
  const output = await agreesWithNode([
    "function demo(): string {",
    "  const words = [`a`, `b`];",
    "  return JSON.stringify(words);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), '["a","b"]');
});

test("a bigint in a file whose values fit the machine word is the machine word", async () => {
  // `BigInt(value)` and the `1n` beside it are both the `i64` the file's
  // bigints are: the field and the shift are one width.
  const output = await agreesWithNode([
    "function has(value: number): boolean {",
    "  let bits = 0n;",
    "  bits |= 1n << BigInt(value);",
    "  return (bits & (1n << BigInt(value))) !== 0n;",
    "}",
    "console.log(`${has(3)} ${has(63)}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "true true");
});

test("a call to a function another module declares answers what it says", async () => {
  // A runtime import binds a name, and the function is compiled by the module
  // that writes it. The graph reads that module, so the call answers the
  // result its declaration writes — which is what a field of the answer and
  // `in` over it need, and what the first read of this file deferred.
  const sources = {
    "lib.ts": [
      "export interface Proposal { rule: string }",
      "export function read(value: string): { proposal: Proposal } | { unusable: string } {",
      "  if (value === ``) return { unusable: `empty` };",
      "  return { proposal: { rule: value } };",
      "}",
      "",
    ].join("\n"),
  };
  const main = [
    'import { read } from "./lib.ts";',
    "function f(value: string): number {",
    "  const answer = read(value);",
    "  if (\"unusable\" in answer) return 0;",
    "  return answer.proposal.rule.length;",
    "}",
    "console.log(`${f(``)} ${f(`xyz`)}`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(main, sources, backend);
    assert.equal(output.trim(), "0 3", `the ${backend} backend reads the linked answer`);
  }
});

test("a function with a rest parameter reads the arguments as one list", async () => {
  // `(...args: any[])` is the list of everything the call wrote, and a text and
  // a number beside each other are boxed into the handles a dynamic value is.
  // The overloads above the body say how the function is called; the body says
  // what the arguments are.
  const source = [
    "function pick(a: string, b: number): string;",
    "function pick(b: string, a: number): string;",
    "function pick(...args: any[]): string {",
    "  if (args.length >= 2) return `${args[0]}:${args[1]}`;",
    "  return `${args[0]}`;",
    "}",
    "export function demo(): string {",
    "  return `${pick(`x`, 3)} ${pick(4, `y`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "x:3 4:y", `the ${backend} backend reads the rest list`);
  }
});

test("a list of dynamic values holds a text and a number beside each other", async () => {
  // A dynamic value is a handle: a text and a number are boxed into one, and a
  // handle read back as a text is unboxed. The machine backend kept the text's
  // pointer in a slot whose reader asked the runtime to unbox a handle, and
  // then passed the handle where the convention wants a double.
  const source = [
    "export function demo(): string {",
    "  const list: any[] = [`x`, 3];",
    "  return `${list[0]}|${list[1]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "x|3", `the ${backend} backend boxes a dynamic element`);
  }
});

test("an import binds an exported name under the name the file writes", async () => {
  // `import { read as readOne, TABLE as NAMES }` binds a function and a value
  // under another name. The function is compiled once, by the name its module
  // declared, and the call the file writes under the alias is emitted under
  // that name; the value is bound under the alias and read where it is written.
  const sources = {
    "lib.ts": [
      "export interface Entry { name: string }",
      "export const NAMES: string[] = [`a`, `b`];",
      "export function read(value: string): Entry {",
      "  return { name: `${value}!` };",
      "}",
      "",
    ].join("\n"),
  };
  const main = [
    "import { read as readOne, NAMES as TABLE } from \"./lib.ts\";",
    "import type { Entry as Item } from \"./lib.ts\";",
    "function use(item: Item): string { return item.name; }",
    "export function demo(): string {",
    "  return `${use(readOne(`x`))} ${TABLE.length} ${TABLE[0]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(main, sources, backend);
    assert.equal(output.trim(), "x! 2 a", `the ${backend} backend reads a renamed import`);
  }
});

test("a call of an arrow that answers a set is a set", async () => {
  // An arrow's declared result names the collection it answers, and the call is
  // written as a call of the function the arrow lifted to: without the answer
  // recorded under that name, `has`, `add` and `size` were methods of nothing.
  const source = [
    "function namesOf(name: string): Set<string> {",
    "  const found = new Set<string>();",
    "  if (name.length > 0) found.add(name);",
    "  return found;",
    "}",
    "export function demo(): string {",
    "  const set = namesOf(`a`);",
    "  const missing = namesOf(``);",
    "  set.add(`b`);",
    "  return `${set.has(`a`)} ${set.has(`b`)} ${missing.has(`a`)} ${set.size}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true true false 2", `the ${backend} backend knows what the arrow answered`);
  }
});

test("a map holds a reference under a number key and under a reference key", async () => {
  // The dictionary keeps the reference as the handle it is, and the read of it
  // is the call that answers a reference: a call answered as the double the
  // handle is carried in typed the value a number, and reading a field of it
  // read the runtime's table as an object.
  const source = [
    "class Box {",
    "  value: number;",
    "  constructor(value: number) { this.value = value; }",
    "}",
    "function g(): number {",
    "  const byNumber = new Map<number, Box>();",
    "  byNumber.set(1, new Box(4));",
    "  const byKey = new Map<Box, Box>();",
    "  const key = new Box(2);",
    "  byKey.set(key, new Box(5));",
    "  return byNumber.get(1).value * 10 + byKey.get(key).value;",
    "}",
    "console.log(g());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "45", `the ${backend} backend reads a reference from the dictionary`);
  }
});

test("an assignment written in a template string writes before the text", async () => {
  // `${this.builds += 1}` is a write and a read of the same place. The write is
  // a statement, so it runs before the statement the string is part of, and the
  // string interpolates what the write left there — the number `1`, not zero.
  const source = [
    "class Counter {",
    "  builds: number;",
    "  constructor() { this.builds = 0; }",
    "  next(): string { return `n${this.builds += 1}`; }",
    "}",
    "export function demo(): string {",
    "  const counter = new Counter();",
    "  let label = 0;",
    "  const one = `a${label += 1}`;",
    "  const two = `${counter.next()}`;",
    "  return `${one} ${two} ${label}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a1 n1 1", `the ${backend} backend writes an interpolated assignment`);
  }
});

test("an arrow that appends to a captured list appends to the caller's list", async () => {
  // A list is a reference, but a push answers a longer list and the name is
  // bound to the answer: an arrow that pushes holds the list in a one-field
  // object, and both sides write the field. The scalar box is a one-element
  // list, which cannot hold a list.
  const source = [
    "export function demo(): string {",
    "  const found: number[] = [];",
    "  const add = (n: number): void => { found.push(n); };",
    "  add(3);",
    "  add(4);",
    "  return `${found.length} ${found[0] + found[1]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 7", `the ${backend} backend appends to the caller's list`);
  }
});

test("two arrows append to two captured lists", async () => {
  // The list one arrow appends to is read by another, and both are boxes: the
  // names an arrow captures are the boxes, whichever arrow made them.
  const source = [
    "export function demo(): string {",
    "  const names: string[] = [];",
    "  const out: string[] = [];",
    "  const note = (n: string): void => { names.push(n); };",
    "  const copy = (): void => { for (let i = 0; i < names.length; i += 1) out.push(names[i]); };",
    "  note(`a`);",
    "  note(`b`);",
    "  copy();",
    "  return `${out.length} ${out[0]} ${out[1]} ${names[0]} ${names[1]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 a b a b", `the ${backend} backend appends to both lists`);
  }
});

test("a for loop that is not a counted loop is the while loop it is", async () => {
  // The initialiser runs once before the loop, the condition is read every
  // turn, and the step runs at the end of a turn — and in front of every
  // continue, which is where the source put it.
  const source = [
    "class Peek {",
    "  at = 0;",
    "  values: number[] = [1, 2, 3];",
    "  peek(): number | null { return this.at < this.values.length ? this.values[this.at] : null; }",
    "  step(): void { this.at += 1; }",
    "}",
    "export function demo(): string {",
    "  const p = new Peek();",
    "  let out = ``;",
    "  for (let line = p.peek(); line !== null && line > 0; line = p.peek()) {",
    "    out = `${out}${line}`;",
    "    p.step();",
    "  }",
    "  let skipped = ``;",
    "  for (let i = 0; i < 5; i += 1) {",
    "    if (i === 2) continue;",
    "    skipped = `${skipped}${i}`;",
    "  }",
    "  return `${out}|${skipped}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "123|0134", `the ${backend} backend runs the general for loop`);
  }
});

test("two lists compare by what they hold", async () => {
  // A module constant is laid out wherever it is read, so comparing the two
  // blocks by address answers false where the source names one list on both
  // sides. The runtime reads both headers and compares the bytes instead.
  const source = [
    "const A = [`a`, `b`, `c`];",
    "const B = [`a`, `b`, `c`, `d`];",
    "export function demo(useA: boolean): string {",
    "  const x = useA ? A : A;",
    "  return `${x === A} ${x === B} ${A !== B}`;",
    "}",
    "console.log(demo(true), demo(false));", "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true false true true false true", `the ${backend} backend compares lists`);
  }
});

test("new Array is a block of numbers, and fill writes every element", async () => {
  // The source language's `Array` is this compiler's array of numbers: a block
  // of the count written, cleared, which is what a read past what the program
  // filled answers. `new Array(a, b)` names the elements instead.
  const source = [
    "export function demo(): string {",
    "  const xs: number[] = new Array(3).fill(-1);",
    "  xs[1] = 5;",
    "  const named: number[] = new Array(1, 2, 3);",
    "  const empty: number[] = new Array();",
    "  return `${xs.length} ${xs[0]} ${xs[1]} ${xs[2]} ${named.join(`,`)} ${empty.length}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3 -1 5 -1 1,2,3 0", `the ${backend} backend allocates the array`);
  }
});

test("a switch is the chain of comparisons its cases are", async () => {
  // The subject is read once into a name of the switch's own, and each arm is
  // an if that compares the name with the case. An arm that does not end by
  // leaving the switch runs into the arm after it, which is the fallthrough.
  const source = [
    "function name(n: number): string {",
    "  let out = `?`;",
    "  switch (n) {",
    "    case 0:",
    "      out = `zero`;",
    "      break;",
    "    case 1:",
    "    case 2:",
    "      out = `small`;",
    "      break;",
    "    default:",
    "      out = `big`;",
    "  }",
    "  return out;",
    "}",
    "function fall(n: number): number {",
    "  let total = 0;",
    "  switch (n) {",
    "    case 1:",
    "      total += 2;",
    "    case 2:",
    "      total += 3;",
    "      break;",
    "    default:",
    "      return 7;",
    "  }",
    "  return total;",
    "}",
    "console.log(`${name(0)} ${name(2)} ${name(9)} ${fall(0)} ${fall(1)} ${fall(2)}`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "zero small big 7 5 3", `the ${backend} backend compares the cases`);
  }
});

test("a list is written at a length, and a program writes without ending the line", async () => {
  // `a.length = n` is the first `n` elements and the empty ones a longer list
  // gains. `process.stdout.write` writes where it is, and does not end the line
  // the way a console does.
  const source = [
    "class Pool {",
    "  items: number[] = [];",
    "  add(n: number): void { this.items.push(n); }",
    "  trim(n: number): void { this.items.length = n; }",
    "}",
    "export function demo(): string {",
    "  const xs: number[] = [1, 2, 3, 4];",
    "  xs.length = 2;",
    "  const grown: number[] = [1];",
    "  grown.length = 3;",
    "  const p = new Pool();",
    "  p.add(1);",
    "  p.add(2);",
    "  p.trim(1);",
    "  return `${xs.join(`,`)} ${grown.length} ${p.items.join(`,`)}`;",
    "}",
    "process.stdout.write(demo());",
    "console.log(` done`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1,2 3 1 done", `the ${backend} backend writes the list and the line`);
  }
});

test("a length written through two fields is the list the inner field holds", async () => {
  // `this.sink.entries.length = n` names a list that is a field of a field. The
  // write goes back into the inner field — the value before the last field is
  // read once into a name of its own — so the list the holder keeps is the one
  // at that length, and the outer object is the same object the source made.
  const source = [
    "class Sink {",
    "  entries: number[] = [];",
    "}",
    "class Holder {",
    "  sink: Sink = new Sink();",
    "  add(n: number): void { this.sink.entries.push(n); }",
    "  trim(n: number): void { this.sink.entries.length = n; }",
    "}",
    "export function demo(): string {",
    "  const h = new Holder();",
    "  h.add(1);",
    "  h.add(2);",
    "  h.add(3);",
    "  h.trim(2);",
    "  return `${h.sink.entries.join(`,`)} ${h.sink.entries.length}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1,2 2", `the ${backend} backend writes the inner list at that length`);
  }
});

test("a name holding a choice of two regular expressions matches like node", async () => {
  // The pattern chosen by the condition is the one the match asks, and both
  // arms answer `test` the same way their literal does under node.
  const source = [
    "export function accepts(value: string, minimum: number): boolean {",
    "  const whole = minimum === 0 ? /^(?:0|[1-9]\\d*)$/ : /^[1-9]\\d*$/;",
    "  return whole.test(value);",
    "}",
    'console.log(accepts("0", 0), accepts("0", 1), accepts("12", 1), accepts("3x", 0));',
    "",
  ].join("\n");
  const output = await agreesWithNode(source);
  assert.equal(output.trim(), "true false true false");
});

test("a whole number is written in base two", async () => {
  // `x.toString(2)` is the same whole number in another radix, which is the
  // runtime's formatter asked for two instead of sixteen. The machine backend
  // writes a function body's wide number from its limbs, so the radix is what
  // the formatter is handed.
  const source = [
    "function inBinary(value: u256): string { return value.toString(2); }",
    "function inHex(value: u256): string { return value.toString(16); }",
    "console.log(inBinary(300n), inHex(300n));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "100101100 12c", `the ${backend} backend writes base two`);
  }
});

test("concat joins a list with a value by making it the last element", async () => {
  // `a.concat(x)` accepts a value that is not a list: the language appends it as
  // the last element, so the answer is `a` joined with the one-element list `x`.
  const source = [
    "export function demo(): string {",
    "  const numbers: number[] = [1, 2];",
    "  const grown = numbers.concat(3, 4);",
    '  const texts: string[] = ["a"];',
    '  const tail = texts.concat("b");',
    "  return `${numbers.join(`,`)}|${grown.join(`,`)}|${tail.join(`,`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1,2|1,2,3,4|a,b", `the ${backend} backend appends the value`);
  }
});

test("splice is a range of a list replaced by the values written", async () => {
  // The answer is the range the call took out, read before the write, and the
  // list is the part before the range, the values, and the part after it. A
  // start below zero counts from the end, a start past the end is the end, and
  // a count below zero takes nothing out.
  const source = [
    "class Pool {",
    "  items: string[] = [];",
    "  add(s: string): void { this.items.push(s); }",
    "  drop(at: number, n: number): void { this.items.splice(at, n); }",
    "  insert(at: number, s: string): void { this.items.splice(at, 0, s); }",
    "}",
    "export function demo(): string {",
    "  const xs: number[] = [1, 2, 3, 4];",
    "  const removed = xs.splice(1, 2);",
    "  const head: number[] = [0];",
    "  xs.splice(0, 0, ...head, 9);",
    "  xs.splice(1, 1);",
    "  const last = xs.splice(-1, 5);",
    "  const p = new Pool();",
    "  p.add(`a`);",
    "  p.add(`b`);",
    "  p.add(`c`);",
    "  p.drop(1, 1);",
    "  p.insert(1, `d`);",
    "  return `${removed.join(`,`)}|${xs.join(`,`)}|${last.join(`,`)}|${p.items.join(`,`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2,3|0,1|4|a,d,c", `the ${backend} backend splices the list`);
  }
});

test("splice writes the field a chain of fields names", async () => {
  // `target.owner.statements.splice(...)` writes the field of the object the
  // chain reaches, not of a name: the object is read once into a name of the
  // statement's own, and the field written through it is the same field.
  const source = [
    "interface Items { values: number[] }",
    "interface Holder { items: Items }",
    "export function demo(): string {",
    "  const holder: Holder = { items: { values: [1, 2, 3] } };",
    "  const removed = holder.items.values.splice(1, 1, 9, 8);",
    "  return `${removed.join(`,`)}|${holder.items.values.join(`,`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2|1,9,8,3", `the ${backend} backend splices the field of a field`);
  }
});

test("shift takes the first element off a list and unshift puts one in front", async () => {
  // The list a name holds changes, so the element is read before the change and
  // the change is written beside the statement the call was read in: a shift
  // answers the element it took out, and an unshift answers the length.
  const source = [
    "class Queue {",
    "  items: number[] = [];",
    "  add(n: number): void { this.items.push(n); }",
    "  take(): number { return this.items.shift(); }",
    "  front(n: number): void { this.items.unshift(n); }",
    "}",
    "export function demo(): string {",
    "  const xs: number[] = [1, 2, 3];",
    "  const first = xs.shift();",
    "  xs.unshift(9);",
    "  const length = xs.unshift(8, 7);",
    "  const q = new Queue();",
    "  q.add(1);",
    "  q.add(2);",
    "  q.front(0);",
    "  const taken = q.take();",
    "  return `${first} ${xs.join(`,`)} ${length} ${taken} ${q.items.length}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1 8,7,9,2,3 5 0 2", `the ${backend} backend changes the ends of the list`);
  }
});

test("a list the parser built is a list of the type it holds", async () => {
  // `Object.keys(TABLE)` is a list the parser builds from the names the file
  // wrote. Its element type is written as a type and not as a name the table
  // holds, so reading it as a name gave a list of the unshaped reference: a
  // `join` or a `map` written after it walked elements of no type.
  const source = [
    "const TABLE = { a: 1, b: 2 };",
    "export function demo(): string {",
    "  const keys = Object.keys(TABLE);",
    "  const values = Object.values(TABLE);",
    "  const upper = keys.map((key: string): string => key.toUpperCase());",
    "  return `${keys.join(`, `)}|${values.join(`, `)}|${upper.join(``)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a, b|1, 2|AB", `the ${backend} backend walks the list it built`);
  }
});

test("flatMap is the lists its callback answers, one after another", async () => {
  // The callback answers a list, and the answer is those lists in order. A list
  // of lists is not a value here, so each answer is walked where it is read and
  // its elements are appended to the answer of the helper.
  const source = [
    "export function demo(): string {",
    "  const xs: number[] = [1, 2, 3];",
    "  const grown = xs.flatMap((x: number): number[] => [x, x + 10]);",
    "  const doubled = xs.flatMap((x: number): number => x * 2);",
    "  const some = xs.flatMap((x: number): number[] => (x > 1 ? [x] : []));",
    "  return `${grown.join(`,`)}|${doubled.join(`,`)}|${some.join(`,`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1,11,2,12,3,13|2,4,6|2,3", `the ${backend} backend flattens the answers`);
  }
});

test("an arrow's default is the value its call left out", async () => {
  // The default is the value written where the arrow is, so a call that leaves
  // the parameter out writes it there.
  const source = [
    "export function demo(): string {",
    "  const bump = (x: number, by: number = 1): number => x + by;",
    "  const text = (name: string, suffix: string = `!`): string => name + suffix;",
    "  return `${bump(2)} ${bump(2, 10)} ${text(`ab`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3 12 ab!", `the ${backend} backend writes the default its call left out`);
  }
});

test("Array.from writes the answer of its callback at every index of a length", async () => {
  // `Array.from({ length: n }, (_, i) => v)` is n answers, each read at its
  // index. The count is read once, before the walk, and the callback is the
  // function the arrow became: the values it captured travel with it, and the
  // element it is handed is the absent one a sparse index has.
  const source = [
    "export function demo(): string {",
    "  const prefix = `p`;",
    "  const parts = Array.from({ length: 3 }, (_, index) => `${prefix}${index}`);",
    "  const none = Array.from({ length: 0 }, () => 1);",
    "  return `${parts.join(`, `)}|${none.length}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "p0, p1, p2|0", `the ${backend} backend walks the length`);
  }
});

test("a list pushed to in a loop keeps what every turn appended", async () => {
  // `push` answers a longer list, so the turn stores a block a function built
  // into a name that outlives it. The loop may only reuse a turn's storage when
  // nothing it built is still wanted, and an array a helper builds is as much
  // the turn's block as an object is.
  const source = [
    "export function demo(): string {",
    "  const names: string[] = [`a`, `b`];",
    "  const out: string[] = [];",
    "  for (let i = 0; i < names.length; i += 1) out.push(`x`);",
    "  return `${out.length} ${out[0]} ${out[1]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 x x", `the ${backend} backend keeps every appended value`);
  }
});

test("an arrow that only reads a name another arrow writes reads its box", async () => {
  // The name a writing arrow holds is a box, and the declaration is the box.
  // An arrow that only reads the name captured the name itself, which no
  // longer exists: it is handed the box and reads the value through it.
  const source = [
    "export function demo(): string {",
    "  let total = 0;",
    "  let note = ``;",
    "  const add = (n: number): void => { total = total + n; };",
    "  const say = (t: string): void => { note = note + t; };",
    "  const read = (): string => `${total} ${note}`;",
    "  add(2);",
    "  add(3);",
    "  say(`x`);",
    "  return read();",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "5 x", `the ${backend} backend hands over the box`);
  }
});

test("an arrow writes a name of the function around it", async () => {
  // An arrow is lifted into a function of its own, and the values it captured
  // are handed to it by value: a write would reach the lifted function's copy.
  // A name the arrow writes is held in a one-element list instead, which is a
  // reference, so both sides write the element the source wrote.
  const source = [
    "function twice(f: (n: number) => void, n: number): void {",
    "  f(n);",
    "  f(n);",
    "}",
    "export function demo(): string {",
    "  let total = 0;",
    "  let note = ``;",
    "  const add = (n: number): void => { total = total + n; };",
    "  const say = (t: string): void => { note = note + t; };",
    "  twice(add, 2);",
    "  twice(add, 5);",
    "  for (let i = 0; i < 2; i += 1) say(`${i}`);",
    "  return `${total} ${note}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "14 01", `the ${backend} backend writes the captured name`);
  }
});

test("a destructured rest element is the list from its position on", async () => {
  // `const [head, ...rest] = list` binds `head` to the first element and `rest`
  // to the field from the second to the end, which is the list the slice of a
  // sequence answers.
  const source = [
    "export function demo(): string {",
    "  const [head, ...rest] = `a,b,c`.split(`,`);",
    "  const [first, ...more] = [1, 2, 3];",
    "  return `${head} ${rest.length} ${rest[1]} ${first} ${more.length} ${more[0]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a 2 c 1 2 2", `the ${backend} backend binds the rest`);
  }
});

test("a value marked with void is read and writes nothing", async () => {
  // `void unused;` is how a source says it read a value it has no use for. The
  // statement has no effect, and the value is the one the name holds.
  const source = [
    "function takes(dir: string, unused: number): string {",
    "  void unused;",
    "  return dir;",
    "}",
    "console.log(takes(`a`, 1));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a", `the ${backend} backend reads the value and drops it`);
  }
});

test("a text is searched from a position", async () => {
  // `indexOf(needle, from)` is the search of the field that starts at `from`,
  // and the position it answers is that field's plus the start. A start below
  // zero is the beginning and a start past the end is the end.
  const source = [
    "export function demo(): string {",
    "  const text = `a,b,c`;",
    "  const one = text.indexOf(`,`, 0);",
    "  const two = text.indexOf(`,`, 2);",
    "  const three = text.indexOf(`,`, 9);",
    "  const four = text.indexOf(`,`, -3);",
    "  const five = text.indexOf(`b`, 10);",
    "  return `${one} ${two} ${three} ${four} ${five}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1 3 -1 1 -1", `the ${backend} backend searches from the position`);
  }
});

test("a choice of a length and a number is a number", async () => {
  // The two arms of `from > text.length ? text.length : from` are a length and
  // a double. The choice between them is one number, and reading it as the
  // reference an unstated arm is refused the addition that follows it.
  const source = [
    "export function demo(): string {",
    "  const text = `abc`;",
    "  const from = 2;",
    "  const start = from > text.length ? text.length : from;",
    "  const clamp = from < 0 ? 0 : (from > text.length ? text.length : from);",
    "  return `${start + 1} ${clamp + 1}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3 3", `the ${backend} backend types the choice`);
  }
});

test("a map of a callback's pairs is the entries it writes", async () => {
  // `new Map(items.map((item) => [item.key, item.value]))` is a loop of one
  // write each; an entry is two values of two types, which a list cannot hold.
  const source = [
    "interface Module { path: string; source: string }",
    "function describe(at: number): string { return `n${at}`; }",
    "export function demo(): string {",
    "  const modules: Module[] = [{ path: `a`, source: `x` }, { path: `b`, source: `y` }];",
    "  const byPath = new Map(modules.map((module) => [module.path, module.source]));",
    "  const byName = new Map([`p`, `q`].map((name) => [name, describe(name.length)]));",
    "  const second = byPath.get(`b`);",
    "  const q = byName.get(`q`);",
    "  return `${byPath.size} ${second === undefined ? `none` : second} ${q === undefined ? `none` : q}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 y n1", `the ${backend} backend builds the map from the pairs`);
  }
});

test("Object.fromEntries of a callback's pairs mapping the entries of a record", async () => {
  const source = [
    "interface Layout { name: string; offset: number }",
    "export function demo(): string {",
    "  const layouts: Record<string, Layout> = { a: { name: `a`, offset: 3 }, b: { name: `b`, offset: 4 } };",
    "  const offsets = Object.fromEntries(Object.entries(layouts).map(([name, v]) => [name, 7]));",
    "  return `${Object.keys(offsets).length} ${offsets.a ?? 0} ${offsets.b ?? 0}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 7 7", `the ${backend} backend rebuilds the record from its entries`);
  }
});

test("Object.fromEntries of a callback's pairs is the entries it writes", async () => {
  // `Object.fromEntries(items.map((item) => [item.key, item]))` is a loop of
  // one write each: an entry is two values of two types, which a list cannot
  // hold, and the record the call answers is the dictionary it wrote.
  const source = [
    "interface Entry { name: string; value: number }",
    "export function demo(): string {",
    "  const entries: Entry[] = [{ name: `a`, value: 1 }, { name: `b`, value: 2 }];",
    "  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]));",
    "  const a = byName.a;",
    "  return `${Object.keys(byName).length} ${a === undefined ? 0 : a.value}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 1", `the ${backend} backend builds the record from the pairs`);
  }
});

test("a text splits at most as many fields as its limit names", async () => {
  const source = [
    "export function demo(): string {",
    '  const a = "ab".split("b", 1).join("~");',
    '  const b = "a,b,c,d".split(",", 2).join("|");',
    '  const c = "a,b,c".split(",").join("+");',
    '  const d = "abc".split("b", 0).length;',
    '  const e = "xyz".split("z", 5).join("-");',
    "  return `${a} ${b} ${c} ${d} ${e}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a a|b a+b+c 0 xy-", `the ${backend} backend cuts at most the fields its limit names`);
  }
});

test("a text replaces the first asking of its needle", async () => {
  const source = [
    "export function demo(): string {",
    '  const a = "***CO-ORD_ENDPOINT".replace("***CO-ORD_ENDPOINT", "http://x");',
    '  const b = "hello world".replace("world", "blaze");',
    '  const c = "hello".replace("nope", "x");',
    '  const d = "abc".replace("", "-");',
    "  return `${a} ${b} ${c} ${d}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "http://x hello blaze hello -abc", `the ${backend} backend replaces the first asking of the needle`);
  }
});

test("Math.max folds a value spread beside a list", async () => {
  const source = [
    "export function demo(): string {",
    "  const base = 3;",
    "  const xs = [1, 9, 2];",
    "  const a = Math.max(base, ...xs);",
    "  const b = Math.max(...xs, 4);",
    "  const c = Math.max(...xs);",
    "  const d = Math.min(base, ...xs);",
    "  const e = Math.max(5, 2);",
    "  return `${a} ${b} ${c} ${d} ${e}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "9 9 9 1 5", `the ${backend} backend folds the greatest and the smallest of a list spread beside a value`);
  }
});

test("reverse writes the list it was handed in mirror order", async () => {
  const source = [
    "export function demo(): string {",
    '  const names = [`aa`, `b`, `cc`, `dd`, `e`];',
    "  const turned = names.reverse();",
    '  return `${turned.join(`-`)} ${names.length}`;',
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "e-dd-cc-b-aa 5", `the ${backend} backend mirrors the list in place`);
  }
});

test("Promise.all settles a list of promises into the values they carry", async () => {
  const source = [
    "export async function demo(): Promise<string> {",
    "  const names = [`ab`, `ccccc`];",
    "  const pairs = await Promise.all(names.map(async (entry) => { return entry.length * 2; }));",
    "  return `${pairs.length} ${pairs[0] ?? 0} ${pairs[1] ?? 0}`;",
    "}",
    "console.log(await demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 4 10", `the ${backend} backend settles every promise of Promise.all in order`);
  }
});

test("a method's promise is awaited as the value it carries", async () => {
  const source = [
    "class Store {",
    "  async list(path: string): Promise<string[]> { return [path, `${path}/`]; }",
    "}",
    "export async function demo(): Promise<string> {",
    "  const store = new Store();",
    "  const found = await store.list(`a`);",
    "  return found.map((one) => one.length).join(`-`);",
    "}",
    "console.log(await demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1-2", `the ${backend} backend awaits the method's list`);
  }
});

test("a recursive record holds the records it is made of", async () => {
  // The answer of a function that builds a node is the node's layout, and a
  // field that holds one is a reference to the same layout: the tree a caller
  // walks is the tree the builder wrote.
  const source = [
    "function checksum(node: any): number {",
    "  if (!node.left) return 1;",
    "  return 1 + checksum(node.left) + checksum(node.right);",
    "}",
    "function createTree(depth: number): any {",
    "  return depth-- > 0",
    "    ? { left: createTree(depth), right: createTree(depth) }",
    "    : { left: null, right: null };",
    "}",
    "console.log(`${checksum(createTree(3))}`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "15", `the ${backend} backend walks the recursive record`);
  }
});

test("a spread of a call is the record the call answered", async () => {
  // The call is read once into a name of the statement's own, and every field
  // the spread copies reads that one answer.
  const source = [
    "interface Info { steps: number; region: boolean }",
    "function info(n: number): Info { return { steps: n, region: false }; }",
    "export function demo(): string {",
    "  const made = { kind: `while`, ...info(3) };",
    "  return `${made.kind} ${made.steps} ${made.region}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "while 3 false", `the ${backend} backend spreads the call's record`);
  }
});

test("a member of a file-qualified record keeps its declared type through a spread", () => {
  // The record a call answers is named with its file's stem, which is not one
  // of the generated layout names. A member read through that name takes its
  // type from the declaration's layout, so the copy the spread writes keeps
  // the number a number and the truth a truth rather than two untyped words.
  const source = [
    "interface Info { steps: number; region: boolean }",
    "function info(n: number): Info { return { steps: n, region: false }; }",
    "export function demo(): string {",
    "  const made = { kind: `while`, ...info(3) };",
    "  return `${made.kind} ${made.steps} ${made.region}`;",
    "}",
    "console.log(demo());",
  ].join("\n");
  const ir = irOf("typescript", { "main.ts": source }, "main.ts", "demo");
  assert.match(ir, /field steps: f64/, "the copied number is laid out as a double");
  assert.match(ir, /field region: bool/, "the copied truth is laid out as a truth");
  assert.match(ir, /to_text \[load_field\[bool\].* region\]\]/, "the truth is printed as a truth");
});

test("an empty list beside a set is walked as the set is", async () => {
  // `values ?? []` and `c ? [] : values` are iterated: the empty list holds the
  // set's element, so both loops walk texts.
  const source = [
    "function namesReadBy(value: string): Set<string> { return new Set([value, `${value}!`]); }",
    "export function demo(): string {",
    "  const byKey = new Map<string, Set<string>>();",
    "  byKey.set(`a`, new Set([`x`, `y`]));",
    "  let total = 0;",
    "  for (const name of byKey.get(`a`) ?? []) total += name.length;",
    "  for (const name of `ab` === `` ? [] : namesReadBy(`ab`)) total += name.length;",
    "  for (const name of byKey.get(`missing`) ?? []) total += name.length;",
    "  return `${total}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend walks the empty list beside a set`);
  }
});

test("an empty list a flat map answers is built at the other returns' type", async () => {
  const source = [
    "interface Field { name: string }",
    "export function demo(): string {",
    "  const fields: Field[] = [{ name: `a` }, { name: `` }, { name: `b` }];",
    "  const kept = fields.flatMap((field) => {",
    "    if (field.name === ``) return [];",
    "    return [field];",
    "  });",
    "  return `${kept.length} ${kept.map((field) => field.name).join(`-`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 a-b", `the ${backend} backend settles the empty return`);
  }
});

test("a rest field binds what is left of the record", async () => {
  const source = [
    "interface Pair { left: number; right: number; name: string }",
    "export function demo(): string {",
    "  const pair: Pair = { left: 1, right: 2, name: `x` };",
    "  const { left, ...rest } = pair;",
    "  return `${left} ${rest.right} ${rest.name}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1 2 x", `the ${backend} backend binds what is left of the record`);
  }
});

test("a rest field of a dictionary copies the entries the pattern does not name", async () => {
  // A record of fields is one layout, so its rest is the fields the source did
  // not name. A dictionary has no layout: its rest is a new dictionary holding
  // every entry the pattern did not name, in the order the source holds them.
  const source = [
    "export function numbers(): string {",
    "  const values: Record<string, number> = { left: 1, drop: 2, right: 3 };",
    "  const { drop, ...rest } = values;",
    "  return `${rest.left} ${rest.right} ${`drop` in rest} ${Object.keys(rest).length}`;",
    "}",
    "export function texts(): string {",
    "  const values: Record<string, string> = { left: `a`, drop: `x`, right: `b` };",
    "  const { drop, ...rest } = values;",
    "  return `${rest.left} ${rest.right} ${`drop` in rest} ${Object.keys(rest).length}`;",
    "}",
    "console.log(numbers());",
    "console.log(texts());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(
      output.trim().split("\n").join("|"),
      "1 3 false 2|a b false 2",
      `the ${backend} backend copies the entries a rest leaves`,
    );
  }
});

test("Object.hasOwn asks the dictionary a value holds", async () => {
  const source = [
    "export function demo(): string {",
    "  const counts: Record<string, number> = { a: 1, b: 2 };",
    "  const key = `a`;",
    "  return `${Object.hasOwn(counts, key)} ${Object.hasOwn(counts, `missing`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true false", `the ${backend} backend answers the key question`);
  }
});

test("a class may extend Date and read the time it carries", async () => {
  const source = [
    "class Stamp extends Date {",
    "  #local = 0;",
    "  constructor(ms: number) {",
    "    super(ms);",
    "    this.#local = 7;",
    "  }",
    "  local(): number {",
    "    return this.#local;",
    "  }",
    "  toISOString(): string {",
    "    return super.toISOString();",
    "  }",
    "}",
    "export function demo(): string {",
    "  const stamp = new Stamp(86400000 + 500);",
    "  return `${stamp.getTime()} ${stamp.toISOString()} ${stamp.local()} ${stamp instanceof Date}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "86400500 1970-01-02T00:00:00.500Z 7 true", `the ${backend} backend reads the date a class carries`);
  }
});

test("a list the source leaves empty grows with the values pushed into it", async () => {
  const source = [
    "export function demo(): string {",
    "  let seen = [];",
    "  seen.push(1);",
    "  seen.push(`two`);",
    "  const text = `a_b`.replaceAll(`_`, `-`);",
    "  return `${seen.length} ${text}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 a-b", `the ${backend} backend grows the list and replaces every needle`);
  }
});

test("a do-while condition may write the value it tests", async () => {
  const source = [
    "export function demo(): number {",
    "  let i = 0;",
    "  let n = 0;",
    "  do {",
    "    n += 1;",
    "  } while ((i = i + 1) < 3);",
    "  return n * 10 + i;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "33", `the ${backend} backend runs the write before the test`);
  }
});

test("a number is parsed in a radix the source computes", async () => {
  const source = [
    "export function demo(): number {",
    "  const base = 16;",
    "  return parseInt(`ff`, base);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "255", `the ${backend} backend reads the digits in the base it is given`);
  }
});

test("a record spread into a record is the entries of both", async () => {
  const source = [
    "export function demo(): string {",
    "  const a: Record<string, number> = { x: 1, y: 2 };",
    "  const b: Record<string, number> = { y: 3, z: 4 };",
    "  const both = { ...a, ...b };",
    "  return `${both.x} ${both.y} ${both.z} ${Object.keys(both).length}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1 3 4 3", `the ${backend} backend merges the two records`);
  }
});

test("a map whose callback answers a list is a list of the lists it answered", async () => {
  const source = [
    "export function demo(): string {",
    "  const pairs = [1, 2].map((x) => [x, x + 1]);",
    "  const first = pairs[0];",
    "  return `${pairs.length} ${first === undefined ? `none` : first.join(`-`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 1-2", `the ${backend} backend maps to a list of lists`);
  }
});

test("the keys and values of a record are the fields it was laid out with", async () => {
  // A value the read holds at a record is a layout: its keys are the fields it
  // was laid out with, and its values are those fields read.
  const source = [
    "interface Pair { left: number; right: number }",
    "export function demo(): string {",
    "  const pair: Pair = { left: 1, right: 2 };",
    "  const values = Object.values(pair);",
    "  return `${values.length} ${values[0] + values[1]} ${Object.keys(pair).join(`,`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 3 left,right", `the ${backend} backend reads the record's fields`);
  }
});

test("the values of a dynamic record are read from its handle", async () => {
  // JSON lays the record down as a runtime object rather than a compiled layout.
  // Object.values must ask the runtime for the block of values behind its handle.
  const source = [
    "interface Pair { left: { n: number }; right: { n: number } }",
    "export function demo(): string {",
    "  const pair = JSON.parse(`{\"left\":{\"n\":1},\"right\":{\"n\":2}}`) as Pair;",
    "  const values = Object.values(pair);",
    "  return `${values.length} ${JSON.stringify(values[0])} ${JSON.stringify(values[1])}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  // The machine backend has no lowering for the dictionary accessors yet, so
  // this is the C backend's answer; the read and the runtime are the same.
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), `2 {"n":1} {"n":2}`, "the C backend reads the dynamic record values");
});

test("a named sort comparator receives both elements at their declared type", async () => {
  const source = [
    "interface Item { n: number }",
    "function byNewest(left: Item, right: Item): number { return right.n - left.n; }",
    "export function demo(): string {",
    "  const items: Item[] = [{ n: 1 }, { n: 3 }, { n: 2 }];",
    "  items.sort(byNewest);",
    "  const first = items[0];",
    "  const second = items[1];",
    "  const third = items[2];",
    "  return `${first.n} ${second.n} ${third.n}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3 2 1", `the ${backend} backend types both comparator parameters`);
  }
});

test("a list sorts by itself, and a view of part of a buffer is a window", async () => {
  // The order the language gives a list of numbers or texts is the one `<` is
  // for each; a view of part of a block is the block moved by the offset.
  const source = [
    "export function demo(): string {",
    "  const names = [`c`, `a`, `b`];",
    "  names.sort();",
    "  const values = [3, 1, 2];",
    "  values.sort();",
    "  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);",
    "  const view = new DataView(bytes.buffer, 1, 4);",
    "  return `${names.join(``)} ${values.join(``)} ${view.getUint8(0)} ${view.byteLength}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "abc 123 2 4", `the ${backend} backend sorts and views`);
  }
});

test("BigInt.asIntN and asUintN wrap a whole number to a width", async () => {
  // The low bits of the number, and for the signed one the sign of the highest
  // of them carried up: a width of the whole carrier is the number itself.
  const source = [
    "export function demo(): string {",
    "  const wide = 300n;",
    "  const negative = -1n;",
    "  return `${BigInt.asIntN(8, wide)} ${BigInt.asUintN(8, negative)} ${BigInt.asIntN(64, negative)} ${BigInt.asUintN(4, 15n)} ${BigInt.asIntN(4, 9n)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "44 255 -1 15 -7", `the ${backend} backend wraps the number to the width`);
  }
});

test("an element of a field, an unshift spread and a pop of a value", async () => {
  // Three writes the sources make: an element of the record a field holds, the
  // front of a list with the elements another list holds, and the last element
  // of a list no name holds.
  const source = [
    "class Counter {",
    "  private counters: Record<string, number> = { a: 0 };",
    "  bump(kind: string): number {",
    "    this.counters[kind] += 1;",
    "    return this.counters[kind];",
    "  }",
    "}",
    "export function demo(): string {",
    "  const counter = new Counter();",
    "  counter.bump(`a`);",
    "  counter.bump(`a`);",
    "  const all: string[] = [`b`];",
    "  all.unshift(...[`x`, `y`]);",
    "  const last = `a b c`.split(` `).pop();",
    "  return `${counter.bump(`a`)} ${all.join(`-`)} ${last}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3 x-y-b c", `the ${backend} backend writes the field's element and the list's front`);
  }
});

test("Date.parse reads a date back to the milliseconds it names", async () => {
  const source = [
    "export function demo(): string {",
    '  const stamp = Date.parse("2026-11-06T03:21:45.123Z");',
    '  const plain = Date.parse("1970-01-01");',
    '  const offset = Date.parse("2026-11-06T05:00:00+01:30");',
    "  return `${stamp} ${plain} ${offset}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1793935305123 0 1793935800000", `the ${backend} backend parses what the language parses`);
  }
});

test("a date is the clock, and its stamp is the ISO text", async () => {
  // The clock is the host's, and the stamp is UTC to the millisecond. The
  // millisecond itself differs between two reads, so the shape is what both
  // programs write: its length and the characters that place it.
  const source = [
    "export function demo(): string {",
    "  const stamp = new Date().toISOString();",
    "  const time = new Date().getTime();",
    "  return `${stamp.length} ${stamp.startsWith(`20`)} ${stamp.indexOf(`T`)} ${stamp.endsWith(`Z`)} ${time > 1000000000000 ? `late` : `early`} ${Date.now() > 0 ? `clock` : `none`}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "24 true 10 true late clock", `the ${backend} backend stamps the clock`);
  }
});

test("a text decoder reads the bytes of a utf8 text", async () => {
  const source = [
    "export function demo(): string {",
    "  const decoder = new TextDecoder();",
    "  const first = decoder.decode(new Uint8Array([104, 105]));",
    "  const second = new TextDecoder().decode(new Uint8Array([33]));",
    "  return first + second;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "hi!", `the ${backend} backend reads the bytes as text`);
  }
});

test("subarray is a window of the block it was taken of", async () => {
  // No bytes are copied: the window is the block moved by the offset, and it
  // is as long as the source wrote of it.
  const source = [
    "export function demo(): number {",
    "  const bytes = new Uint8Array([1, 2, 3, 4, 5]);",
    "  const part = bytes.subarray(1, 4);",
    "  let total = 0;",
    "  for (const one of part) total += one;",
    "  const tail = bytes.subarray(3);",
    "  return total * 1000 + part.length * 100 + part[2] * 10 + tail.length;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), String(9 * 1000 + 3 * 100 + 4 * 10 + 2), `the ${backend} backend views the block it was taken of`);
  }
});

test("a conditional spread leaves the field the zero of its type", async () => {
  // `...(yes ? { flag: true } : {})` writes a truth only when `yes` holds. A
  // record's field exists either way, so the arm that writes nothing leaves it
  // at the zero of a truth, which is what a test of it reads.
  const source = [
    "interface Options { flag?: boolean; depth?: number }",
    "function read(yes: boolean, depth: number | undefined): string {",
    "  const options: Options = {",
    "    ...(yes ? { flag: true } : {}),",
    "    ...(depth === undefined ? {} : { depth }),",
    "  };",
    "  return `${options.flag ? `yes` : `no`} ${options.depth === 0 ? `zero` : `other`}`;",
    "}",
    "console.log(read(true, undefined));",
    "console.log(read(false, 0));",
    "console.log(read(false, 2));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    // A number this compiler holds has no absent value: the arm that writes
    // nothing leaves the field at the zero of its type. The source under Node
    // reads the missing property as undefined, so the program is checked
    // against the model the compiler states rather than against Node here.
    const { binary } = await build(source, backend, {}, false, false);
    const delivered = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(delivered.code, 0, `the ${backend} backend exits cleanly: ${delivered.stderr}`);
    assert.equal(delivered.stdout.trim().split("\n").join("|"), "yes zero|no zero|no other", `the ${backend} backend writes the zero it left out`);
  }
});

test("a conditional spread leaves a text and a list absent, not empty", async () => {
  // An optional text or list the spread does not write is `undefined`, not the
  // empty text or the empty list: a read that asks which one it is has to see
  // the absence the source wrote.
  const source = [
    "interface Options { label?: string; items?: number[] }",
    "function read(yes: boolean): string {",
    "  const options: Options = {",
    "    ...(yes ? { label: `x` } : {}),",
    "    ...(yes ? { items: [1, 2] } : {}),",
    "  };",
    "  const label = options.label === undefined ? `none` : options.label;",
    "  const items = options.items === undefined ? `none` : String(options.items.length);",
    "  return `${label} ${items}`;",
    "}",
    "console.log(read(false));",
    "console.log(read(true));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim().split("\n").join("|"), "none none|x 2", `the ${backend} backend leaves an unwritten text and list absent`);
  }
});

test("a map of lists holds each list whole, with its length", async () => {
  // A dictionary entry is one double, and a list is a block and a length: the
  // list is copied into a block the runtime laid out, whose header says how
  // many bytes it holds, so the pointer alone is the list a key answers.
  const source = [
    "export function demo(): number {",
    "  const lists = new Map<string, number[]>();",
    "  lists.set(`a`, [1, 2]);",
    "  lists.set(`b`, []);",
    "  const held = lists.get(`a`);",
    "  let total = 0;",
    "  if (held !== undefined) {",
    "    for (const one of held) total += one;",
    "    held.push(3);",
    "    lists.set(`a`, held);",
    "  }",
    "  const empty = lists.get(`b`);",
    "  let emptyCount = -1;",
    "  if (empty !== undefined) emptyCount = empty.length;",
    "  const grown = lists.get(`a`);",
    "  const grownCount = grown === undefined ? -1 : grown.length;",
    "  lists.delete(`a`);",
    "  const numbered = new Map<number, number[]>();",
    "  numbered.set(7, [4, 5]);",
    "  const seven = numbered.get(7);",
    "  const sevenCount = seven === undefined ? -1 : seven.length;",
    "  return total * 1000 + emptyCount * 100 + grownCount * 10 + (lists.has(`a`) ? 1 : 0) + sevenCount * 10000;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), String(2 * 10000 + 3 * 1000 + 0 * 100 + 3 * 10 + 0), `the ${backend} backend holds a list in a map`);
  }
});

test("a field of an unshaped reference is read by name", async () => {
  // Two layouts hold `value` at different offsets. A cast to one cannot give a
  // read through an unshaped reference a static offset: the record carries its
  // own layout, so the field is read by name from the descriptor.
  const source = [
    "interface A { pad: number; value: number }",
    "interface B { value: number }",
    "export function demo(): number {",
    "  const b: B = { value: 7 };",
    "  const a = b as unknown as A;",
    "  return a.value;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend reads a field by name`);
  }
});

test("an optional field a record does not have is absent, not a fault", async () => {
  // A cast to an optional field asks about a name the value's own layout may
  // not hold. The read answers the absence the source tests, the same way a
  // plain object's missing property does. A JSON writer asks a record whether
  // it has a toJSON method this way, and a record without one is no fault.
  const source = [
    "function read(value: unknown): string {",
    "  if (typeof value === `object` && value !== null) {",
    "    const extra = (value as { missing?: unknown }).missing;",
    "    return typeof extra === `function` ? `function` : `none`;",
    "  }",
    "  return `none`;",
    "}",
    "console.log(read({ present: 1 }));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend, false);
    assert.equal(output.trim(), "none", `the ${backend} backend reads a field the record does not have as absent`);
  }
});

test("a field of an unshaped reference is written by name", async () => {
  // Two layouts hold each field at a different offset, so the write has no
  // static offset to store at. The record's descriptor names the field and its
  // kind, and the runtime stores the text, the number and the reference as the
  // kinds they are rather than as the bits of a handle.
  const source = [
    "class Inner { value: number = 1; }",
    "class First { name: string = `a`; score: number = 1; child: Inner = new Inner(); }",
    "class Second { pad: number = 0; name: string = `b`; score: number = 2; child: Inner = new Inner(); }",
    "function writeText(o: any, text: string): void { o.name = text; }",
    "function writeScore(o: any, score: number): void { o.score = score; }",
    "function writeChild(o: any, child: Inner): void { o.child = child; }",
    "function read(o: any): string { return o.name + `:` + String(o.score) + `:` + String(o.child.value); }",
    "export function demo(): string {",
    "  const first: any = new First();",
    "  const second: any = new Second();",
    "  const shared = new Inner();",
    "  shared.value = 9;",
    "  writeText(first, `hello`);",
    "  writeText(second, `world`);",
    "  writeScore(first, 7);",
    "  writeScore(second, 8);",
    "  writeChild(first, shared);",
    "  writeChild(second, shared);",
    "  return read(first) + ` ` + read(second);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "hello:7:9 world:8:9", `the ${backend} backend writes a field by name`);
  }
});

test("a generator answers the list its yields write", async () => {
  // A generator is read as the list it yields: one `yield` writes an element,
  // `yield*` writes every element the delegated list holds, and the caller
  // walks that list with for..of.
  const source = [
    "export function demo(): string {",
    "  const parts: string[] = [];",
    "  for (const part of chunks()) parts.push(part);",
    '  return parts.join(",");',
    "}",
    "function* chunks(): Generator<string> {",
    '  yield "a";',
    "  yield* more();",
    '  yield "d";',
    "}",
    "function* more(): Generator<string> {",
    '  yield "b";',
    '  yield "c";',
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a,b,c,d", `the ${backend} backend walks a generator's list`);
  }
});

test("a map with reference keys holds each list whole", async () => {
  // A weak map in the compiler's own sources is keyed by an object and holds a
  // list of names. The reference key is the address the handle carries, and the
  // list is a block the runtime copied, so the dictionary needs a get and a
  // set for a block under a reference key.
  const source = [
    "export function demo(): number {",
    "  const key = { name: `a` };",
    "  const lists = new Map<object, number[]>();",
    "  lists.set(key, [1, 2]);",
    "  const held = lists.get(key);",
    "  return held === undefined ? -1 : held.length;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2", `the ${backend} backend holds a list under a reference key`);
  }
});

test("Object.is compares two numbers by the bits they are held as", async () => {
  // `Object.is` is the same-value question: a NaN is the same as itself, and
  // `-0` is not `0`, which `===` answers the other way round for both. A text
  // is compared by what it says.
  const source = [
    "export function demo(): string {",
    "  const zero = 0;",
    "  const nan = 0 / zero;",
    "  return `${Object.is(zero, -0)} ${Object.is(nan, nan)} ${Object.is(2, 2)} ${Object.is(`ab`, `ab`)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "false true true true", `the ${backend} backend compares two numbers by their bits`);
  }
});

test("a text repeated is the text appended that many times", async () => {
  // `text.repeat(n)` is a function of the file that appends the text to an
  // answer of its own, with the count floored the way the language floors it.
  const source = [
    "export function demo(): string {",
    "  const dash = `-`.repeat(3);",
    "  const pad = ` `.repeat(2.7);",
    "  const none = `x`.repeat(0);",
    "  return `${dash}|${pad}|${none}|`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "---|  ||", `the ${backend} backend repeats the text`);
  }
});

test("an arrow takes the rest of a call's arguments as one list", async () => {
  // `(...taken: string[]) => ...` is called with as many arguments as the call
  // writes; the lifted function's parameter is the list they are packed into.
  const source = [
    "export function demo(): string {",
    "  let count = 0;",
    "  let last = ``;",
    "  const take = (...taken: string[]): void => {",
    "    for (let i = 0; i < taken.length; i += 1) { count += 1; last = taken[i]; }",
    "  };",
    "  take(`a`, `b`);",
    "  take(`c`);",
    "  take();",
    "  return `${count} ${last}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "3 c", `the ${backend} backend packs the rest`);
  }
});

test("an optional chain on a call reads the call once", async () => {
  // `make()?.value` is read by the condition and by the branch, so the call is
  // written into a name first: a call read twice would allocate twice and
  // answer a different object each time.
  const source = [
    "class Box { value: number; constructor(value: number) { this.value = value; } }",
    "class Maker {",
    "  made: number;",
    "  constructor() { this.made = 0; }",
    "  next(): Box { this.made += 1; return new Box(this.made); }",
    "}",
    "export function demo(): string {",
    "  const maker = new Maker();",
    "  const first = maker.next()?.value ?? 0;",
    "  const second = maker.next()?.value ?? 0;",
    "  return `${first} ${second} ${maker.made}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1 2 2", `the ${backend} backend reads the call once`);
  }
});

test("two calls written the same way are two calls", async () => {
  // Inlining writes a body per call, and two calls written the same way are the
  // same value: a rewrite that replaced every equal call wrote one body and
  // answered with its result twice, so the callee ran once where the source ran
  // it twice and the second answer was the first one.
  const source = [
    "class Counter {",
    "  builds: number;",
    "  constructor() { this.builds = 0; }",
    "  next(): string { this.builds += 1; return `n${this.builds}`; }",
    "}",
    "export function demo(): string {",
    "  const counter = new Counter();",
    "  const two = `${counter.next()}-${counter.next()}`;",
    "  return `${two} ${counter.builds}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "n1-n2 2", `the ${backend} backend runs both calls`);
  }
});

test("a function writes a field and a list of the object it was handed", async () => {
  // An object travels as the double the ABI carries, and a field of it is
  // reached through a pointer. The store cast the double straight to a pointer,
  // which C refuses to compile: the cast has to go through an integer wide
  // enough to hold an address, as the field read already did.
  const source = [
    "interface Inner { list: number[]; count: number }",
    "function addOne(inner: Inner, n: number): void {",
    "  inner.list.push(n);",
    "  inner.count = inner.count + 1;",
    "}",
    "export function demo(): string {",
    "  const inner: Inner = { list: [], count: 0 };",
    "  addOne(inner, 1);",
    "  addOne(inner, 2);",
    "  return `${inner.list.length} ${inner.list[1]} ${inner.count}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2 2 2", `the ${backend} backend writes the field`);
  }
});

test("a list behind more than one field takes a push", async () => {
  // `o.inner.list.push(x)`: the owner is a reference, so it is read into a name
  // of the statement's own and the push is written through that name. A place
  // one field deep was the only one the append knew, so the deeper one was a
  // method of nothing.
  const output = await agreesWithNode([
    "interface Inner { list: number[] }",
    "interface Outer { inner: Inner }",
    "function make(): Outer {",
    "  const inner: Inner = { list: [] };",
    "  return { inner };",
    "}",
    "export function demo(): string {",
    "  const o = make();",
    "  o.inner.list.push(3);",
    "  o.inner.list.push(4);",
    "  return `${o.inner.list.length} ${o.inner.list[0] + o.inner.list[1]}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2 7");
});

test("a collection is keyed by a number", async () => {
  // A key is a text, a reference or a number: a number reaches the runtime as
  // the number it is, and the runtime keeps the key as the bits of its double,
  // so two writes of one number are one entry and `-0` is the zero it is.
  const source = [
    "export function demo(): string {",
    "  const seen = new Set<number>();",
    "  seen.add(4);",
    "  seen.add(9);",
    "  seen.add(4);",
    "  let walk = 0;",
    "  for (const value of seen) walk += value;",
    "  const words = new Map<number, string>();",
    "  words.set(1, `a`);",
    "  words.set(2, `b`);",
    "  words.set(-0, `zero`);",
    "  words.set(0, `still zero`);",
    "  const held = words.has(2) ? words.get(2) : `none`;",
    "  const missing = words.has(3) ? `held` : `none`;",
    "  seen.delete(9);",
    "  const after = seen.has(9) ? `held` : `none`;",
    "  return `${walk} ${held} ${missing} ${after} ${words.get(0)} ${seen.size}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "13 b none none still zero 1", `the ${backend} backend keys by a number`);
  }
});

test("an entry a map does not hold is absent, and `?.` reads nothing", async () => {
  // `m.get(k)` asks the dictionary whether it holds the key and reads it only
  // where it does. The answer for a key it does not hold is the zero of the
  // value's own representation: the null reference for a reference, which is
  // what `?.` tests and what `??` replaces. A number written there instead is
  // boxed into a handle, and reading a field of the box reads the runtime's
  // table as an object.
  const source = [
    "interface Info { name: string }",
    "export function demo(): string {",
    "  const m = new Map<string, Info>();",
    "  m.set(`a`, { name: `A` });",
    "  const present = m.get(`a`)?.name ?? `none`;",
    "  const missing = m.get(`zz`)?.name ?? `none`;",
    "  let n = 0;",
    "  if (m.get(`a`)?.name.length > 0) n += 1;",
    "  if (m.get(`zz`)?.name.length > 0) n += 10;",
    "  return `${present} ${missing} ${n}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "A none 1", `the ${backend} backend reads an absent entry as absent`);
  }
});

test("an arrow that calls itself may capture a value of the function around it", async () => {
  // The values the arrow captured are leading parameters of the function it was
  // lifted to, and the call its own body writes was read before they were
  // known: each call the body writes of itself hands them over once they are.
  const output = await agreesWithNode([
    "export function demo(): string {",
    "  const step = 2;",
    "  const sum = (n: number): number => n <= 0 ? 0 : n * step + sum(n - 1);",
    "  return `${sum(3)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12");
});

test("an arrow that calls itself is a function of the file", async () => {
  // The arrow is read before the declaration binds it, so the call it writes of
  // its own name is read as a call of the function it lifts to. A compiler
  // whose passes walk a tree with an arrow is the program the self-build is.
  const output = await agreesWithNode([
    "interface Node { name: string; children: Node[] }",
    "export function demo(): string {",
    "  const count = (one: Node): number => {",
    "    let total = 1;",
    "    for (const child of one.children) total += count(child);",
    "    return total;",
    "  };",
    "  const fact = (n: number): number => n <= 1 ? 1 : n * fact(n - 1);",
    "  const tree: Node = { name: `a`, children: [] };",
    "  return `${count(tree)} ${fact(5)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1 120");
});

test("`Object.create(null)` is an empty record that is filled by key", async () => {
  const output = await agreesWithNode([
    "export function demo(): string {",
    "  const record = Object.create(null) as Record<string, number>;",
    "  record[`a`] = 1;",
    "  record[`b`] = 2;",
    "  let total = 0;",
    "  for (const [name, value] of Object.entries(record)) total += value;",
    "  return `${total}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3");
});

test("a number written as text outlives the function that wrote it", async () => {
  // The text of a number is written into a buffer the function owns, and a text
  // a function answers is read after it has returned — so the answer is copied
  // into the managed heap before the frame it was written in is gone. Without
  // that, `return String(7)` answered a pointer into a dead frame and the
  // caller's next call wrote over it: the C backend printed the byte the next
  // frame happened to leave there.
  const files = {
    "lib.ts": [
      "export function label(): string {",
      "  return String(7);",
      "}",
      "export function unlabel(): string {",
      "  return `${9}`;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { label, unlabel } from "./lib.ts";',
      "console.log(label());",
      "console.log(label() + `!`);",
      "console.log(unlabel() + label());",
      "",
    ].join("\n"),
  };
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(files["main.ts"] as string, { "lib.ts": files["lib.ts"] as string }, backend);
    assert.equal(output.trim(), "7\n7!\n97", `the ${backend} backend keeps the text it answered`);
  }
});

test("the entries of a record are walked and copied", async () => {
  // `Object.entries(record)` names the entries of a dictionary. A loop that
  // takes the two parts of one entry reads them straight out of it, and a
  // `new Map(...)` built from the entries copies them — the record is walked by
  // position rather than held as a list of pairs, which the value model has not.
  const output = await agreesWithNode([
    "export function counting(): string {",
    "  const record: Record<string, number> = { a: 1, b: 2 };",
    "  let total = 0;",
    "  for (const [name, value] of Object.entries(record)) total += value;",
    "  return String(total);",
    "}",
    "export function copying(): string {",
    "  const record: Record<string, number> = { a: 1, b: 2 };",
    "  const copy = new Map(Object.entries(record));",
    "  let n = 0;",
    "  if (copy.has(`a`)) n += 1;",
    "  n += copy.get(`b`);",
    "  return String(n);",
    "}",
    "console.log(counting(), copying());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3 3");
});

test("a guard that asks a text something survives a call into the runtime", async () => {
  // The machine backend keeps a value alive across a call in `xmm6` to `xmm15`,
  // and this target is System V AMD64, where no vector register is preserved by
  // a call: the C runtime is built to that convention and writes them. A guard
  // that asks a text something makes that call, so the two guards here are the
  // shape that answered `NaN` for `n` before the registers were written down
  // around a call that leaves the object.
  const output = await agreesWithNode([
    "export function demo(): string {",
    "  const text = `xxabyy`;",
    "  let n = 0;",
    "  if (text.includes(`xx`)) n += 1;",
    "  if (text.indexOf(`ab`) === 2) n += 10;",
    "  if (text.slice(0, 2) === `xx`) n += 100;",
    "  if (text.endsWith(`yy`)) n += 1000;",
    "  if (text.startsWith(`xx`)) n += 10000;",
    "  return String(n);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "11111");
});

test("startsWith reads the field the text holds from a position", async () => {
  // `text.startsWith(needle, at)` is the field the text holds from `at`: the
  // slice that runs as far as the needle is long, compared with the needle.
  // One argument is the field the text holds from the beginning.
  const output = await agreesWithNode([
    "export function demo(): string {",
    "  const text = `xxabyy`;",
    "  let n = 0;",
    "  if (text.startsWith(`ab`, 2)) n += 1;",
    "  if (text.startsWith(`ab`, 0)) n += 10;",
    "  if (text.startsWith(``, 3)) n += 100;",
    "  if (text.startsWith(`y`, 20)) n += 1000;",
    "  if (text.startsWith(`xx`)) n += 10000;",
    "  return String(n);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10101");
});

test("a method on a field of an imported type waits for the link", async () => {
  // A local interface may write a field at a type another module declares, and
  // the first read does not hold that declaration: what the field holds is the
  // link's to say. A method written on the field's field is not refused there,
  // and the read that follows the link reads it against the declaration.
  const output = await agreesWithNode(
    [
      'import { demo } from "./holder.ts";',
      "console.log(demo());",
      "",
    ].join("\n"),
    {
      "names.ts": "export interface Analysis {\n  imports: string[];\n}\n",
      "holder.ts": [
        'import { type Analysis } from "./names.ts";',
        "export interface Holder { analysis: Analysis }",
        "export function read(record: Holder): string {",
        "  return record.analysis.imports.map((one) => one.toUpperCase()).join(`,`);",
        "}",
        "export function demo(): string {",
        "  return read({ analysis: { imports: [`a`, `b`] } });",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "A,B");
});

test("Array.isArray asks whether a value is a list", async () => {
  // A list the read holds is one where it is read; a value the read does not
  // type — the parameter of a function that takes anything — is asked of the
  // runtime, which carries the kind a value was registered as.
  const output = await agreesWithNode(
    [
      'import { demo } from "./lib.ts";',
      "console.log(demo());",
      "",
    ].join("\n"),
    {
      "lib.ts": [
        "export function tag(value: unknown): string {",
        "  if (Array.isArray(value)) return `list`;",
        "  if (typeof value === `number`) return `number`;",
        "  if (typeof value === `string`) return `text`;",
        "  return `other`;",
        "}",
        "export function demo(): string {",
        "  const list: number[] = [1, 2];",
        "  return tag(list) + ` ` + tag(7) + ` ` + tag(`x`);",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "list number text");
});

test("a field of a field a call answered is written through a name", async () => {
  // The IR writes one field of one name, and the value the field belongs to may
  // be the answer of a call: `this.frame().block.terminator = value` reads the
  // block once and writes into it, and the object is a reference, so the write
  // is the one the source named.
  const output = await agreesWithNode([
    "class Block {",
    "  terminator: number;",
    "  constructor() { this.terminator = 0; }",
    "}",
    "class Frame {",
    "  block: Block;",
    "  constructor() { this.block = new Block(); }",
    "}",
    "class Builder {",
    "  held: Frame;",
    "  constructor() { this.held = new Frame(); }",
    "  frame(): Frame { return this.held; }",
    "  mark(value: number): number {",
    "    this.frame().block.terminator = value;",
    "    return this.frame().block.terminator;",
    "  }",
    "  count(): number {",
    "    this.frame().block.terminator += 5;",
    "    return this.frame().block.terminator;",
    "  }",
    "}",
    "const builder = new Builder();",
    "console.log(builder.mark(7), builder.count());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7 12");
});

test("a brace written inside a text is not a brace of the module", async () => {
  // A string token's text is what the string holds, so a scan that asks a
  // token for its text alone reads `"}"` as a brace of the file: the depth of
  // the body around it never returns to zero, and every top-level constant
  // written after it is taken for a body's own name.
  const output = await agreesWithNode(
    [
      'import { read } from "./lib.ts";',
      "console.log(read());",
      "",
    ].join("\n"),
    {
      "lib.ts": [
        'export function brace(): string { return "}"; }',
        'const PREFIX: string = "ab";',
        "export function read(): string { return PREFIX + brace(); }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "ab}");
});

test("`in` asks whether a written record has a key", async () => {
  // A record the file writes out has the keys the source wrote, so the question
  // is the chain of comparisons those keys are — the same reading a written
  // set's membership gets. A key nothing wrote is the fallback, which is false.
  const output = await agreesWithNode(
    [
      'import { has } from "./lib.ts";',
      "console.log(has(`a`), has(`z`), has(`b`));",
      "",
    ].join("\n"),
    {
      "lib.ts": [
        "const TABLE: Record<string, string> = { a: `x`, b: `y` };",
        "export function has(key: string): boolean { return key in TABLE; }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "true false true");
});

test("a written set answers a membership of a text method's answer", async () => {
  // The membership is the comparisons the written keys are, and each one reads
  // the value it was handed. A text's own method names the same text however
  // often it is asked, so `WORDS.has(text.trim())` reads it once per key
  // without the source writing the answer into a name first.
  const output = await agreesWithNode(
    [
      'import { isWord } from "./lib.ts";',
      "console.log(isWord(`  return  `), isWord(`  iffy  `));",
      "",
    ].join("\n"),
    {
      "lib.ts": [
        "const WORDS: ReadonlySet<string> = new Set([`return`, `if`]);",
        "export function isWord(text: string): boolean { return WORDS.has(text.trim()); }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "true false");
});

test("a set written at the top of a module answers its membership", async () => {
  // The keys are written down, so the membership is the comparisons it means
  // and no dictionary is allocated: a function of the module reads the name
  // without the module being a program that holds it.
  const output = await agreesWithNode(
    [
      'import { score, allowed } from "./lib.ts";',
      "console.log(score(`a`) + score(`b`) + score(`c`) + allowed());",
      "",
    ].join("\n"),
    {
      "lib.ts": [
        'const ALLOWED: ReadonlySet<string> = new Set(["a", "c"]);',
        "export function score(x: string): number {",
        "  return ALLOWED.has(x) ? 10 : 0;",
        "}",
        "export function allowed(): number { return ALLOWED.size; }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "22");
});

test("a map written at the top of a module answers the value of a key", async () => {
  const output = await agreesWithNode(
    [
      'import { weigh, counted } from "./lib.ts";',
      "console.log(weigh(`a`) + weigh(`b`) + counted());",
      "",
    ].join("\n"),
    {
      "lib.ts": [
        'const WEIGHT = new Map([["a", 2], ["b", 5]]);',
        "export function weigh(x: string): number {",
        "  return WEIGHT.get(x);",
        "}",
        "export function counted(): number { return WEIGHT.size; }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "9");
});

test("an object spread of a constant object is the fields it wrote", async () => {
  const output = await agreesWithNode([
    "const BASE = { a: 1, b: 2 };",
    "export function total(): number {",
    "  const all = { ...BASE, c: 3 };",
    "  return all.a + all.b + all.c;",
    "}",
    "console.log(total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("the names and values of a constant object are arrays", async () => {
  const output = await agreesWithNode([
    "const TABLE = { a: 1, b: 2 };",
    "export function total(): number {",
    "  const names = Object.keys(TABLE);",
    "  const values = Object.values(TABLE);",
    "  return names.length + values[0] + values[1];",
    "}",
    "console.log(total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "5");
});

test("a for-of walks a list written where the loop names it", async () => {
  // The loop names the array it walks, because it reads the length before the
  // first element and again between elements. A list written where the name
  // goes is read once into a name of the loop's own before it starts.
  const output = await agreesWithNode([
    "function total(): number {",
    "  let sum = 0;",
    "  for (const x of [1, 2, 3]) sum += x;",
    "  return sum;",
    "}",
    "console.log(total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("a parameter written as a pattern binds the names it writes", async () => {
  // `{ a, b: c }` and `[a, b]` name no value of their own: the value is the one
  // the caller hands over, and each name is a declaration read out of it.
  const output = await agreesWithNode([
    "function sum({ a, b: c }: { a: number; b: number }): number {",
    "  return a + c;",
    "}",
    "function pair([a, b]: number[]): number {",
    "  return a * b;",
    "}",
    "console.log(sum({ a: 1, b: 2 }), pair([3, 4]));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3 12");
});

test("an arrow function's parameter may be written as a pattern", async () => {
  const output = await agreesWithNode([
    "function total(): number {",
    "  const add = ([a]: number[]) => a;",
    "  const row: number[] = [7, 8];",
    "  return add(row);",
    "}",
    "console.log(total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7");
});

test("a list may end with a comma, as may a list of parameters", async () => {
  const output = await agreesWithNode([
    "function add(a: number, b: number,): number {",
    "  return a + b;",
    "}",
    "console.log(add(1, 2,));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3");
});

test("a for-of names the parts of the element it walks", async () => {
  // `for (const [a, b] of rows)` binds the parts of one element rather than the
  // element: the loop walks a name of its own and each name is read out of it.
  const output = await agreesWithNode([
    "function total(): number {",
    "  const rows: number[][] = [[1, 2], [3, 4]];",
    "  let sum = 0;",
    "  for (const [a, b] of rows) sum += a + b;",
    "  return sum;",
    "}",
    "console.log(total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("a for loop with no condition runs until its body breaks", async () => {
  // `for (;;)` names no index and states no condition, so it is the loop whose
  // only way out is the break its body writes.
  const output = await agreesWithNode([
    "function firstPowerOfTwo(n: number): number {",
    "  let value = 1;",
    "  for (;;) {",
    "    if (value >= n) break;",
    "    value *= 2;",
    "  }",
    "  return value;",
    "}",
    "console.log(firstPowerOfTwo(10));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "16");
});

test("a getter is a method a member read calls", async () => {
  // `get double()` is a body with no parameters whose name is read as a member:
  // the read is the call, and a getter may read another getter.
  const output = await agreesWithNode([
    "class Counter {",
    "  n: number = 3;",
    "  get double(): number { return this.n * 2; }",
    "  get triple(): number { return this.double + this.n; }",
    "  static get zero(): number { return 0; }",
    "}",
    "const counter = new Counter();",
    "console.log(counter.double, counter.triple, Counter.zero);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6 9 0");
});

test("a number may write a separator between its digits", async () => {
  // `600_000` names the value of its digits: the separator is for reading, and
  // the parser writes the digits without it.
  const output = await agreesWithNode([
    "function big(): number { return 600_000; }",
    "function mask(): number { return 0xF_F; }",
    "function tenth(): number { return 1e1_0; }",
    "function wide(): bigint { return 1_000n; }",
    "console.log(big(), mask(), tenth(), wide());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "600000 255 10000000000 1000n");
});

test("a field of a field is written the object the source named", async () => {
  // `outer.inner.value = 10` writes the object `outer.inner` is, and the value
  // before the last field is read once: the write inside the class method and
  // the write outside it are one write of one object.
  const output = await agreesWithNode([
    "class Inner {",
    "  value: number;",
    "  constructor(value: number) { this.value = value; }",
    "}",
    "class Outer {",
    "  inner: Inner;",
    "  constructor(inner: Inner) { this.inner = inner; }",
    "  bump(): number { this.inner.value = this.inner.value + 1; return this.inner.value; }",
    "}",
    "function g(): number {",
    "  const outer = new Outer(new Inner(1));",
    "  outer.inner.value = 10;",
    "  return outer.bump() + outer.inner.value;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"), {}, "machine", true, false);
  assert.equal(output.trim(), "22");
});

test("a number written in binary or octal is the value it names", async () => {
  // The bit fields an encoder is written with are binary, and the value is the
  // one the digits name: `0b101` is five and `0o17` is fifteen, whether the
  // language writes the number in base two, base eight or base sixteen.
  const output = await agreesWithNode([
    "function bits(): number { return 0b00010; }",
    "function fields(): number { return (1 ? 0b1000 : 0) | (0 ? 0b100 : 0) | 0b10 | 0b1; }",
    "function octal(): number { return 0o17; }",
    "function wide(): bigint { return 0b1111_0000n; }",
    "console.log(bits(), fields(), octal(), wide());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2 11 15 240n");
});

test("a block written as a statement is the statements it holds", async () => {
  // A nested block is a scope of the source, not a construct the program runs:
  // the body it belongs to holds its statements in order. A switch case may
  // write its statements in a block the same way.
  const output = await agreesWithNode([
    "function pick(n: number): number {",
    "  switch (n) {",
    "    case 1: {",
    "      const base = 10;",
    "      return base + 2;",
    "    }",
    "    default: {",
    "      return 0;",
    "    }",
    "  }",
    "}",
    "function scoped(n: number): number {",
    "  {",
    "    const twice = n * 2;",
    "    return twice;",
    "  }",
    "}",
    "console.log(pick(1), pick(2), scoped(5));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12 0 10");
});

test("a type-only declaration is not a value the program carries", async () => {
  // An interface, a type alias, an `as` and a generic parameter say what the
  // values are, not what they compute, so the program is the one without them.
  const output = await agreesWithNode([
    "type Pair<T> = { a: T; b: T };",
    "interface Shape { width: number }",
    "function first(x: number): number {",
    "  const p = { a: x, b: 1 } as Pair<number>;",
    "  return p.a!;",
    "}",
    "console.log(first(5));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "5");
});

test("a bare return leaves a function that returns nothing", async () => {
  // `return;` ends a void function where it is written, and the statements
  // after it in the same arm do not run.
  const output = await agreesWithNode([
    "function show(x: number): void {",
    "  if (x < 0) return;",
    "  console.log(x);",
    "}",
    "show(-1);",
    "show(2);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2");
});

test("an optional element is read once and holds the element's type", async () => {
  // The value before `?.` is the condition and the value inside the branch, so
  // a position it computes is written into a name first rather than computed
  // twice. A chain that answers a number is the number beside the absence of
  // one, not a dynamic value beside it: a choice of a number and `NULL` is not
  // a conditional expression, and every backend refused it.
  const output = await agreesWithNode(
    ["import { report } from `./optional.ts`;", "report();", ""].join("\n").replace(/`/g, '"'),
    {
      "optional.ts": [
        "export function has(names: string[], at: number): number {",
        "  return names[at + 1]?.length ? 1 : 0;",
        "}",
        "export function report(): void {",
        "  const names = [`a`, `bb`];",
        "  console.log(has(names, 0));",
        "  console.log(has(names, 5));",
        "  console.log(has(names, 1));",
        "}",
        "",
      ].join("\n").replace(/`/g, '"'),
    },
  );
  assert.equal(output.trim(), "1\n0\n0");
});

test("JSON.stringify reads a dynamic handle through the text wrapper on both backends", async () => {
  const source = [
    "export function demo(): string {",
    "  return JSON.stringify(JSON.parse(`{\"a\":1}`));",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), '{"a":1}', `the ${backend} backend stringifies a dynamic value`);
  }
});

test("JSON writes a value as the text it is", async () => {
  // `JSON.stringify` is a text in the language: a map key, a template and a
  // concatenation all read it as one. A list and an object written where the
  // call is are the text their values spell, so a list may hold a text and a
  // number in the same call and needs no dynamic array.
  const files = {
    "json.ts": [
      "export function number(x: number): string { return JSON.stringify(x); }",
      "export function text(x: string): string { return JSON.stringify(x); }",
      "export function list(name: string, at: number): string { return JSON.stringify([name, at]); }",
      "export function shape(): string { return JSON.stringify({ a: 1, b: `two` }); }",
      "export function both(x: string): string { return JSON.stringify(JSON.parse(x)); }",
      "export function keyed(): number {",
      "  const seen = new Map<string, number>();",
      "  seen.set(JSON.stringify([`k`, 1]), 7);",
      "  return seen.get(JSON.stringify([`k`, 1]));",
      "}",
      "",
    ].join("\n"),
  };
  const source = [
    'import { number, text, list, shape, both, keyed } from "./json.ts";',
    "console.log(number(42));",
    'console.log(text("hi"));',
    'console.log(list("a", 2));',
    "console.log(shape());",
    'console.log(both("[1,2,3]"));',
    'console.log(both("{\\"a\\":1}"));',
    "console.log(keyed());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, files);
  assert.equal(
    output.trim(),
    ['42', '"hi"', '["a",2]', '{"a":1,"b":"two"}', "[1,2,3]", '{"a":1}', "7"].join("\n"),
  );
  // The C backend reads the same IR, so the same program lands on the same
  // text there too.
  const { directory, binary } = await build(source, "c", files);
  const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout, original.stdout);
});

test("JSON stringifies a shaped record held in a local", async () => {
  const source = [
    "interface Data { n: number }",
    "export function demo(): string {",
    "  const data: Data = { n: 7 };",
    "  return JSON.stringify(data);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), '{"n":7}', `the ${backend} backend serializes the record layout`);
  }
});

test("JSON serializes a typed-array view at the exact view length", async () => {
  // A subarray borrows the base block, so the runtime must count the view's own
  // elements rather than the whole block behind it.
  const source = [
    "interface Data { bytes: number[] }",
    "export function demo(): string {",
    "  const bytes = new Float64Array([1, 2, 3, 4, 5]);",
    "  const data: Data = { bytes: Array.from(bytes.subarray(1, 3)) };",
    "  return JSON.stringify(data);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), '{"bytes":[2,3]}');
});

test("JSON stringifies an awaited shaped record", async () => {
  const source = [
    "async function make(): Promise<{ n: number }> { return { n: 7 }; }",
    "export async function demo(): Promise<string> {",
    "  const data = await make();",
    "  return JSON.stringify(data);",
    "}",
    "console.log(await demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), '{"n":7}', `the ${backend} backend serializes the awaited record`);
  }
});

test("JSON boxes booleans and null and indents a dynamic parse", async () => {
  const source = [
    "export function demo(): void {",
    "  console.log(JSON.stringify(true));",
    "  console.log(JSON.stringify(null));",
    "  console.log(JSON.stringify(JSON.parse(`{\"a\":1}`), null, 2));",
    "}",
    "demo();",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "machine");
  assert.equal(output.trim(), ['true', 'null', '{\n  "a": 1\n}'].join("\n"));
});

test("a dynamic handle passed at a record type crosses through its pointer", async () => {
  const source = [
    "interface Item { n: number }",
    "function read(item: Item): number { return item.n; }",
    "export function demo(): number {",
    "  const fields = new Map<string, unknown>();",
    "  fields.set(`item`, { n: 7 });",
    "  const item = fields.get(`item`);",
    "  return read(item as Item);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "7", `the ${backend} backend resolves the dynamic record handle`);
  }
});

test("a dynamic array element is read at the type its use declares", async () => {
  const source = [
    "export function demo(): string {",
    "  const values: unknown[] = [`a`, `b`];",
    "  return values[1] ?? `fallback`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "b", `the ${backend} backend unboxes the text element`);
  }
});

test("a text element compound assignment appends instead of adding its pointer", async () => {
  const source = [
    "export function demo(): string {",
    "  const values = [`a`, `b`];",
    "  values[1] += `!`;",
    "  return values[1];",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "b!", `the ${backend} backend appends the text element`);
  }
});

test("a text a method answers is a text", async () => {
  // What a call answers is the callee's to say, and a method is a function the
  // class scan wrote rather than a declaration of the body. Without the type
  // the declaration writes for its result, `this.read().trim()` was a text
  // method written on nothing and was refused.
  const output = await agreesWithNode([
    "class Reader {",
    "  private label: string;",
    "  constructor(label: string) { this.label = label; }",
    "  text(): string { return this.label; }",
    "  static empty(): string { return `  `; }",
    "  get banner(): string { return `[${this.label}]`; }",
    "}",
    "class Trimmed {",
    "  private reader: Reader;",
    "  constructor(reader: Reader) { this.reader = reader; }",
    "  run(): string {",
    "    const first = this.reader.text().trim().toUpperCase();",
    "    const second = Reader.empty().trim();",
    "    const third = this.reader.banner.trim();",
    "    return `${first}:${second.length}:${third}`;",
    "  }",
    "}",
    "console.log(new Trimmed(new Reader(`  hi  `)).run());",
    "",
  ].join("\n"), {}, "c", true, false);
  assert.equal(output.trim(), "HI:0:[  hi  ]");
});

test("a class method may be named with a modifier word", async () => {
  // `declare` is a modifier where a declaration follows it and a member name
  // where a body follows it, and the token after the name is what says which.
  const output = await agreesWithNode([
    "class Counter {",
    "  value: number = 0;",
    "  declare(x: number): number { return x + 1; }",
    "}",
    "console.log(new Counter().declare(1));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2");
});

test("a method named length is the method, not the length of the receiver", async () => {
  // `this.length(1)` is a call of the method the class declares. `.length` is
  // the length of a sequence, and a `(` after it says the name is a method: the
  // length of a sequence is never called.
  const output = await agreesWithNode([
    "class Window {",
    "  width: number;",
    "  constructor(width: number) { this.width = width; }",
    "  length(n: number): number { return this.width + n; }",
    "}",
    "const w = new Window(3);",
    "const xs = new Float64Array(2);",
    "console.log(w.length(4), xs.length);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7 2");
});

test("an arrow function runs as the function its body lifted to", async () => {
  // An arrow is bound to the name it is declared under and called by that name.
  // Its body becomes a function of the file whose leading parameters are the
  // values it captured, so a captured number is the value it held when the call
  // was made.
  const output = await agreesWithNode([
    "function add(x: number): number {",
    "  const plus = (y: number): number => y + x;",
    "  return plus(2) + plus(3);",
    "}",
    "console.log(add(10));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "25");
});

test("an arrow with a block body runs the statements it wrote", async () => {
  const output = await agreesWithNode([
    "function sumTo(n: number): number {",
    "  const sum = (k: number): number => {",
    "    let total = 0;",
    "    for (let i = 0; i < k; i++) total += i;",
    "    return total;",
    "  };",
    "  return sum(n);",
    "}",
    "console.log(sumTo(5));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("an arrow written where it is called runs where it is written", async () => {
  const output = await agreesWithNode([
    "function f(x: number): number {",
    "  return ((a: number): number => a * 3 + x)(2);",
    "}",
    "console.log(f(4));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("an arrow inside an arrow captures the outer arrow's own value", async () => {
  // The inner arrow captures a parameter of the outer one, which is a parameter
  // of the function the outer body lifted to: the capture is read there.
  const output = await agreesWithNode([
    "function f(x: number): number {",
    "  const outer = (a: number): number => {",
    "    const inner = (b: number): number => a + b + x;",
    "    return inner(2);",
    "  };",
    "  return outer(3);",
    "}",
    "console.log(f(10));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "15");
});

test("an arrow captures the element a loop is on, and a buffer it was handed", async () => {
  // A loop's index and a parameter's buffer are values of the function around
  // the arrow, so both are handed to the function it lifted to.
  const output = await agreesWithNode([
    "function walk(a: Float64Array): number {",
    "  let total = 0;",
    "  for (let i = 0; i < a.length; i++) {",
    "    const at = (k: number): number => a[k] + i;",
    "    total += at(i);",
    "  }",
    "  return total;",
    "}",
    "console.log(walk(new Float64Array([1, 2, 3])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "9");
});

test("an arrow reads the buffer length of the text it captured", async () => {
  const output = await agreesWithNode([
    "function size(s: string): number {",
    "  const len = (): number => s.length;",
    "  return len();",
    "}",
    "console.log(size(`hello`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "5");
});

test("an arrow passed as a value is a closure the callee can call", async () => {
  // An arrow read where a value is expected travels as a closure: the values it
  // captured go with it, and a function that only holds a parameter of function
  // type can still call it.
  const output = await agreesWithNode([
    "function apply(f: (x: number) => number, x: number): number {",
    "  return f(x) + f(x + 1);",
    "}",
    "function add(x: number): number {",
    "  const plus = (y: number): number => y + x;",
    "  return apply(plus, 2);",
    "}",
    "console.log(add(10));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "25");
});

test("a zero-argument closure is called without a void parameter", async () => {
  const source = [
    "function invoke(fn: () => void): void { fn(); }",
    "export function demo(): void {",
    "  const run = (): void => { console.log(`called`); };",
    "  invoke(run);",
    "}",
    "demo();",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "called", `the ${backend} backend calls the zero-argument closure`);
  }
});

test("a declared function is a value a collection method can call", async () => {
  // `values.map(label)` names a function of the file rather than an arrow
  // written where the call is. The function is a value: a closure with nothing
  // captured, entered through a function of the file that calls the declaration.
  const output = await agreesWithNode([
    'function label(value: number): string { return `#${value}`; }',
    "function even(value: number): boolean { return value % 2 === 0; }",
    'function withIndex(value: number, index: number): string { return `${index}:${value}`; }',
    "export function render(values: number[]): string {",
    "  const labels = values.map(label).join(\",\");",
    "  const evens = values.filter(even).join(\",\");",
    "  const indexed = values.map(withIndex).join(\",\");",
    "  return [labels, evens, indexed].join(\" | \");",
    "}",
    "console.log(render([1, 2, 3]));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "#1,#2,#3 | 2 | 0:1,1:2,2:3");
});

test("a closure is built where the arrow is written, not where it was declared", async () => {
  // The call site of the arrow by its name is a direct call and needs no
  // closure; the closure is built at the place the value is handed over, which
  // is where the captured values are read.
  const output = await agreesWithNode([
    "function apply(f: (x: number) => number, x: number): number { return f(x); }",
    "function twice(y: number): number { return y * 2; }",
    "function g(a: number): number {",
    "  const inc = (y: number): number => y + a;",
    "  return apply(inc, 3) + inc(4) + twice(inc(5));",
    "}",
    "console.log(g(10));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "57");
});

test("a closure captures a buffer and its length", async () => {
  // A buffer captured by a closure is two values — the block and its length —
  // and both travel with it, so the closure can walk every element of it.
  const output = await agreesWithNode([
    "function apply(f: () => number): number { return f(); }",
    "function g(a: Float64Array, scale: number): number {",
    "  const total = (): number => {",
    "    let sum = 0;",
    "    for (let i = 0; i < a.length; i++) sum += a[i] * scale;",
    "    return sum;",
    "  };",
    "  return apply(total);",
    "}",
    "console.log(g(new Float64Array([1, 2, 3]), 3));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "18");
});

test("a closure that escapes the function that built it still answers", async () => {
  // The captured values travel in the closure itself, so a closure a function
  // answers with is called after the call that built it has returned.
  const output = await agreesWithNode([
    "function apply(f: (x: number) => number, x: number): number { return f(x); }",
    "function make(a: number): (y: number) => number {",
    "  return (b: number): number => a + b;",
    "}",
    "function g(): number {",
    "  const f: (y: number) => number = make(10);",
    "  return apply(f, 5);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "15");
});

test("a closure handed on through another arrow keeps what both captured", async () => {
  // The inner arrow is a closure built inside the outer one, so the value it
  // captured from the function around them both travels through the outer
  // closure as well.
  const output = await agreesWithNode([
    "function apply(f: (x: number) => number, x: number): number { return f(x); }",
    "function g(a: number): number {",
    "  const outer = (b: number): number => {",
    "    return apply((c: number): number => a + b + c, 1);",
    "  };",
    "  return outer(2);",
    "}",
    "console.log(g(10));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "13");
});

test("a regular expression reads, cuts, replaces and walks the texts it matches", async () => {
  // A pattern and its flags are the two texts a variable holds, and the
  // runtime compiles the pair: `test` and `exec` are the expression's own
  // methods, and `replace`, `split`, `matchAll` and `search` are the text's.
  const source = [
    "const ID = /^([A-Za-z_][A-Za-z0-9_]*)/;",
    "function check(s: string): number {",
    "  let n = 0;",
    "  if (ID.test(s)) n += 1;",
    "  const m = ID.exec(s);",
    "  if (m !== null && m[1] === `abc`) n += 10;",
    "  if (/^\\d+$/.test(s)) n += 100;",
    "  return n;",
    "}",
    "function parts(s: string): number { return s.split(/\\s+/).length; }",
    "function swap(s: string): string { return s.replace(/([a-z]+)-([a-z]+)/, `$2 $1`); }",
    "function letters(s: string): number {",
    "  let n = 0;",
    "  for (const match of s.matchAll(/[a-z]+/g)) n += match[0].length;",
    "  return n;",
    "}",
    "function where(s: string): number { return s.search(/[0-9]/); }",
    "function dynamic(s: string): boolean { return new RegExp(`^\\\\d+$`).test(s); }",
    "function insensitive(s: string): boolean { return /^abc$/i.test(s); }",
    "console.log(check(`abc`), check(`123`), parts(`a  b c`), swap(`one-two`), letters(`ab cd e`), where(`ab12`), dynamic(`42`), insensitive(`ABC`));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const { directory, binary } = await build(source, backend);
    const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
    const delivered = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(original.code, 0, original.stderr);
    assert.equal(delivered.code, 0, delivered.stderr);
    assert.equal(delivered.stdout, original.stdout, `the ${backend} build answers what node answers`);
    assert.equal(delivered.stdout.trim(), "11 100 3 two one 5 2 true true");
  }
});

test("destructuring binds each name at the type of the value it reads", async () => {
  // A pattern names parts of a value rather than the value itself: an element
  // is the type the list holds, and a field is the type the object declares.
  // The two names therefore read text methods, whichever way the value was
  // written.
  const output = await agreesWithNode([
    "function second(parts: string[]): string {",
    "  const [, head, argument] = parts;",
    "  return head.trim() + `|` + argument.trim();",
    "}",
    "function both(text: string): string {",
    "  const parts = text.split(/\\s+/);",
    "  const [left, right] = parts;",
    "  return left.trim() + right.trim() + `|` + second(parts);",
    "}",
    "console.log(both(`left   a   b`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "lefta|a|b");
});

test("a match a regular expression answers is read apart by the names the source binds", async () => {
  // `exec` answers the whole match and its groups as a list of texts, so a
  // pattern written over it reads each group at the text type the runtime
  // answers.
  const output = await agreesWithNode([
    "const PAIR = /^(\\w+)=(\\S+)$/;",
    "function read(text: string): string {",
    "  const match = PAIR.exec(text);",
    "  if (match === null) return ``;",
    "  const [, name, value] = match;",
    "  return `${name.trim()}:${value.trim()}`;",
    "}",
    "console.log(read(`who=blaze`), read(`none`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "who:blaze");
});

test("a destructured field is typed by the result an interface declares", async () => {
  // The contract holds an interface as a reference and erases its fields, so
  // the shape the declaration writes is what keeps `left` a text. An object
  // literal is a record the file wrote field by field, and its fields are the
  // same way.
  const output = await agreesWithNode([
    "interface Pair { left: string; right: string }",
    "function pair(): Pair { return { left: ` a `, right: `b` }; }",
    "function read(): string {",
    "  const { left, right } = pair();",
    "  const { text } = { text: ` c ` };",
    "  return left.trim() + right + text.trim();",
    "}",
    "console.log(read());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "abc");
});

test("a class extends Error and super writes its message", async () => {
  // `extends Error` is the one base a compiled class may name: the base holds
  // the message `super(...)` writes, and every such class is an instance of
  // Error. The class's own fields sit beside it in the same layout.
  const output = await agreesWithNode([
    "class Failure extends Error {",
    "  readonly stage: string;",
    "  constructor(stage: string, message: string) { super(message); this.stage = stage; }",
    "  describe(): string { return `${this.stage}: ${this.message}`; }",
    "}",
    "const f = new Failure(`parse`, `bad`);",
    "console.log(f.describe());",
    "console.log(f instanceof Error);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "parse: bad\ntrue");
});

test("a class another module declares is constructed by its name", async () => {
  // The constructor is a function of the module that declared the class, so a
  // call in another module names the same function; the class itself is not in
  // the importing file's table.
  const output = await agreesWithNode(
    [
      'import { Failure } from "./errors.ts";',
      "const f = new Failure(`bad`);",
      "console.log(f.message);",
      "",
    ].join("\n"),
    { "errors.ts": "export class Failure {\n  message: string;\n  constructor(message: string) { this.message = message; }\n}\n" },
  );
  assert.equal(output.trim(), "bad");
});

test("a top-level array of written values is read where a function uses it", async () => {
  // A function is compiled on its own and has no environment to read the
  // file's scope from, so an array the file wrote down — every element a value
  // the compiler can read without running anything — is written into the body
  // where the function uses it, unless a body writes the name.
  const output = await agreesWithNode(
    [
      'import { has, joined, count } from "./names.ts";',
      'console.log(has("ada"));',
      'console.log(has("bob"));',
      "console.log(joined());",
      "console.log(count());",
      "",
    ].join("\n"),
    {
      "names.ts": [
        'const NAMES: readonly string[] = ["ada", "grace"];',
        "export function has(name: string): boolean { return NAMES.includes(name); }",
        'export function joined(): string { return NAMES.join(","); }',
        "export function count(): number { return NAMES.length; }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "true\nfalse\nada,grace\n2");
});

test("typeof reads the type of a member, an element and a call", async () => {
  // A value that is not a name is typed by what it reads: the field an
  // interface declares, the element an array holds, and the result a function
  // answers. `typeof` reads that type instead of asking for a name.
  const output = await agreesWithNode(
    [
      'import { check } from "./typeof.ts";',
      "console.log(check(10, 20, 30));",
      "",
    ].join("\n"),
    {
      "typeof.ts": [
        "interface Named { name: string; count: number }",
        "function total(): number { return 42; }",
        "export function check(a: number, b: number, c: number): number {",
        "  const named: Named = { name: `x`, count: a };",
        "  const xs: string[] = [`a`, `b`];",
        "  let n = 0;",
        '  if (typeof named.name === "string") n += b;',
        '  if (typeof xs[0] === "string") n += c;',
        '  if (typeof total() === "number") n += 1;',
        '  if (typeof named.count === "number") n += 2;',
        '  if (typeof named === "object") n += 4;',
        "  return n;",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "57");
});

test("a short-circuited comparison holds at equality", async () => {
  // The branch on `a && b` asks each arm for its own sense, and the arm that
  // settles the whole reaches the branch directly. Reading the arm that did not
  // settle it through the flags the other comparison left answered `<=` and
  // `===` the wrong way at equality.
  const source = [
    "function classify(n: number): string {",
    "  if (n === n && n < 100) return `below`;",
    "  if (n === n && n === 100) return `equal`;",
    "  return `above`;",
    "}",
    "console.log(classify(100));",
    "console.log(classify(50));",
    "console.log(classify(101));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source);
  assert.equal(output.trim(), "equal\nbelow\nabove");
  // The C backend reads the same IR, so the same program lands on the same
  // text there too.
  const { directory, binary } = await build(source, "c");
  const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout, original.stdout);
});

test("a number question is answered out of the number itself", async () => {
  // `Number.isNaN`, `isFinite`, `isInteger` and `isSafeInteger` are operations
  // the language already has: a value unequal to itself, a difference that is
  // zero, a floor, and the bound the language names.
  const output = await agreesWithNode(
    [
      'import { classify, biggest, smallest } from "./numbers.ts";',
      "console.log(classify(3));",
      "console.log(classify(3.5));",
      "console.log(classify(1 / 0));",
      "console.log(classify(0 / 0));",
      "console.log(classify(biggest()));",
      "console.log(smallest());",
      "",
    ].join("\n"),
    {
      "numbers.ts": [
        "export function classify(x: number): string {",
        "  if (Number.isNaN(x)) return `nan`;",
        "  if (!Number.isFinite(x)) return `infinite`;",
        "  if (!Number.isInteger(x)) return `fraction`;",
        "  if (Number.isSafeInteger(x)) return `safe`;",
        "  return `big`;",
        "}",
        "export function biggest(): number { return Number.MAX_SAFE_INTEGER; }",
        "export function smallest(): number { return Number.MIN_SAFE_INTEGER; }",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "safe\nfraction\ninfinite\nnan\nsafe\n-9007199254740991");
});

test("a record keyed by text is the runtime's dictionary", async () => {
  // `Record<string, V>` is the same dictionary `Map<string, V>` is: a field
  // written as a literal is one entry, `r[key]` reads one entry, and the own
  // keys of the record are the entries it holds. `Object.fromEntries` copies a
  // map's entries into one.
  const output = await agreesWithNode(
    [
      'import { make, get, count, has, copy, sum } from "./record.ts";',
      "const t = make();",
      'console.log(get(t, "a"));',
      'console.log(get(t, "c"));',
      "console.log(count(t));",
      'console.log(has(t, "b"));',
      'console.log(has(t, "z"));',
      'const c = copy();',
      'console.log(get(c, "x") + get(c, "y"));',
      "console.log(sum(t));",
      "",
    ].join("\n"),
    {
      "record.ts": [
        "export function make(): Record<string, number> {",
        "  const t: Record<string, number> = { a: 1, b: 2 };",
        '  t["c"] = 3;',
        "  return t;",
        "}",
        "export function get(t: Record<string, number>, k: string): number { return t[k]; }",
        "export function count(t: Record<string, number>): number { return Object.keys(t).length; }",
        "export function has(t: Record<string, number>, k: string): boolean {",
        "  return Object.prototype.hasOwnProperty.call(t, k);",
        "}",
        "export function copy(): Record<string, number> {",
        "  const m = new Map<string, number>();",
        '  m.set("x", 7);',
        '  m.set("y", 8);',
        "  return Object.fromEntries(m);",
        "}",
        "export function sum(t: Record<string, number>): number {",
        "  let total = 0;",
        "  for (const [key, value] of Object.entries(t)) total += value;",
        "  return total;",
        "}",
        "",
      ].join("\n"),
    },
    "c",
    false,
  );
  assert.equal(output.trim(), "1\n3\n3\ntrue\nfalse\n15\n6");
});

test("a method on a field of an imported interface waits for the link", async () => {
  // A file is read before its imports are linked, so a parameter written at an
  // imported type is `any` on that read. A method written on a field of it is
  // not refused there: the read that follows the link holds the declaration and
  // reads the method against the field's own type.
  const output = await agreesWithNode(
    [
      'import { make } from "./names.ts";',
      'import { greeting } from "./greet.ts";',
      "console.log(greeting(make()));",
      "",
    ].join("\n"),
    {
      "names.ts": "export interface Name {\n  text: string;\n}\nexport function make(): Name {\n  return { text: `  ada  ` };\n}\n",
      "greet.ts": 'import { type Name } from "./names.ts";\nexport function greeting(name: Name): string {\n  return `hello ${name.text.trim()}`;\n}\n',
    },
  );
  assert.equal(output.trim(), "hello ada");
});

test("a constant another module exports is read and run by the module that imports it", async () => {
  // The list is written in one module and read in another, and a compiled
  // function has no environment to read it from: the value crosses the link.
  const output = await agreesWithNode(
    [
      'import { describe, prefix } from "./check.ts";',
      "console.log(describe(`asm`) + ` ` + describe(`ir`) + ` ` + prefix(`about`));",
      "",
    ].join("\n"),
    {
      "kinds.ts": "export const KINDS: readonly string[] = [`c`, `asm`, `machine`];\nexport const PREFIX = `ab`;\nexport function unused(): number { return 0; }\n",
      "check.ts": [
        'import { KINDS, PREFIX } from "./kinds.ts";',
        "export function describe(name: string): string {",
        "  return KINDS.includes(name) ? `yes` : `no`;",
        "}",
        "export function prefix(word: string): string {",
        "  return word.startsWith(PREFIX) ? `starts` : `other`;",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "yes no starts");
});

test("a chain of methods over an imported element type reads and runs", async () => {
  // The element type of the list is declared in another module, so the first
  // read does not know its fields: the methods written on it wait for the link,
  // and the read that follows the link reads the chain against the fields the
  // interface declares. What it answers is compared with what the source prints.
  const output = await agreesWithNode(
    [
      'import { demo } from "./holder.ts";',
      "console.log(demo());",
      "",
    ].join("\n"),
    {
      "names.ts": "export interface Name {\n  text: string;\n}\n",
      "holder.ts": [
        'import { type Name } from "./names.ts";',
        "export function read(names: Name[]): string {",
        "  return names.filter((name) => name.text.length > 0).map((name) => name.text.trim()).join(`,`);",
        "}",
        "export function demo(): string {",
        "  const names: Name[] = [{ text: ` a ` }, { text: `b` }];",
        "  return read(names);",
        "}",
        "",
      ].join("\n"),
    },
  );
  assert.equal(output.trim(), "a,b");
});

test("a text folds to lower or upper case", async () => {
  // The runtime folds the ASCII letters of the bytes the source wrote and
  // copies every other byte as it is, which is what the text helpers count.
  const source = [
    "function parse(word: string): number {",
    "  if (word.toLowerCase() === `yes`) return 1;",
    "  if (word.toUpperCase() === `NO`) return 2;",
    "  return 0;",
    "}",
    "function fold(word: string): string {",
    "  return word.toUpperCase() + word.toLowerCase();",
    "}",
    "console.log(parse(`YES`) * 10 + parse(`no`));",
    "console.log(fold(`aB_9!`));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source);
  assert.equal(output.trim(), "12\nAB_9!ab_9!");
  // The C backend calls the same runtime helper, so the same program lands on
  // the same text.
  const { directory, binary } = await build(source, "c");
  const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
  const delivered = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout, original.stdout);
});

test("a text field of an object literal is a text when it is read", async () => {
  // The layout pass types a string literal as the text it is, so a field the
  // body wrote with one reads as text: `obj.text.trim()` is a text method and
  // `+` concatenates it. Typing the literal as a number made every such field
  // a number and refused the body.
  const output = await agreesWithNode([
    "function read(): string {",
    "  const pair = { left: ` a `, right: `b` };",
    "  return pair.left.trim() + pair.right;",
    "}",
    "console.log(read());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "ab");
});

test("a closure lowers through the C backend, and the machine backend leaves it to C", async () => {
  // A closure is a code address beside the values it captured, which is a value
  // the machine backend does not hold: it refuses and the program is lowered by
  // the C backend, which does.
  const source = [
    "function apply(f: (x: number) => number, x: number): number { return f(x); }",
    "function g(a: number): number {",
    "  const inc = (y: number): number => y + a;",
    "  return apply(inc, 1);",
    "}",
    "console.log(g(41));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const { directory, binary, status } = await build(source, backend);
    const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
    const delivered = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(original.code, 0, original.stderr);
    assert.equal(delivered.code, 0, delivered.stderr);
    assert.equal(delivered.stdout, original.stdout, `the ${backend} build answers what node answers`);
    assert.equal(status.backend, "c", "a closure is lowered by the C backend whichever backend was asked for");
    if (backend === "machine") {
      assert.match(status.reason ?? "", /closure|calls a value/, "the machine backend says why it refused");
    }
  }
});

test("map builds the array its callback answers for each element", async () => {
  // `a.map(f)` is a function of the file that walks the array, which the
  // frontend writes: the loop, the allocation and the call of the closure are
  // the ones the source would have written.
  const output = await agreesWithNode([
    "function g(a: Float64Array): number {",
    "  const b = a.map((x: number): number => x * 2);",
    "  return b[0] + b[1] + b[2] + b.length;",
    "}",
    "console.log(g(new Float64Array([1, 2, 3])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "15");
});

test("filter keeps the elements its callback accepts, and the count is the ones it kept", async () => {
  const output = await agreesWithNode([
    "function g(a: Float64Array): number {",
    "  const b = a.filter((x: number): boolean => x > 2);",
    "  return b.length * 100 + b[0] + b[1];",
    "}",
    "console.log(g(new Float64Array([1, 5, 2, 7])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "212");
});

test("forEach is handed every element", async () => {
  const output = await agreesWithNode([
    "function show(x: number): number { console.log(x); return x; }",
    "function g(a: Float64Array): number {",
    "  a.forEach((x: number): void => { show(x); });",
    "  return 1;",
    "}",
    "console.log(g(new Float64Array([4, 5])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "4\n5\n1");
});

test("every and some answer for the elements they see", async () => {
  const output = await agreesWithNode([
    "function g(a: Float64Array): number {",
    "  const all = a.every((x: number): boolean => x > 0);",
    "  const any = a.some((x: number): boolean => x > 10);",
    "  return (all ? 10 : 0) + (any ? 1 : 0);",
    "}",
    "console.log(g(new Float64Array([1, 2, 3])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("find answers the element a callback accepted, and findIndex its position", async () => {
  const output = await agreesWithNode([
    "function g(a: Float64Array): number {",
    "  const found = a.find((x: number): boolean => x > 2);",
    "  const missing = a.findIndex((x: number): boolean => x > 99);",
    "  return found * 10 + missing;",
    "}",
    "console.log(g(new Float64Array([1, 5, 2, 7])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "49");
});

test("reduce folds the array from an initial value, and from its first element", async () => {
  const output = await agreesWithNode([
    "function sum(a: Float64Array): number {",
    "  return a.reduce((acc: number, x: number): number => acc + x, 0);",
    "}",
    "function product(a: Float64Array): number {",
    "  return a.reduce((acc: number, x: number): number => acc * x);",
    "}",
    "console.log(sum(new Float64Array([1, 2, 3, 4])));",
    "console.log(product(new Float64Array([2, 3, 4])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10\n24");
});

test("sort orders the array it was handed, and answers an array in that order", async () => {
  // The array is sorted where it lies, which is what a call written for what it
  // does relies on, and the value the call answers is an array of its own.
  const output = await agreesWithNode([
    "function inPlace(a: Float64Array): number {",
    "  a.sort((x: number, y: number): number => x - y);",
    "  return a[0] * 100 + a[1] * 10 + a[2];",
    "}",
    "function copied(a: Float64Array): number {",
    "  const b = a.sort((x: number, y: number): number => y - x);",
    "  return b[0] * 100 + b[1] * 10 + b[2];",
    "}",
    "console.log(inPlace(new Float64Array([3, 1, 2])));",
    "console.log(copied(new Float64Array([3, 1, 2])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "123\n321");
});

test("a collection method takes the closure a parameter holds, and chains", async () => {
  // The callback may be a value the body was handed, and what one method
  // answers is what the next one walks.
  const output = await agreesWithNode([
    "function scale(a: Float64Array, f: (x: number) => number): number {",
    "  const b = a.map(f).filter((x: number): boolean => x > 2);",
    "  return b.length * 100 + b[0];",
    "}",
    "function g(a: Float64Array): number {",
    "  return scale(a, (x: number): number => x * 2);",
    "}",
    "console.log(g(new Float64Array([1, 2, 3])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "204");
});

test("a callback is handed the position it is on where it asks for it", async () => {
  const output = await agreesWithNode([
    "function g(a: Float64Array): number {",
    "  const b = a.map((x: number, i: number): number => x + i);",
    "  return b[0] + b[1] + b[2];",
    "}",
    "console.log(g(new Float64Array([1, 2, 3])));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "9");
});

test("a collection method over an empty array answers with no elements", async () => {
  const output = await agreesWithNode([
    "function g(a: Float64Array): number {",
    "  const kept = a.filter((x: number): boolean => x > 2);",
    "  const mapped = a.map((x: number): number => x * 2);",
    "  const all = a.every((x: number): boolean => x > 0);",
    "  const any = a.some((x: number): boolean => x > 0);",
    "  return kept.length * 1000 + mapped.length * 100 + (all ? 10 : 0) + (any ? 1 : 0);",
    "}",
    "console.log(g(new Float64Array(0)));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("the functions the frontend writes are named by the file that wrote them", async () => {
  // Two files that each write an arrow and each walk an array generate a
  // function of their own, and every function of a program is linked by its
  // symbol: one name may belong to one function.
  const directory = await scratch("blaze-language-feature-");
  await writeFile(
    join(directory, "lib.ts"),
    [
      "export function doubled(a: Float64Array): number {",
      "  const b = a.map((x: number): number => x * 2);",
      "  return b[0];",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(directory, "main.ts"),
    [
      "import { doubled } from './lib.ts';",
      "function g(a: Float64Array): number {",
      "  const b = a.map((x: number): number => x + 1);",
      "  return b[1] + doubled(a);",
      "}",
      "console.log(g(new Float64Array([1, 2, 3])));",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeProject(join(directory, "blaze.toml"), {
    language: "typescript",
    sourceFile: "main.ts",
    model: { provider: "replay", file: REPLAY },
    output: "machine",
  });
  const outcome = await runBuild(
    "blaze.toml",
    { cwd: directory, reuse: false, model: `replay:${REPLAY}` },
    QUIET,
    "build",
  );
  assert.ok(outcome.outputPath !== null, "a program build delivers its binary");
  const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
  const delivered = run(outcome.outputPath as string, [], { timeoutMs: 60_000 });
  assert.equal(original.code, 0, original.stderr);
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout, original.stdout);
  assert.equal(delivered.stdout.trim(), "5");
});

test("String writes a value as the text a template string writes it as", async () => {
  // `String(x)` is the text a value is written as, which is the builder a
  // template string already uses.
  const output = await agreesWithNode([
    "function g(n: number, s: string): number {",
    "  return (String(n) + s).length + String(n).length;",
    "}",
    "console.log(g(12, `34`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("an array of text is a value a body writes, indexes and walks", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: string[] = [`ab`, `cde`];",
    "  let total = a.length * 100 + a[0].length;",
    "  for (const s of a) total += s.length;",
    "  return total;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "207");
});

test("an array of text is built from the lists in front of it and joined", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: string[] = [`ab`];",
    "  const b: string[] = [...a, `cde`, `f`];",
    "  return b.join(`-`).length * 10 + b.join().length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "88");
});

test("at reads one element and slice copies a range", async () => {
  // An index below zero counts back from the end, and a slice is a list of its
  // own: writing into it is not a write into the list it was taken from.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: string[] = [`ab`, `cde`, `f`];",
    "  const b = a.slice(1, 3);",
    "  const c = a.slice(2);",
    "  b[0] = `zz`;",
    "  return a.at(-1).length * 100 + a.at(0).length * 10 + c.length + b[0].length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  // 100 + 20 + 1 + 2.
  assert.equal(output.trim(), "123");
});

test("includes and indexOf read an array of text by what it says", async () => {
  // Two texts that say the same thing are two different pointers, so an
  // element is found by what it holds and not by where it is.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: string[] = [`ab`, `cde`];",
    "  return (a.includes(`cde`) ? 100 : 0) + a.indexOf(`ab`) * 10 + a.indexOf(`zz`);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  // `indexOf` answers -1 where nothing matches, so 100 + 0 - 1.
  assert.equal(output.trim(), "99");
});

test("the walking methods read an array of text", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: string[] = [`ab`, `cde`, `f`];",
    "  const shouted = a.map((s: string): string => s + `!`);",
    "  const long = a.filter((s: string): boolean => s.length > 1);",
    "  const found = a.find((s: string): boolean => s.length === 1);",
    "  return shouted[0].length * 100 + long.length * 10 + found.length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "321");
});

test("a collection callback reads its parameter as the element the array holds", async () => {
  // The element type of the array is the callback's parameter, so the source
  // writes no annotation and the body still reads a text.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: string[] = [` ab `, `cde`, ` f `];",
    "  const trimmed = a.map((s) => s.trim());",
    "  const long = a.filter((s) => s.length > 1);",
    "  return trimmed[0].length * 100 + long.length * 10 + trimmed[2].length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "231");
});

test("sort and reduce read their parameters as the elements the array holds", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: number[] = [3, 1, 2];",
    "  const ordered = a.sort((x, y) => x - y);",
    "  const sum = a.reduce((acc, x) => acc + x, 0);",
    "  return ordered[0] * 100 + ordered[2] * 10 + sum;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "136");
});

test("push and pop change the array a name holds", async () => {
  const output = await agreesWithNode([
    "function build(n: number): string[] {",
    "  const out: string[] = [];",
    "  for (let i = 0; i < n; i++) out.push(`x`);",
    "  return out;",
    "}",
    "function g(): number {",
    "  const a = build(4);",
    "  a.pop();",
    "  a.push(`yz`);",
    "  return a.length * 100 + a[3].length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "402");
});

test("a push of several values keeps every element in the order it was written", async () => {
  // The values are one more element each and the block grows once, so the
  // elements it keeps stay in front and the values follow in order.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const a: string[] = [];",
    "  a.push(`a`, `b`, `c`);",
    "  const b: number[] = [9];",
    "  b.push(1, 2);",
    "  return `${a.length}${a.join(``)}${b.length}${b[0]}${b[2]}`;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3abc392");
});

test("a collection written clear is empty afterwards", async () => {
  // `clear()` is a statement, and the handle the field holds is replaced by a
  // new, empty dictionary. A value recorded after the clear is in the new one,
  // and the size the field reports is the entries of that dictionary alone.
  const output = await agreesWithNode([
    "class Ledger {",
    "  private rows: Map<string, number> = new Map();",
    "  private seen: Set<string> = new Set();",
    "  record(name: string, amount: number): number {",
    "    this.rows.set(name, amount);",
    "    this.seen.add(name);",
    "    return this.rows.size + this.seen.size;",
    "  }",
    "  reset(): void {",
    "    this.rows.clear();",
    "    this.seen.clear();",
    "  }",
    "  sizes(): string {",
    "    return `${this.rows.size} ${this.seen.size}`;",
    "  }",
    "}",
    "const ledger = new Ledger();",
    'console.log(ledger.record("a", 1), ledger.record("b", 2));',
    "console.log(ledger.sizes());",
    "ledger.reset();",
    'console.log(ledger.sizes(), ledger.record("c", 3));',
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2 4\n2 2\n0 0 2");
});

test("an arrow's concise body may be the assignment it writes", async () => {
  // `() => (current ??= "none")` runs the write and answers the name, and
  // `() => total += n` is the same shape with the operator it wrote. The
  // parentheses are the writer's; the write is the `??` the operator names, so
  // the value is only computed where the name holds none.
  const output = await agreesWithNode([
    "export function run(name: string | undefined): string {",
    "  let current: string | undefined = name;",
    '  const get = (): string => (current ??= "none");',
    "  let total = 0;",
    "  const add = (n: number): number => total += n;",
    "  const set = (n: number): number => total = n;",
    "  add(2); add(3); set(10);",
    "  return `${get()} ${get()} ${current} ${total}`;",
    "}",
    'console.log(run("a"), run(undefined));',
    "",
  ].join("\n"));
  assert.equal(output.trim(), "a a a 10 none none none 10");
});

test("a push of an empty list writes a list of the element the list holds", async () => {
  // `rows.push([])` writes an empty list into a list of lists. The value is read
  // at the element the outer list holds, so it is a list of texts rather than a
  // list nothing says the element of, and the write is the helper the push
  // lowers to.
  const output = await agreesWithNode([
    "class Rows {",
    "  private rows: string[][] = [];",
    "  add(count: number): number {",
    "    for (let i = 0; i < count; i++) this.rows.push([]);",
    "    return this.rows.length;",
    "  }",
    "}",
    "const rows = new Rows();",
    "console.log(rows.add(3));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3");
});

test("a text split answers the fields the separator cuts", async () => {
  // The separator may be absent, may end the text, and may be several
  // characters; an empty one cuts the text into its characters.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const a = `a,b,c`.split(`,`);",
    "  const b = `a,`.split(`,`);",
    "  const c = `abc`.split(`;`);",
    "  const d = `xyz`.split(``);",
    "  const e = `a::b`.split(`::`);",
    "  return `${a.length}${a[0]}${a[2]}${b.length}${b[1].length}${c.length}${c[0]}${d.length}${d[1]}${d[2]}${e.length}${e[1]}`;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3ac201abc3yz2b");
});

test("a nullish fallback keeps the type of the value it falls back from", async () => {
  // The field is a text the interface declares, and the fallback is a text:
  // the value the declaration binds is a text, so the trim written after it
  // is a text method rather than an unknown one.
  const output = await agreesWithNode([
    "interface Box { value?: string }",
    "function f(): string {",
    "  const box: Box = { value: `  x  ` };",
    "  const s = box.value ?? ``;",
    "  return s.trim();",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "x");
});

test("a template string that calls a collection helper uses the file's helper", async () => {
  // The expression inside `${...}` is part of the same file, so the walk and
  // the arrow it calls are functions of the file and not of a little file the
  // interpolation wrote for itself.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const a: number[] = [1, 2, 3];",
    "  return `${a.map((x) => x * 2).join(`-`)}`;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2-4-6");
});

test("a declaration without a value starts at the zero of its type", async () => {
  // `let text: string;` states the type and leaves the value to the assignment
  // the source writes next. A value here has no absent one, so the name starts
  // at the zero of its type and the assignment replaces it before it is read.
  const output = await agreesWithNode([
    "function g(): number {",
    "  let text: string;",
    "  let n: number;",
    "  let flag: boolean;",
    "  let values: number[];",
    "  text = ` ab `;",
    "  n = 4;",
    "  flag = true;",
    "  values = [1, 2, 3];",
    "  return text.trim().length * 10 + (flag ? n : 0) + values.length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "27");
});

test("an empty list a function answers is a block of its own", async () => {
  // The list is built where it is returned, so it cannot be the frame of the
  // function that answered it: each call takes a block of its own, and a write
  // through one is not a write through the other.
  const output = await agreesWithNode([
    "function empty(): number[] {",
    "  return [];",
    "}",
    "function g(): number {",
    "  const a = empty();",
    "  const b = empty();",
    "  a.push(1);",
    "  b.push(2);",
    "  b.push(3);",
    "  return a.length * 10 + b.length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12");
});

test("an empty list takes its element type from the use", async () => {
  // The ways the source writes an untyped list — a conditional arm, a `??`
  // fallback, an assertion, an object field, a nested list, and a call
  // argument — are built at the element type the use names, and an
  // unannotated conditional takes the element type of its other arm.
  const output = await agreesWithNode([
    "interface Box { values: number[]; }",
    "function takes(values: number[]): number { return 0; }",
    "function choose(flag: boolean): number {",
    "  const values: number[] = flag ? [] : [1, 2];",
    "  return values.length;",
    "}",
    "function fallback(values: number[] | null): number {",
    "  const kept = values ?? [];",
    "  return kept.length;",
    "}",
    "function asserted(): number {",
    "  const values = [] as number[];",
    "  return values.length;",
    "}",
    "function made(): Box { return { values: [] }; }",
    "function nested(): number {",
    "  const grid: number[][] = [[], [1]];",
    "  const row = grid[0];",
    "  return row.length;",
    "}",
    "function g(): number {",
    "  const box: Box = { values: [] };",
    "  const madeBox = made();",
    "  const inferred = false ? [] : [3, 4];",
    "  return choose(false) * 10000",
    "    + fallback(null) * 1000",
    "    + asserted() * 100",
    "    + madeBox.values.length * 10",
    "    + nested()",
    "    + inferred.length",
    "    + takes([])",
    "    + box.values.length;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "20002");
});

test("an object spread copies the fields of a typed object", async () => {
  // `{ ...p, y: p.y + 1 }` is the fields of `p` copied into a new object, with
  // the field written after the spread replacing the one it copied: the value
  // `p` holds is not changed, and the copy is an object of its own.
  const output = await agreesWithNode([
    "interface Point { x: number; y: number }",
    "function moved(p: Point): Point {",
    "  const copy = { ...p, y: p.y + 1 };",
    "  return copy;",
    "}",
    "const a: Point = { x: 1, y: 2 };",
    "const b = moved(a);",
    "b.x = 7;",
    "console.log(`${a.x} ${a.y} ${b.x} ${b.y}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1 2 7 3");
});

test("a class field holds a list and grows it", async () => {
  // `private items: number[] = []` is a field whose type is the list the
  // initialiser writes, and `this.items.push(x)` writes the field back into the
  // object the method was called on.
  const output = await agreesWithNode([
    "class Bag {",
    "  private items: number[] = [];",
    "  add(value: number): void {",
    "    this.items.push(value);",
    "  }",
    "  size(): number {",
    "    return this.items.length;",
    "  }",
    "  total(): number {",
    "    let sum = 0;",
    "    for (const item of this.items) sum += item;",
    "    return sum;",
    "  }",
    "}",
    "const bag = new Bag();",
    "bag.add(3);",
    "bag.add(4);",
    "console.log(bag.size(), bag.total());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2 7");
});

test("an array of numbers written out is the same array a typed one is", async () => {
  // `[1, 2, 3]` and `new Float64Array([1, 2, 3])` are one value: an array of
  // numbers, with the length the values give it.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a: number[] = [1, 2, 3];",
    "  const b = a.filter((x: number): boolean => x > 1);",
    "  return a.length * 100 + b.length * 10 + b[0];",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "322");
});

test("an array of references is passed to another function and read there", async () => {
  const output = await agreesWithNode([
    "class Pair { a: number = 0; b: number = 0; }",
    "function total(pairs: Pair[]): number {",
    "  let sum = 0;",
    "  for (const p of pairs) sum += p.a + p.b;",
    "  return sum;",
    "}",
    "function g(): number {",
    "  const first = new Pair();",
    "  first.a = 1;",
    "  first.b = 2;",
    "  const second = new Pair();",
    "  second.a = 3;",
    "  second.b = 4;",
    "  const all: Pair[] = [first, second];",
    "  return total(all);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("a list spread into a new one is a list of its own", async () => {
  // Two names that hold one block are one array, and a write through either is
  // a write both see: `[...a]` joins `a` against an empty list, which copies.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const a: string[] = [`ab`, `cde`];",
    "  const b = [...a];",
    "  b[0] = `zz`;",
    "  return `${a[0]}|${b[0]}`;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "ab|zz");
});

test("a map holds a number under a text key", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const m = new Map<string, number>();",
    "  m.set(`a`, 1);",
    "  m.set(`b`, 2);",
    "  m.set(`a`, 5);",
    "  return m.size * 100 + m.get(`a`) * 10 + m.get(`b`);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "252");
});

test("a set answers what it has seen, and forgets what it is told to", async () => {
  const output = await agreesWithNode([
    "function unique(words: string[]): number {",
    "  const seen = new Set<string>();",
    "  for (const w of words) seen.add(w);",
    "  seen.delete(`b`);",
    "  return seen.size * 10 + (seen.has(`a`) ? 1 : 0) + (seen.has(`b`) ? 2 : 0);",
    "}",
    "function g(): number {",
    "  const words: string[] = [`a`, `b`, `a`, `c`, `b`];",
    "  return unique(words);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "21");
});

test("an absent key answers zero, which is what the map is asked first to find out", async () => {
  // A value here has no `undefined`, so a lookup that found nothing answers the
  // zero of the value type: the same zero an element read outside a buffer
  // answers.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const m = new Map<string, number>();",
    "  m.set(`a`, 7);",
    "  if (m.has(`zz`)) return 100;",
    "  return m.get(`a`) + (m.has(`a`) ? 10 : 0) + m.size + (m.get(`zz`) ?? 0);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "18");
});

test("a map is a value a function is handed and a value it answers", async () => {
  const output = await agreesWithNode([
    "function build(): Map<string, number> {",
    "  const m = new Map<string, number>();",
    "  m.set(`x`, 9);",
    "  return m;",
    "}",
    "function read(m: Map<string, number>, k: string): number {",
    "  return m.get(k) + m.size;",
    "}",
    "function g(): number {",
    "  const m = build();",
    "  return read(m, `x`);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "10");
});

test("a map holds a reference, and a read answers the fields it names", async () => {
  const output = await agreesWithNode([
    "class Box {",
    "  value: number;",
    "  constructor(value: number) { this.value = value; }",
    "}",
    "function g(): number {",
    "  const m = new Map<string, Box>();",
    "  const a = new Box(7);",
    "  const b = new Box(3);",
    "  m.set(`a`, a);",
    "  m.set(`b`, b);",
    "  const found = m.get(`a`);",
    "  return found.value * 10 + m.size;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "72");
});

test("a set holds references, and asks for the one it was given", async () => {
  const output = await agreesWithNode([
    "class Box {",
    "  value: number;",
    "  constructor(value: number) { this.value = value; }",
    "}",
    "function g(): number {",
    "  const s = new Set<Box>();",
    "  const a = new Box(1);",
    "  const b = new Box(2);",
    "  const from = new Set<Box>([a, b, a]);",
    "  s.add(a);",
    "  s.add(b);",
    "  s.add(a);",
    "  return s.size * 10 + from.size + (s.has(a) ? 1 : 0) + (s.has(b) ? 2 : 0);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "25");
});

test("a map is built from entries and walked in the order they were written", async () => {
  const output = await agreesWithNode([
    "function g(): string {",
    "  const m = new Map<string, number>([[`a`, 1], [`b`, 2], [`c`, 3]]);",
    "  let walked = ``;",
    "  for (const [k, v] of m) walked += `${k}${v}`;",
    "  let byKey = 0;",
    "  for (const k of m.keys()) byKey = byKey * 10 + m.get(k);",
    "  let values = ``;",
    "  for (const v of m.values()) values += v;",
    "  return `${walked} ${byKey} ${values}`;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "a1b2c3 123 123");
});

test("a set is built from the elements written out", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const s = new Set<string>([`a`, `b`, `a`]);",
    "  return s.size * 10 + (s.has(`a`) ? 1 : 0) + (s.has(`b`) ? 2 : 0);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "23");
});

test("a map and a set are copied into collections of their own", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const a = new Map<string, number>([[`a`, 1], [`b`, 2]]);",
    "  const b = new Map(a);",
    "  b.set(`c`, 3);",
    "  const first = new Set<string>([`a`, `b`]);",
    "  const second = new Set(first);",
    "  second.add(`c`);",
    "  return a.size * 100 + b.size * 10 + second.size;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "233");
});

test("the values of a map of references are walked one by one", async () => {
  const output = await agreesWithNode([
    "class Box {",
    "  value: number;",
    "  constructor(value: number) { this.value = value; }",
    "}",
    "function g(): number {",
    "  const m = new Map<string, Box>();",
    "  m.set(`a`, new Box(2));",
    "  m.set(`b`, new Box(5));",
    "  let total = 0;",
    "  for (const b of m.values()) total += b.value;",
    "  return total;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7");
});

test("a map a function is handed is walked by its entries", async () => {
  const output = await agreesWithNode([
    "function read(m: Map<string, number>): number {",
    "  let total = 0;",
    "  for (const v of m.values()) total += v;",
    "  for (const k of m.keys()) total += k.length;",
    "  for (const [key, value] of m) total += value;",
    "  return total;",
    "}",
    "function g(): number {",
    "  const m = new Map<string, number>();",
    "  m.set(`a`, 2);",
    "  m.set(`bb`, 3);",
    "  return read(m);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "13");
});

test("a list walked by its entries names the index and the element", async () => {
  // `entries()` of a list is a pair the source reads as position and element,
  // which no typed array holds: the loop walks the list by index instead.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const names: string[] = [`ab`, `cde`, `f`];",
    "  let out = ``;",
    "  for (const [index, name] of names.entries()) out += String(index) + name;",
    "  return out;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "0ab1cde2f");
});

test("an entry of a list read through a field names the element's fields", async () => {
  const output = await agreesWithNode([
    "class Item {",
    "  name: string;",
    "  constructor(name: string) { this.name = name; }",
    "}",
    "function g(items: Item[]): number {",
    "  let total = 0;",
    "  for (const [at, item] of items.entries()) total += at + item.name.length;",
    "  return total;",
    "}",
    "function main(): number {",
    "  const items: Item[] = [new Item(`ab`), new Item(`cde`)];",
    "  return g(items);",
    "}",
    "console.log(main());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("a list spread from a call is joined with the values around it", async () => {
  // `[...rest.map(f)]` is a call's list joined with the empty list the copy
  // starts from, and the join is a list of the same elements: the method
  // written after it reads what the call answered.
  const output = await agreesWithNode([
    "function lines(): string {",
    "  const rest: string[] = [`a`, `b`];",
    "  return [`- head`, ...rest.map((line) => `  ${line}`)].join(`|`);",
    "}",
    "console.log(lines());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "- head|  a|  b");
});

test("a set spread into a list adds the keys it holds", async () => {
  // A set is a dictionary, so the handle a name holds is not an element a list
  // holds: the spread reads the keys it has out by position.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const seen = new Set<string>();",
    "  seen.add(`a`);",
    "  seen.add(`b`);",
    "  const all = new Set<string>([...seen, `c`]);",
    "  let out = ``;",
    "  for (const key of all.keys()) out += key;",
    "  return out;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "abc");
});

test("a map whose value is a set is read through the assertion that names it", async () => {
  // The value a map answers is a handle, and a handle says nothing about what
  // it holds: the assertion is what makes `add`, `has` and `size` the set's.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const groups = new Map<string, Set<string>>();",
    "  const one = new Set<string>();",
    "  one.add(`x`);",
    "  groups.set(`a`, one);",
    "  const found = groups.get(`a`) as Set<string>;",
    "  found.add(`y`);",
    "  return (groups.get(`a`) as Set<string>).size * 10 + found.size;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "22");
});

test("a value whose type the source did not write is tested at run time", async () => {
  // `typeof` of a value the read cannot type is the kind the runtime holds:
  // answering it from the type folded the test to a constant and compiled none
  // of the arms.
  const output = await agreesWithNode([
    "function kind(text: string): number {",
    "  const value = JSON.parse(text);",
    "  if (typeof value === `string`) return 1;",
    "  if (typeof value === `number`) return 2;",
    "  if (typeof value === `boolean`) return 3;",
    "  return 4;",
    "}",
    "console.log(kind(`\"a\"`) * 1000 + kind(`7`) * 100 + kind(`true`) * 10 + kind(`null`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1234");
});

test("a text beside a truth in a condition is tested as a truth", async () => {
  // `text || flag` hands back one of its arms and is therefore written as a
  // text, but a condition needs a boolean. The truth read normalizes both arms
  // instead of asking C to choose between a `const char*` and a bool. A false
  // arm is the empty text, so the choice the condition reads is false too.
  const source = [
    "function demo(text: string, flag: boolean): string {",
    "  return text || flag ? `yes` : `no`;",
    "}",
    "console.log(demo(``, true), demo(`x`, false), demo(``, false));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "yes yes no", `the ${backend} backend tests the mixed logical`);
  }
});

test("a test of a value settles what the branch reads it as", async () => {
  // A guard that leaves the block, an arm of a conditional, and the right side
  // of a disjunction all read the value at the type their own test asked for.
  const output = await agreesWithNode([
    "function describe(text: string): string {",
    "  const value = JSON.parse(text);",
    "  if (typeof value === `string`) {",
    "    if (value.trim() === ``) return `blank`;",
    "    return value.trim();",
    "  }",
    "  return typeof value === `number` ? `number` : `other`;",
    "}",
    "function required(text: string): string {",
    "  const value = JSON.parse(text);",
    "  if (typeof value !== `string`) return `missing`;",
    "  return value.trim();",
    "}",
    "function blank(text: string): string {",
    "  const value = JSON.parse(text);",
    "  return typeof value !== `string` || value.trim() === `` ? `blank` : `text`;",
    "}",
    "function g(): string {",
    "  return [describe(`\"  \"`), describe(`\" hi \"`), describe(`4`), required(`\" a\"`), required(`[]`), blank(`\" \"`), blank(`\"b\"`)].join(`|`);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "blank|hi|number|a|missing|blank|text");
});

test("toString with no radix writes a value as the text it is", async () => {
  // The radix sixteen form writes hexadecimal; with no radix at all the value
  // is written the way a template string writes it, which is what a bigint and
  // a number are asked for here.
  const output = await agreesWithNode([
    "function g(): string {",
    "  const n = 12;",
    "  const big = 255n;",
    "  return n.toString() + `,` + big.toString();",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12,255");
});

test("a number written at a count of significant digits is written at them", async () => {
  // `toPrecision(p)` writes p significant digits rather than p digits after
  // the point, in full unless the decimal exponent is below -6 or at least p,
  // and a tie is written away from zero. The function body and the program
  // body are two different backends, so both are asked.
  const output = await agreesWithNode([
    "function show(x: number): void {",
    "  console.log(x.toPrecision(17));",
    "  console.log(x.toPrecision(3));",
    "  console.log(x.toPrecision(1));",
    "}",
    "show(123.456);",
    "show(1 / 3);",
    "show(0.1);",
    "show(-1.5);",
    "console.log((2.5).toPrecision(1));",
    "console.log((1.25).toPrecision(2));",
    "console.log((0).toPrecision(3));",
    "console.log((123).toPrecision(5));",
    "console.log((123).toPrecision(3));",
    "console.log((1e-7).toPrecision(3));",
    "console.log((1e21).toPrecision(3));",
    "console.log((9.99).toPrecision(2));",
    "console.log((9.5).toPrecision(1));",
    "console.log((999).toPrecision(2));",
    "console.log((0.0001234).toPrecision(3));",
    "console.log((0.000001).toPrecision(3));",
    "console.log((0.0000001).toPrecision(3));",
    "",
  ].join("\n"));
  assert.match(output, /^123\.456/m);
});

test("a map is keyed by a reference, and answers the text it holds", async () => {
  // The C backend is the one a native build uses. The machine backend does not
  // carry reference-keyed maps yet, and is a later performance slice.
  const output = await agreesWithNode([
    "class Box {",
    "  value: number;",
    "  constructor(value: number) { this.value = value; }",
    "}",
    "function g(): number {",
    "  const m = new Map<Box, string>();",
    "  const a = new Box(1);",
    "  const b = new Box(2);",
    "  m.set(a, `one`);",
    "  m.set(b, `two`);",
    "  let seen = 0;",
    "  for (const [box, text] of m) seen += box.value + text.length;",
    "  return (m.get(a) === `one` ? 10 : 0) + m.size + seen;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "21");
});

test("a map spread into a list is its entries, and an iterable spread is its values", async () => {
  // `[...m]` is the entries of the map, each the pair of its key and value: a
  // map whose key and value are the same kind is a list of pairs, and the
  // methods written after it walk the pairs. `[...bodies]` over an
  // `Iterable<T>` is the list the type walks.
  const source = [
    "function source(): Map<string, string> {",
    "  const m = new Map<string, string>();",
    "  m.set(`a`, `b`);",
    "  m.set(`c`, `c`);",
    "  return m;",
    "}",
    "function different(): boolean {",
    "  let m = new Map<string, string>();",
    "  m = source();",
    "  return [...m].some(([key, value]) => key !== value);",
    "}",
    "function kept(): number {",
    "  return [...source()].filter(([key, value]) => key !== value).length;",
    "}",
    "function all(bodies: Iterable<string>): string[] { return [...bodies]; }",
    "function run(): string { return all([`x`, `y`]).join(``); }",
    "console.log(`${different()}|${kept()}|${run()}`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true|1|xy", `the ${backend} backend spreads the entries`);
  }
});

test("a callback declared below the arrow that uses it is read", async () => {
  // A block's declarations are read before its statements, but an arrow a
  // declaration is initialised with is read where it is written: `walk` is
  // above `value`, and it hands `value` to forEach. The signature is read in
  // the prescan, and the arrow is declared as the closure the walk is handed.
  const source = [
    "function run(): string {",
    "  const list: string[] = [`a`, `b`];",
    "  const walk = (items: string[]): void => { items.forEach(value); };",
    "  const value = (one: string): void => { console.log(one); };",
    "  walk(list);",
    "  return `done`;",
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "a\nb\ndone", `the ${backend} backend hands the later callback to the walk`);
  }
});

test("a field presence question on an object answers the names its layout wrote", async () => {
  // `"name" in n` where `n` is a compiled object is answered from the names
  // the object's layout wrote, not from a dictionary the value is not. The
  // object carries them, and the runtime asks the object itself.
  const source = [
    "function classify(value: unknown): string {",
    "  const n = value as Record<string, unknown>;",
    "  if (`name` in n) return `named`;",
    "  if (`value` in n) return `valued`;",
    "  return `other`;",
    "}",
    "function show(): string {",
    "  return `${classify({ name: `x` })}|${classify({ value: 1 })}|${classify({ other: 2 })}`;",
    "}",
    "console.log(show());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "named|valued|other", `the ${backend} backend asks the object's layout`);
  }
});

test("JSON.stringify writes a record at the indent the source names", async () => {
  // A record the read can name is written field by field at two spaces a
  // level: a nested record, a list of numbers, an empty list and a truth are
  // the text the language writes, and a dictionary is its entries.
  const source = [
    'import { render } from "./lib.ts";',
    "process.stdout.write(render());",
    "",
  ].join("\n");
  const lib = [
    "interface Inner { a: number; b: string; ok: boolean }",
    "interface Outer { name: string; inner: Inner; items: number[]; tags: string[] }",
    "export function render(): string {",
    "  const o: Outer = { name: `x`, inner: { a: 1, b: `y`, ok: true }, items: [1, 2], tags: [] };",
    "  return JSON.stringify(o, null, 2);",
    "}",
    "",
  ].join("\n");
  const expected = [
    "{",
    '  "name": "x",',
    '  "inner": {',
    '    "a": 1,',
    '    "b": "y",',
    '    "ok": true',
    "  },",
    '  "items": [',
    "    1,",
    "    2",
    "  ],",
    '  "tags": []',
    "}",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output, expected, `the ${backend} backend writes the record at the indent`);
  }
});

test("a dictionary is written at the indent as its entries", async () => {
  const source = [
    'import { render } from "./lib.ts";',
    "process.stdout.write(render());",
    "",
  ].join("\n");
  const lib = [
    "export function render(): string {",
    "  const rec: Record<string, number> = { a: 1, b: 2 };",
    "  return JSON.stringify(rec, null, 2);",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output, '{\n  "a": 1,\n  "b": 2\n}', `the ${backend} backend writes the dictionary`);
  }
});

test("a list of pair tuples is the entries a map reports", async () => {
  // `readonly [string, C]` is the pair record `first`/`second`: the two values
  // are read at their own types, a loop binds the fields, and
  // `Object.fromEntries` writes each pair into the dictionary.
  const source = [
    'import { demo } from "./lib.ts";',
    "console.log(demo());",
    "",
  ].join("\n");
  const lib = [
    "interface C { a: number }",
    "export function byName(entries: (readonly [string, C])[]): Record<string, C> {",
    "  return Object.fromEntries(entries);",
    "}",
    "export function demo(): number {",
    "  const entries: (readonly [string, C])[] = [];",
    "  entries.push([`x`, { a: 1 }]);",
    "  entries.push([`y`, { a: 2 }]);",
    "  let n = 0;",
    "  for (const [k, v] of entries) n += k.length + v.a;",
    "  const rec = byName(entries);",
    "  return n + rec.x.a + rec.y.a;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "8", `the ${backend} backend reads the pairs`);
  }
});

test("a program's list of texts is a block of pointers", async () => {
  // `["a", "b"]` is a list whose elements are texts, and `[]` beside it in the
  // other arm of a choice is the same list. The length is the block's count and
  // a `for-of` walks the texts themselves.
  const source = [
    "const names: string[] = [`a`, `b`];",
    "console.log(names.length);",
    "for (const name of names) console.log(name);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "2\na\nb", `the ${backend} backend walks the texts`);
  }
});

test("a module-level counter is the runtime's cell", async () => {
  // `counter++` in a function, `counter += 10` in another, and an arrow that
  // steps it: a compiled function has no environment, so the counter is one
  // cell the runtime holds and every function goes through it.
  const source = [
    'import { next, bump, tick } from "./lib.ts";',
    "console.log(next(), next(), bump(), tick());",
    "",
  ].join("\n");
  const lib = [
    "let counter = 0;",
    "export function next(): number { return counter++; }",
    "export function bump(): number { counter += 10; return counter; }",
    "export function tick(): number {",
    "  const step = (): number => counter++;",
    "  return step() + step();",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "0 1 12 25", `the ${backend} backend shares the cell`);
  }
});

test("a promise made in a module settles the value its executor resolves", async () => {
  // `new Promise((resolve) => ...)` in a module function is the runtime's
  // promise: the executor is a function of the file, called with the values it
  // captured, and a call of its first parameter settles the promise. The
  // settle parameters are not parameters of the lifted function.
  const source = [
    'import { f } from "./lib.ts";',
    "console.log(await f(5));",
    "",
  ].join("\n");
  const lib = [
    "export async function f(n: number): Promise<number> {",
    "  const p = new Promise<number>((resolve) => { resolve(n + 1); });",
    "  return await p;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "6", `the ${backend} backend settles the promise`);
  }
});

test("a function declared in a body is hoisted to that body", async () => {
  // `twice` is called above its declaration, and it reads `n` from around it.
  // The declaration is lifted to the arrow its body is, and the call written
  // above it is renamed to the lifted function with the value it captured in
  // front of its argument.
  const source = [
    'import { f } from "./lib.ts";',
    "console.log(f(5));",
    "",
  ].join("\n");
  const lib = [
    "export function f(n: number): number {",
    "  const r = twice(3);",
    "  function twice(x: number): number { return x * 2 + n; }",
    "  return r;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "11", `the ${backend} backend hoists the declaration`);
  }
});

test("an arrow's parameter default is a call the call site can write", async () => {
  // `y: number = length()` names a helper the function around the arrow
  // declares. The default is written out at the call site, which is the same
  // scope the helper is declared in, so the call is the value the default is.
  const source = [
    'import { f } from "./lib.ts";',
    "console.log(f(5));",
    "",
  ].join("\n");
  const lib = [
    "export function f(n: number): number {",
    "  const length = (): number => n * 2;",
    "  const twice = (x: number, y: number = length()): number => x + y;",
    "  return twice(1) + twice(1, 2);",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "14", `the ${backend} backend writes the default`);
  }
});

test("Object.assign merges the dictionaries a spread list holds", async () => {
  // `Object.assign({}, ...list.map(part))` writes every entry of every part
  // into the empty dictionary the expected record names. The parts are a list
  // the source did not write out, so the merge is a helper that walks it.
  const source = [
    'import { merged } from "./lib.ts";',
    "console.log(merged());",
    "",
  ].join("\n");
  const lib = [
    "interface M { objects: Record<string, number> }",
    "export function make(): M[] {",
    "  const one: M = { objects: { x: 1, y: 2 } };",
    "  const two: M = { objects: { z: 3 } };",
    "  const list: M[] = [];",
    "  list.push(one);",
    "  list.push(two);",
    "  return list;",
    "}",
    "export function merged(): string {",
    "  const result: Record<string, number> = Object.assign({}, ...make().map((one) => one.objects));",
    "  return `${result.x}|${result.y}|${result.z}`;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "1|2|3", `the ${backend} backend merges the parts`);
  }
});

test("an arrow reads a captured counter's old value before stepping it", async () => {
  // `searched-- <= 0` reads the value the counter had and then steps it. The
  // counter lives in a box an arrow writes through, so the read and the step
  // are statements in front of the `if` and the test reads the value the read
  // kept.
  const source = [
    'import { f } from "./lib.ts";',
    "console.log(f(0), f(1), f(2), f(3));",
    "",
  ].join("\n");
  const lib = [
    "export function f(limit: number): number {",
    "  let searched = limit;",
    "  const g = (): number => { if (searched-- <= 0) return 0; return 1; };",
    "  return g() + searched;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "-1 1 2 3", `the ${backend} backend reads the old value`);
  }
});

test("the entries of a map are a list of pairs a callback walks", async () => {
  // `[...m.entries()]` is a list of pair records: `first` is the key and
  // `second` the value, whichever kinds they are. A callback destructuring the
  // pair binds those fields, and `new Map(pairs)` builds a dictionary from the
  // same records. A module function is the path that reads a body that is not
  // the program's, so the case is built through an import.
  const source = [
    'import { demo } from "./lib.ts";',
    "console.log(demo());",
    "",
  ].join("\n");
  const lib = [
    "interface F { name: string }",
    "export function demo(): string {",
    "  const m = new Map<string, F>();",
    "  m.set(`a`, { name: `one` });",
    "  m.set(`b`, { name: `two` });",
    "  const pairs = [...m.entries()].filter(([name]) => name !== `b`);",
    "  const copy = new Map(pairs);",
    "  let out = ``;",
    "  for (const [k, v] of copy) out += k + v.name;",
    "  return `${out}|${pairs.length}|${copy.size}`;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "aone|1|1", `the ${backend} backend walks the entries as pairs`);
  }
});

test("Object.assign writes a field the target's declaration did not hold", async () => {
  // `const withTypes = flag ? {} : { types }` holds a choice of two object
  // literals, and `Object.assign(withTypes, { renames })` adds a field neither
  // wrote. The literals are widened with the field — each arm writes the zero
  // of what the other leaves out — so the choice is one layout and the field is
  // the field the source then spreads.
  const source = [
    'import { f } from "./lib.ts";',
    "console.log(f(true), f(false));",
    "",
  ].join("\n");
  const lib = [
    "export function f(flag: boolean): string {",
    "  const withTypes = flag ? {} : { types: [`a`] };",
    "  Object.assign(withTypes, { renames: [`b`] });",
    "  const all = { ...withTypes };",
    "  return `${(all.types ?? []).length}|${(all.renames ?? []).length}`;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "0|1 1|1", `the ${backend} backend widens the target`);
  }
});

test("a module re-exports another module's function and the program calls it", async () => {
  // `export { a } from "./x.ts"` offers a name the other module writes: the
  // function is compiled once, by the module that declares it, and a caller
  // that imports it from the re-exporting module reaches the same function.
  const output = await agreesWithNode(
    [
      'import { shout } from "./platform.ts";',
      'console.log(shout(" hi "));',
      "",
    ].join("\n"),
    {
      "platform.ts": 'export { shout } from "./impl.ts";\n',
      "impl.ts": "export function shout(text: string): string {\n  return text.trim().toUpperCase() + `!`;\n}\n",
    },
  );
  assert.equal(output.trim(), "HI!");
});

test("a function-typed field is called through the value the caller wrote", async () => {
  // `Sink` is an interface whose `write` is a function, and the value the
  // program passes is an object literal whose `write` is an arrow that reads a
  // name from the function around it. The call in `greet` goes through the
  // field, so the arrow is carried as the value the field holds.
  const output = await agreesWithNode([
    "interface Sink { write(text: string): void }",
    "function greet(sink: Sink): void {",
    '  sink.write("hello");',
    '  sink.write(" world");',
    "}",
    "export function runIt(): void {",
    '  const mark = ">";',
    "  greet({ write: (text: string): void => { console.log(mark + text); } });",
    "}",
    "runIt();",
    "",
  ].join("\n"));
  assert.equal(output, ">hello\n> world\n");
});

test("a set held in a map is a handle the questions written after it reach", async () => {
  // The map holds the set's handle, and the value a key answers is the set the
  // program wrote there: `has` is the dictionary's own question about it.
  const output = await agreesWithNode([
    "export function hit(): number {",
    "  const sets = new Map<string, Set<string>>();",
    "  const seen = new Set<string>();",
    '  seen.add("alpha");',
    '  sets.set("x", seen);',
    '  return sets.get("x").has("alpha") ? 1 : 0;',
    "}",
    "console.log(hit());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1");
});

test("a list built while the program runs is the JSON it is written as", async () => {
  // A list is a block of one element type, so its JSON is the brackets and the
  // elements' JSON between them: a text is the runtime's own quoting of it and
  // a list is the walk again for what the inner list holds. The declaration
  // writes a pair as a tuple, which is the list of the values it names.
  const output = await agreesWithNode([
    "export function f(): string {",
    "  const fields: (readonly [string, string])[] = [];",
    '  fields.push(["a", "b"]);',
    '  fields.push(["c", "d"]);',
    "  return JSON.stringify(fields);",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), String(JSON.stringify([["a", "b"], ["c", "d"]])));
});

test("Promise.allSettled reports how each promise settled", async () => {
  // The entry the language writes is `{ status, value, reason }`: a fulfilled
  // promise answers "fulfilled" and a failed one "rejected" with the message it
  // failed with, so the entry a build looks for is the one a failed worker left.
  const output = await agreesWithNode([
    "function ok(n: number): Promise<number> { return Promise.resolve(n); }",
    "function bad(n: number): Promise<number> { return Promise.reject(`no`); }",
    "export async function f(): Promise<void> {",
    "  const settled = await Promise.allSettled([ok(1), bad(2)]);",
    '  const failure = settled.find((entry) => entry.status === "rejected");',
    '  if (failure !== undefined && failure.status === "rejected") console.log(`${settled.length}:${failure.reason}`);',
    "}",
    "export function start(): void {",
    '  f().then(() => { console.log(`done`); });',
    "}",
    "start();",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "2:no\ndone");
});

test("a promise a body chains runs the arm that settled it", async () => {
  // A compiled promise is settled by the time it is read, so `then` is the
  // conditional it means: the fulfilled arm reads the value the promise
  // carries and the rejected arm reads the message it failed with, which is
  // what handles the failure. A `catch` answers the value or the arm.
  const output = await agreesWithNode([
    "function resolveValue(n: number): Promise<number> {",
    "  return Promise.resolve(n);",
    "}",
    "function failValue(n: number): Promise<number> {",
    '  return Promise.reject("no");',
    "}",
    "export async function compute(): Promise<number> {",
    "  const a = await resolveValue(3).then((v) => v * 2, () => -1);",
    "  const b = await failValue(3).then((v) => v * 2, () => 7);",
    "  const c = await resolveValue(5).catch(() => 0);",
    "  return a + b + c;",
    "}",
    "export function start(): void {",
    "  compute().then((total) => { console.log(total); });",
    "}",
    "start();",
    "",
  ].join("\n"));
  assert.equal(output.trim(), String(6 + 7 + 5));
});

test("an executor can reject its promise with text", async () => {
  const output = await agreesWithNode([
    "export async function demo(): Promise<number> {",
    "  const answer: Promise<number> = new Promise((resolve, reject) => { reject(`no`); });",
    "  return await answer.catch(() => 7);",
    "}",
    "console.log(await demo());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7");
});

test("promise executors settle through their source-impossible names", async () => {
  const source = [
    "function __promise_resolve(value: number): number { return value + 1; }",
    "function __promise_reject(value: number): number { return value + 2; }",
    "async function demo(): Promise<number> { return new Promise((resolve) => { resolve(__promise_resolve(3)); }); }",
    "async function failed(): Promise<number> { return new Promise((resolve, reject) => { reject(__promise_reject(4)); }); }",
    "export async function show(): Promise<void> {",
    "  console.log(await demo());",
    "  console.log(await failed().catch(() => 7));",
    "}",
    "show();",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "machine", false);
  assert.equal(output.trim(), "4\n7", "the machine backend handles .promise.resolve and .promise.reject");
});

test("an async function of the program adopts the promise it returns", async () => {
  // A body that returns `new Promise(...)` answers that promise. Settling the
  // handle into a second promise carried the handle's bits rather than the
  // value the executor wrote.
  const source = [
    "if (process.argv.length >= 0) {",
    "  async function demo(): Promise<number> { return new Promise((resolve) => { resolve(3); }); }",
    "  console.log(await demo());",
    "}",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "machine", false);
  assert.equal(output.trim(), "3", "the returned promise is adopted, not settled again");
});

test("a choice of a text and nothing answers the absence it wrote", async () => {
  // `x === null` is the null pointer for a text, so a choice whose other arm is
  // `null` has to answer the null pointer too. It answered the empty text once,
  // and a loop written `for (;;) { const line = peek(); if (line === null)
  // break; }` never saw the absence and never ended.
  const output = await agreesWithNode([
    "function first(xs: string[], i: number): string | null {",
    "  return i < xs.length ? xs[i] : null;",
    "}",
    "export function run(): number {",
    '  const xs = ["a", "b"];',
    "  return first(xs, 5) === null ? 1 : 0;",
    "}",
    "console.log(run());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1");
});

test("a class built on another is built by the base's constructor", async () => {
  // A derived class with no constructor of its own is built by the base's: the
  // arguments are passed through, the object holds the fields of both, and a
  // method written on the base reads the same field of the same object when it
  // is called on the derived instance.
  const output = await agreesWithNode([
    "class Reader {",
    "  protected readonly lines: string[];",
    "  protected at = 0;",
    "  constructor(lines: string[]) { this.lines = lines; }",
    "  protected peek(): string | null { return this.at < this.lines.length ? this.lines[this.at] : null; }",
    "}",
    "class Counter extends Reader {",
    "  count(): number {",
    "    let total = 0;",
    "    for (;;) {",
    "      const line = this.peek();",
    "      if (line === null) break;",
    "      total += line.length;",
    "      this.at += 1;",
    "    }",
    "    return total;",
    "  }",
    "}",
    'export function run(): number { return new Counter(["a", "bc", "def"]).count(); }',
    "console.log(run());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), String(1 + 2 + 3));
});

test("a call of what a call answered is a call through the value it answered", async () => {
  // The callee is not a name: it is the function the declaration answered, or
  // the field of the record it answered. Each is a value of a function type,
  // and the call is made through it at the signature that type states.
  const output = await agreesWithNode([
    "interface Op { apply: (x: number) => number }",
    "function add(n: number): (x: number) => number {",
    "  return (x: number): number => x + n;",
    "}",
    'function pick(kind: string): Op { return { apply: (x: number): number => x + 100 }; }',
    "function twiceOf(make: () => ((x: number) => number)): number { return make()(7); }",
    "export function run(): number {",
    "  const ops: ((x: number) => number)[] = [(x: number): number => x * 2];",
    '  return add(2)(3) + pick("a").apply(4) + twiceOf(() => add(1)) + ops[0](5);',
    "}",
    "console.log(run());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), String(5 + 104 + 8 + 10));
});

test("a call hands an object literal at the type the declaration states", async () => {
  // The arrow's parameter is an interface, and the value the caller writes is
  // an object literal whose `tags` field is an empty list: the declaration is
  // what says the list holds texts, and the call is what hands it over.
  const output = await agreesWithNode([
    "interface Input { tags: string[]; label: string }",
    "export function run(): string {",
    "  const describe = (one: Input): string => one.label + (one.tags.length === 0 ? `: empty` : `: full`);",
    "  return describe({ tags: [], label: `none` });",
    "}",
    "console.log(run());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "none: empty");
});

test("a conditional answers the record the arm that has a type answers", async () => {
  // One arm is a literal with an empty list and the other is a call whose
  // declaration states the record: the arm without a type is read at the one
  // with it, so the empty list is a list of the elements the field names.
  const output = await agreesWithNode([
    "interface Expanded { value: string; pre: string[] }",
    "export function f(start: string | null): number {",
    "  const expand = (one: string): Expanded => ({ value: one, pre: [one] });",
    "  const one = start === null ? { value: `none`, pre: [] } : expand(start);",
    "  return one.pre.length;",
    "}",
    "console.log(f(null), f(`ab`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "0 1");
});

test("a DataView over a typed array writes and reads the bytes of it", async () => {
  // The block a `Uint8Array` is holds the bytes a `DataView` writes: a sixteen
  // bit value is two stores, a thirty-two bit one is four, and `bytes.set`
  // copies a list into the block.
  const output = await agreesWithNode([
    "export function main(): number {",
    "  const bytes = new Uint8Array(12);",
    "  const view = new DataView(bytes.buffer);",
    "  view.setUint16(0, 0x1234, true);",
    "  view.setUint32(2, 0x12345678, true);",
    "  bytes.set([9, 8, 7], 8);",
    "  const a = view.getUint16(0, true);",
    "  const b = view.getUint32(2, true);",
    "  const c = view.getUint8(9);",
    "  console.log(`${a} ${b} ${c} ${bytes.byteLength}`);",
    "  return a;",
    "}",
    "main();",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "4660 305419896 8 12");
});

test("a sixty-four bit store writes the digits of the number it is given", async () => {
  // `setBigUint64` writes eight bytes of the whole number from the least
  // significant up, and `getBigUint64` reads them back as one.
  const output = await agreesWithNode([
    "export function main(): number {",
    "  const bytes = new Uint8Array(16);",
    "  const view = new DataView(bytes.buffer);",
    "  const base = 4294967296;",
    "  const big = BigInt(base) * 3n + 5n;",
    "  view.setBigUint64(0, big, true);",
    "  const back = Number(view.getBigUint64(0, true));",
    "  console.log(`${back} ${bytes[0]} ${bytes[4]} ${bytes[7]}`);",
    "  return back;",
    "}",
    "main();",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12884901893 5 3 0");
});

test("a reference a conditional spread leaves out is the null it is read as", async () => {
  // The field is written on the arm that holds the object and left at the null
  // reference on the other, and `one.tail === undefined` is that null test.
  const output = await agreesWithNode([
    "interface Handle { name: string; tail?: Box }",
    "class Box { value: number = 1; }",
    "export function f(c: boolean): number {",
    "  const tail = new Box();",
    "  const one: Handle = { name: `a`, ...(c ? {} : { tail }) };",
    "  return one.name.length + (one.tail === undefined ? 0 : one.tail.value);",
    "}",
    "console.log(f(true), f(false));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1 2");
});

test("a program writes its output and its errors to the streams the source names", async () => {
  // The two stream names are the two streams: the write does not end the line,
  // the console does, and a program body and a function body write the same
  // way.
  for (const backend of ["c", "machine"] as const) {
    const { directory, binary } = await build(
      [
        "export function f(): void {",
        "  process.stdout.write(`out `);",
        "  process.stderr.write(`err `);",
        "  console.log(`line`);",
        "}",
        "f();",
        "",
      ].join("\n"),
      backend,
    );
    const delivered = run(binary, [], { timeoutMs: 60_000 });
    const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
    assert.equal(original.code, 0, original.stderr);
    assert.equal(delivered.code, 0, delivered.stderr);
    assert.equal(delivered.stdout, original.stdout, `the ${backend} backend writes the output stream`);
    assert.equal(delivered.stderr, original.stderr, `the ${backend} backend writes the error stream`);
  }
});

test("a program measures a duration on the clock the runtime reads", async () => {
  // The clock is the runtime's, and a reading is a whole number of nanoseconds:
  // what the source subtracts from a later reading is a duration, and both
  // backends read the same clock the source reads under node.
  const source = [
    "export function measure(): number {",
    "  const started = process.hrtime.bigint();",
    "  const finished = process.hrtime.bigint();",
    "  return finished >= started ? Number(finished - started) : -1;",
    "}",
    "console.log(measure() >= 0 ? `measured` : `backwards`);",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const { directory, binary } = await build(source, backend);
    const original = run("node", ["--experimental-strip-types", "main.ts"], { cwd: directory, timeoutMs: 60_000 });
    const delivered = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(original.code, 0, original.stderr);
    assert.equal(delivered.code, 0, delivered.stderr);
    assert.equal(delivered.stdout, original.stdout, `the ${backend} backend reads the clock`);
    assert.equal(delivered.stdout, "measured\n");
  }
});

test("a text searched backwards asks at the last asking", async () => {
  // `path.lastIndexOf("/")` walks the text backwards from the end, and with a
  // position from there: the field the needle is long, compared with the needle.
  const output = await agreesWithNode([
    "export function last(path: string): number { return path.lastIndexOf(`/`); }",
    "export function from(path: string, at: number): number { return path.lastIndexOf(`/`, at); }",
    "console.log(`${last(`a/b/c`)} ${last(`abc`)} ${from(`a/b/c`, 3)}`);",
    "console.log(`${last(`a/b/c`.slice(0, 0))} ${last(`xx`)}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "3 -1 3\n-1 -1");
});

test("a list of lists flattened is the lists it holds one after another", async () => {
  // `rows.flat()` concatenates the inner lists in order, which is how the
  // module lays down its data: each inner list is walked where it is read.
  const output = await agreesWithNode([
    "export function f(): number {",
    "  const rows: number[][] = [[1, 2], [], [3]];",
    "  let total = 0;",
    "  for (const value of rows.flat()) total += value;",
    "  return total;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("Object.assign writes the entries of the source into the target", async () => {
  // `Object.assign(target, source)` copies the entries of the source into the
  // target: both dictionaries, written one entry at a time in order.
  const output = await agreesWithNode([
    "export function f(): number {",
    "  const base: Record<string, number> = { a: 1 };",
    "  const extra: Record<string, number> = { b: 2, a: 10 };",
    "  Object.assign(base, extra);",
    "  return (base[`a`] ?? 0) + (base[`b`] ?? 0);",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "12");
});

test("a for loop whose step is an assignment is the while it writes as a for", async () => {
  // `for (let open = ...; open >= 0; open = ...)` runs the step last in the body.
  const output = await agreesWithNode([
    "export function f(text: string): number {",
    "  let found = -1;",
    '  for (let open = text.indexOf("${"); open >= 0; open = text.indexOf("${", open + 2)) {',
    "    found = open;",
    "  }",
    "  return found;",
    "}",
    'console.log(f("a${1}b${2}c"));',
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("a map entry written as an asserted tuple is the entry it asserts", async () => {
  // `new Map([[k, v] as [string, number]])` holds the entry the tuple states.
  const output = await agreesWithNode([
    "export function f(k: string, v: number): number {",
    "  const m = new Map([[k, v] as [string, number]]);",
    "  return m.get(k) ?? 0;",
    "}",
    "console.log(f(`a`, 42));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "42");
});

test("a record rebuilt from the entries of a record writes what the callback captured", async () => {
  // `Object.fromEntries(Object.entries(r).map(([k, v]) => [k, n]))` writes
  // the captured `n` for every entry: the helper takes the captures beside
  // the walked record.
  const output = await agreesWithNode([
    "export function f(n: number): number {",
    "  const r: Record<string, unknown> = { a: 0, b: 0 };",
    "  const m = Object.fromEntries(Object.entries(r).map(([name, v]) => [name, n]));",
    "  return (m[`a`] as number) + (m[`b`] as number);",
    "}",
    "console.log(f(7));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "14");
});

test("entries sorted is the record the comparator orders", async () => {
  // `Object.fromEntries(Object.entries(r).sort(([a],[b]) => ...))` writes the
  // entries in the order the comparator gives, which is how the record is
  // canonicalized.
  const output = await agreesWithNode([
    "export function f(): string {",
    "  const r: Record<string, number> = { b: 2, a: 1 };",
    "  const m = Object.fromEntries(Object.entries(r).sort(([ka, va], [kb, vb]) => (va - vb)));",
    "  return `${Object.keys(m).join(`,`)}:${((m[`a`] as number) + (m[`b`] as number))}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "a,b:3");
});

test("a typed array built from a list of numbers is the list written as its elements", async () => {
  // `Uint8Array.from(xs)` copies the numbers into the array's elements.
  const output = await agreesWithNode([
    "export function f(): number {",
    "  const bytes = Uint8Array.from([65, 66, 67]);",
    "  return bytes[0] + bytes[1] + bytes[2];",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "198");
});

test("a text read at a byte position is the code point there", async () => {
  // `character.codePointAt(0)` is the character there, written as the number
  // it is.
  const output = await agreesWithNode([
    "export function f(character: string): number {",
    "  return character.codePointAt(0) ?? 0;",
    "}",
    "console.log(f(`A`));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "65");
});

test("a nested map a class field writes is the map it was written as", async () => {
  // A class field written as a nested map is copied through the loop that
  // walks it: the entry the map answers is the map the field was written as.
  const output = await agreesWithNode([
    "class Body { readonly reads = new Map<string, Map<string, number>>(); }",
    "export function f(): number {",
    "  const b = new Body();",
    "  b.reads.set(`k`, new Map([[`a`, 1]]));",
    "  for (const [key, counts] of b.reads) return (counts.get(`a`) ?? 0);",
    "  return 0;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1");
});

test("a number read in its radix and a text of a code point read", async () => {
  // `Number.parseInt(text, 16)` reads the digits in their radix, and
  // `String.fromCodePoint(n)` is the text of the one code point it names.
  const output = await agreesWithNode([
    "export function f(digits: string): number { return Number.parseInt(digits, 16); }",
    "export function g(n: number): string { return String.fromCodePoint(n); }",
    "console.log(`${f(\"ff\")} ${f(\"10\")} ${g(65)}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "255 16 A");
});

test("parseInt reads the radix the source computes", async () => {
  // The radix is a value the program settles on when it runs, and the runtime
  // reads the base it names. A radix read out of a document is a value the
  // compiler cannot see, which the runtime reads as the number it says.
  const source = [
    "export function demo(): string {",
    "  const radix = JSON.parse(`16`);",
    "  return `${parseInt(`ff`, radix)} ${Number.parseInt(`777`, 8)}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "255 511", `the ${backend} backend`);
  }
});

test("a hash is the runtime's SHA-256 hasher, on both native backends", async () => {
  // The self-hosting fingerprint is `createHash("sha256")`, so the hasher the
  // runtime carries has to be reachable from a function a backend lowers: the
  // chain is the create, the updates and the digest, and the digest is the
  // text the runtime holds a handle for.
  const source = [
    "export function hashText(text: string): string {",
    "  return createHash(`sha256`).update(text, `utf8`).digest(`hex`);",
    "}",
    "export function two(): string {",
    "  const hasher = createHash(`sha256`);",
    "  hasher.update(`a`);",
    "  hasher.update(`bc`);",
    "  return hasher.digest(`hex`);",
    "}",
    "console.log(`${hashText(`abc`)} ${hashText(``)} ${two()}`);",
    "",
  ].join("\n");
  const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  for (const backend of ["c", "machine"] as const) {
    const { binary } = await build(source, backend, {}, false);
    const output = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(output.code, 0, `the ${backend} backend exits cleanly: ${output.stderr}`);
    assert.equal(output.stdout.trim(), `${abc} ${empty} ${abc}`, `the ${backend} backend`);
  }
});

test("a module function reads a file the runtime opens, on both native backends", async () => {
  // A compiler source reads its project's files through the host boundary, and
  // the read is the runtime's: the path and the mode cross as texts, and the
  // answer is the text the runtime carries.
  const directory = await scratch("blaze-file-read-");
  const path = join(directory, "probe.txt");
  await writeFile(path, "hello from a file", "utf8");
  const source = [
    "export function readText(): string {",
    `  return fs.readFileSync(\`${path}\`, \`utf8\`);`,
    "}",
    "console.log(readText());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const { binary } = await build(source, backend, {}, false);
    const output = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(output.code, 0, `the ${backend} backend exits cleanly: ${output.stderr}`);
    assert.equal(output.stdout, "hello from a file\n", `the ${backend} backend`);
  }
});

test("a missing file read is a catchable failure with the Node code", async () => {
  // Node's readFileSync throws an error carrying ENOENT, which a catch arm
  // reads; a compiled program leaves the failure pending instead of exiting
  // the process before the arm can run.
  const source = [
    'const fs = require("fs");',
    "function readMissing(): string {",
    "  try {",
    "    const text = fs.readFileSync(`/no/such/blaze-file`, `utf8`) as string;",
    "    return `read:${text.length}`;",
    "  } catch (e) {",
    "    return `caught:${String(e).includes(`ENOENT`) ? `yes` : `no`}`;",
    "  }",
    "}",
    "console.log(readMissing());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "caught:yes");
});

test("a module function asks the host for the file services, on both native backends", async () => {
  // The compiler's own adapter writes its store, reads it back, lists it,
  // moves it and removes it, and each of those is a host service the runtime
  // answers. The program builds the tree under a directory it is handed and
  // prints what each answer was.
  const directory = await scratch("blaze-host-files-");
  const root = join(directory, "work");
  const source = [
    "export function run(): string {",
    `  fs.mkdirSync(\`${root}/tree/one\`, 1);`,
    `  fs.writeFileSync(\`${root}/tree/one/a.txt\`, \`hello\`);`,
    `  fs.appendFileSync(\`${root}/tree/one/a.txt\`, \` world\`);`,
    `  const size = fs.fileSizeSync(\`${root}/tree/one/a.txt\`);`,
    `  const kind = fs.fileKindSync(\`${root}/tree/one/a.txt\`);`,
    `  const there = fs.existsSync(\`${root}/tree/one/a.txt\`);`,
    `  const synced = fs.fsyncPath(\`${root}/tree/one/a.txt\`);`,
    "  const waited = timers.sleepMs(1);",
    `  fs.copyFileSync(\`${root}/tree/one/a.txt\`, \`${root}/tree/one/b.txt\`);`,
    `  fs.renameSync(\`${root}/tree/one/b.txt\`, \`${root}/tree/one/c.txt\`);`,
    `  const count = fs.dirCountSync(\`${root}/tree/one\`);`,
    "  let names = ``;",
    "  let dirs = 0;",
    "  for (let at = 0; at < count; at++) {",
    `    names += \`\${fs.dirNameSync(\`${root}/tree/one\`, at)};\`;`,
    `    dirs += fs.dirIsDirSync(\`${root}/tree/one\`, at);`,
    "  }",
    `  fs.rmSync(\`${root}\`, 1);`,
    `  const gone = fs.existsSync(\`${root}\`);`,
    "  return `${size} ${kind} ${there} ${synced} ${waited} ${count} ${dirs} ${gone} ${names} ${process.cwd()} ${os.tmpdir()} ${os.platform()} ${os.arch()} ${process.pid} ${crypto.randomUUID()}`;",
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const { binary } = await build(source, backend, {}, false);
    const output = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(output.code, 0, `the ${backend} backend exits cleanly: ${output.stderr}`);
    const printed = output.stdout.trim();
    const fields = printed.split(" ");
    assert.equal(fields[0], "11", `the appended file holds eleven bytes (${backend})`);
    assert.equal(fields[1], "1", `the path names a file (${backend})`);
    assert.equal(fields[2], "1", `the file is there (${backend})`);
    assert.equal(fields[3], "1", `the file is synced (${backend})`);
    assert.equal(fields[4], "1", `the wait is over (${backend})`);
    assert.equal(fields[5], "2", `the directory holds two entries (${backend})`);
    assert.equal(fields[6], "0", `neither entry is a directory (${backend})`);
    assert.equal(fields[7], "0", `the tree is gone (${backend})`);
    assert.ok(fields[8]?.includes("a.txt;") && fields[8].includes("c.txt;"), `the listing names both entries (${backend}): ${fields[8]}`);
    assert.ok((fields[9] as string).length > 0, `the current directory is a text (${backend})`);
    assert.ok((fields[10] as string).length > 0, `the temporary directory is a text (${backend})`);
    assert.equal(fields[11], process.platform, `the platform is the host's (${backend})`);
    assert.ok((fields[12] as string).length > 0, `the architecture is a text (${backend})`);
    assert.ok(Number(fields[13]) > 0, `the process id is a number (${backend})`);
    assert.equal((fields[14] as string).length, 36, `the uuid is thirty-six characters (${backend})`);
  }
});

test("a rest field of a pattern holds the entries the pattern did not name", async () => {
  // A `Record<string, V>` is a dictionary, and the rest of a pattern over one is
  // the entries left: the copy is a dictionary of its own, so the value the
  // pattern read is untouched and the keys it kept are the ones not named.
  const source = [
    "export function demo(): string {",
    "  const table: Record<string, number> = { a: 1, b: 2, c: 3 };",
    "  const { a, ...rest } = table;",
    "  const keys = Object.keys(rest).join(`,`);",
    "  let total = 0;",
    "  for (const [key, value] of Object.entries(rest)) total += value;",
    "  return `${a} ${keys} ${total} ${table.a} ${table.b}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1 b,c 5 1 2", `the ${backend} backend keeps the entries left`);
  }
});

test("a destructured field of a text record is the text entry it names", async () => {
  // A `Record<string, string>` holds texts, not numbers: the read of a field is
  // the dictionary's text read, and the whole record is read the same way when
  // the field is written on it.
  const source = [
    "export function demo(): string {",
    "  const table: Record<string, string> = { a: `x`, b: `y` };",
    "  const { a } = table;",
    "  return `${a} ${table.b}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source);
  assert.equal(output.trim(), "x y");
});

test("a wide whole number is computed with a choice of written numbers", async () => {
  // A wide value beside a choice of two written numbers is one width on both
  // sides: the choice is widened where it is added, not refused for being a
  // signed machine word beside a wide number.
  const source = [
    "const WIDE = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn;",
    "export function calc(a: bigint, b: bigint): bigint {",
    "  const product = a * b;",
    "  return (product + (a < b ? 1n : 0n) + (a >> 3n)) & WIDE;",
    "}",
    "console.log(calc(123456789n, 987654321n).toString(16));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source);
  assert.equal(output.trim(), ((123456789n * 987654321n + 1n + (123456789n >> 3n)) & ((1n << 256n) - 1n)).toString(16));
});

test("Number of a wide whole number is the double it names", async () => {
  // A 256-bit value read as a double is the decimal the runtime's formatter
  // writes, read back by the C library: the same rounding Number(BigInt) does,
  // not a conversion through the low machine word.
  const output = await agreesWithNode([
    "const WIDE = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn;",
    "const MID = 0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefn;",
    "export function toDouble(value: bigint): number { return Number(value); }",
    "console.log(`${toDouble(WIDE)} ${toDouble(MID)}`);",
    "",
  ].join("\n"));
  const wide = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn;
  const mid = 0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefn;
  assert.equal(output.trim(), `${Number(wide)} ${Number(mid)}`);
});

test("Math.fround reads a number at the single precision", async () => {
  const output = await agreesWithNode([
    "console.log(`${Math.fround(1.1)} ${Math.fround(0.1)} ${Math.fround(16777217)}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1.100000023841858 0.10000000149011612 16777216");
});

test("a text spread into a list is its characters and Array.from is the same list", async () => {
  // `[...text]` is the characters of the text, one text each, which is the
  // fields the split helper cuts at the empty separator; `Array.from(text)` is
  // the same list.
  const output = await agreesWithNode([
    "export function first(text: string): string { return [...text].join(\"\"); }",
    "export function head(text: string): string { return [...text].slice(0, 2).join(\"-\"); }",
    "export function letters(text: string): number { return Array.from(text).length; }",
    "console.log(`${first(\"abc\")} ${head(\"abcde\")} ${letters(\"hello\")}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "abc a-b 5");
});

test("Object.hasOwn answers whether a record wrote the key", async () => {
  // The keys a constant record says are the names the file wrote, so the
  // question is the comparisons those names are.
  const output = await agreesWithNode([
    "const TABLE = { a: 1, b: 2 };",
    "export function f(key: string): string {",
    "  return Object.hasOwn(TABLE, key) ? \"yes\" : \"no\";",
    "}",
    "console.log(`${f(\"a\")} ${f(\"b\")} ${f(\"c\")}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "yes yes no");
});

test("an unshift on a field behind a call writes the list it names", async () => {
  // The value the field is reached through is read once, and the list is
  // written through the field of the name that holds it.
  const output = await agreesWithNode([
    "interface Frame { releases: string[]; }",
    "class Keeper {",
    "  private held: Frame = { releases: [`one`] };",
    "  private frame(): Frame { return this.held; }",
    "  own(name: string): void { this.frame().releases.unshift(name); }",
    "  all(): string { return this.frame().releases.join(\",\"); }",
    "}",
    "export function f(): string {",
    "  const keeper = new Keeper();",
    "  keeper.own(`zero`);",
    "  keeper.own(`minus`);",
    "  return keeper.all();",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "minus,zero,one");
});

test("a choice of two text reads is the text the choice holds", async () => {
  // `a.trim() || b.trim()` is a text, and the split written after it cuts the
  // one the choice answered.
  const output = await agreesWithNode([
    "export function f(a: string, b: string): string {",
    "  return (a.trim() || b.trim()).split(\"x\").join(\"-\");",
    "}",
    "console.log(`${f(\"\", \" x \")} ${f(\"axb\", \"\")}`);",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "- a-b");
});

test("a push on the list an indexed field holds grows that list", async () => {
  // The list the element holds is read, grown and written back at its index,
  // and the field the block came from is the one the write reaches.
  const output = await agreesWithNode([
    "class Scopes {",
    "  private scopes: number[][] = [[1], []];",
    "  add(i: number, value: number): void { this.scopes[i].push(value); }",
    "  all(i: number): string { return this.scopes[i].join(\",\"); }",
    "}",
    "export function f(): string {",
    "  const scopes = new Scopes();",
    "  scopes.add(1, 5);",
    "  scopes.add(1, 6);",
    "  return `${scopes.all(0)}|${scopes.all(1)}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1|5,6");
});

test("Array.from of a list is a copy a write does not reach the source through", async () => {
  const output = await agreesWithNode([
    "export function copy(list: number[]): number[] {",
    "  const other = Array.from(list);",
    "  other[0] = 9;",
    "  return other;",
    "}",
    "export function f(): string {",
    "  const list = [1, 2];",
    "  const other = copy(list);",
    "  return `${list.join(\",\")}|${other.join(\",\")}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1,2|9,2");
});

test("a statement that begins with a bracket runs the expression it writes", async () => {
  // The bracket starts a destructuring pattern only where an `=` follows it, so
  // a swap and a call written on a list are the statements they look like.
  const output = await agreesWithNode([
    "export function swap(): number {",
    "  let a = 1;",
    "  let b = 2;",
    "  [a, b] = [b, a];",
    "  return a * 10 + b;",
    "}",
    "export function joined(): string {",
    "  return [1, 2, 3].join(\"-\");",
    "}",
    "export function counted(source: Map<string, number>): number {",
    "  let total = 0;",
    "  [...source.values()].forEach((value, index) => { total += value + index; });",
    "  return total;",
    "}",
    "export function f(): string {",
    "  const counts = new Map([[`a`, 1], [`b`, 2]]);",
    "  return `${swap()} ${joined()} ${counted(counts)}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "21 1-2-3 4");
});

test("a text encoder writes utf8 bytes and a decoder reads them back", async () => {
  // The two halves of the one encoding: the bytes of a text, and the text those
  // bytes are.
  const output = await agreesWithNode([
    "export function encoded(text: string): number[] {",
    "  const encoder = new TextEncoder();",
    "  return [...encoder.encode(text)];",
    "}",
    "export function decoded(bytes: number[]): string {",
    "  return new TextDecoder().decode(Uint8Array.from(bytes));",
    "}",
    "export function f(): string {",
    "  const bytes = encoded(`héllo`);",
    "  return `${bytes.join(`,`)}|${bytes.length}|${decoded(bytes)}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "104,195,169,108,108,111|6|héllo");
});

test("a DataView reads and writes the float at a byte offset", async () => {
  const output = await agreesWithNode([
    "export function roundTrip(value: number): number {",
    "  const view = new DataView(new ArrayBuffer(8));",
    "  view.setFloat64(0, value, true);",
    "  return view.getFloat64(0, true);",
    "}",
    "export function narrow(value: number): number {",
    "  const view = new DataView(new ArrayBuffer(4));",
    "  view.setFloat32(0, value, true);",
    "  return view.getFloat32(0, true);",
    "}",
    "export function bits(value: number): string {",
    "  const view = new DataView(new ArrayBuffer(8));",
    "  view.setFloat64(0, value, true);",
    "  const bytes: string[] = [];",
    "  for (let at = 7; at >= 0; at -= 1) bytes.push(`${view.getUint8(at)}`);",
    "  return bytes.join(`:`);",
    "}",
    "export function f(): string {",
    "  return `${roundTrip(1.5)} ${narrow(0.1)} ${bits(1)}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "1.5 0.10000000149011612 63:240:0:0:0:0:0:0");
});

test("a spread of bytes into a number list is a copy the source does not reach", async () => {
  const output = await agreesWithNode([
    "export function spread(values: Uint8Array): number[] {",
    "  return [...values];",
    "}",
    "export function f(): string {",
    "  const bytes = Uint8Array.from([65, 66, 67]);",
    "  const numbers = spread(bytes);",
    "  return `${numbers.join(`,`)}|${numbers.length}|${bytes.length}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "65,66,67|3|3");
});

test("Buffer.from reads a text as bytes and writes latin1 back", async () => {
  const output = await agreesWithNode([
    "export function bytes(text: string): Uint8Array {",
    "  return Buffer.from(text, \"utf8\");",
    "}",
    "export function read(bytes: Uint8Array): string {",
    "  return Buffer.from(bytes).toString(\"latin1\");",
    "}",
    "export function f(): string {",
    "  const written = bytes(`h\u00e9`);",
    "  const copy = Buffer.from(written);",
    "  return `${written.length}|${read(copy)}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  // The bytes are utf8 and the decode is latin1, so the two characters of the
  // encoding are the two characters of the text.
  assert.equal(output.trim(), "3|h\u00c3\u00a9");
});

test("a record keyed by the numbers a source computed holds them", async () => {
  const output = await agreesWithNode([
    "const SECTIONS = { empty: 0, text: 1 } as const;",
    "export function sizes(a: number): Record<number, number> {",
    "  const size: Record<number, number> = {",
    "    [SECTIONS.empty]: 7,",
    "    [SECTIONS.text]: a,",
    "  };",
    "  return size;",
    "}",
    "export function f(): string {",
    "  const size = sizes(5);",
    "  return `${size[0]} ${size[1]}`;",
    "}",
    "console.log(f());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "7 5");
});

test("the entries of a value the compiler cannot name are the fields it holds", async () => {
  // `Object.entries(json)` is the fields the runtime parsed: the loop reads one
  // field's key and one field's value by position, so a record whose fields no
  // declaration writes is walked like a map. The value a field holds is the
  // handle it is, which is what `typeof`, `JSON.stringify` and a recursive call
  // read. The machine backend has no lowering for the dictionary accessors yet,
  // so this is the C backend's answer; the read and the runtime are the same.
  const source = [
    'import { find, keys } from "./lib.ts";',
    "const doc = JSON.parse(`{\"a\":{\"b\":1,\"c\":{\"token\":2}},\"e\":3}`);",
    "console.log(find(doc, `token`), find(doc, `nope`), keys(doc));",
    "",
  ].join("\n");
  const lib = [
    "export function find(fields: Record<string, unknown>, name: string): boolean {",
    "  for (const [key, value] of Object.entries(fields)) {",
    "    if (key === name) return true;",
    "    if (typeof value === `object` && value !== null) {",
    "      if (find(value as Record<string, unknown>, name)) return true;",
    "    }",
    "  }",
    "  return false;",
    "}",
    "export function keys(fields: Record<string, unknown>): string {",
    "  let out = ``;",
    "  for (const [key, value] of Object.entries(fields)) out += `${key}:${JSON.stringify(value)};`;",
    "  return out;",
    "}",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, { "lib.ts": lib }, "c");
  assert.equal(output.trim(), 'true false a:{"b":1,"c":{"token":2}};e:3;');
});

test("a list handed to a value the compiler cannot name is its elements", async () => {
  // A list handed to an untyped parameter used to be an *empty* dynamic array:
  // asking whether it was an array said yes, and every element the list held
  // was gone. The block and the length its header measures are boxed one
  // element at a time now, so the dynamic value is the list — numbers, texts
  // and truths alike.
  const source = [
    'import { numbers, words, flags } from "./lib.ts";',
    "console.log(numbers(), words(), flags());",
    "",
  ].join("\n");
  const lib = [
    "export function report(value: unknown): string {",
    "  return JSON.stringify(value);",
    "}",
    "export function numbers(): string {",
    "  const xs: number[] = [1, 2, 3];",
    "  return report(xs);",
    "}",
    "export function words(): string {",
    "  const ws: string[] = [`a`, `b`];",
    "  return report(ws);",
    "}",
    "export function flags(): string {",
    "  const bits: boolean[] = [true, false];",
    "  return report(bits);",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), '[1,2,3] ["a","b"] [true,false]', `the ${backend} backend boxes the elements`);
  }
});

test("the JSON of a value the read cannot name walks the record it is", async () => {
  // `JSON.stringify(value, null, 2)` of a type parameter is a walk of the
  // record the value is: the block's header carries the layout it was laid out
  // with — each field's name, offset and type — so the runtime writes the
  // document the source asked for without the compiler knowing the shape where
  // the call is written. A nested record, a list of numbers and a list of texts
  // are all the layout's to say, and the indent is the one the source asked
  // for. The value reaches the serializer as the `unknown` it is declared as
  // rather than being inlined away, so the runtime walk is what is measured.
  const source = [
    'import { demo } from "./lib.ts";',
    "console.log(demo());",
    "",
  ].join("\n");
  const lib = [
    "interface Inner { n: number; flag: boolean }",
    "interface R {",
    "  name: string;",
    "  note: string;",
    "  list: number[];",
    "  words: string[];",
    "  inner: Inner;",
    "}",
    "export function serialize(value: unknown): string {",
    "  return `${JSON.stringify(value, null, 2)}`;",
    "}",
    "export function viaUnknown(held: unknown): string {",
    "  return serialize(held);",
    "}",
    "export function demo(): string {",
    "  const r: R = {",
    "    name: `a`,",
    "    note: `plain text`,",
    "    list: [1, 2.5, -3],",
    "    words: [`x`, `y`],",
    "    inner: { n: 7, flag: true },",
    "  };",
    "  return viaUnknown(r);",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.match(output, /"note": "plain text",/, `the ${backend} backend writes the text`);
    assert.match(output, /"list": \[\n    1,\n    2.5,\n    -3\n  \]/, `the ${backend} backend writes the list`);
    assert.match(output, /"inner": \{\n    "n": 7,\n    "flag": true\n  \}/, `the ${backend} backend walks the nested record`);
  }
});

test("a function called through is a callee, not a closure keyword", async () => {
  // The IR text writes a call through a closure as `through <value> [...]` and
  // a named call as `<callee> [arg[...] ...]`. A function the source calls
  // `through` writes the second and used to be read as the first, so the
  // function could not survive the round trip the review makes. An argument
  // list opens with `arg`, which a value never does, so the two are told apart.
  const source = [
    'import { work } from "./lib.ts";',
    "console.log(work());",
    "",
  ].join("\n");
  const lib = [
    "export function through(n: number): number { return n + 1; }",
    "export function work(): number { return through(41); }",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, { "lib.ts": lib });
  assert.equal(output.trim(), "42");
});

test("the entries of a value the read cannot name are refused, not lowered", async () => {
  // `Object.fromEntries(Object.entries(node).map(...))` over a value the read
  // cannot name used to compile: the entries became a zero, the program read a
  // field of it, and it segfaulted. The construct is refused where it is
  // written, and a value the read could not settle cannot reach the body — the
  // build says which line, and no binary is delivered.
  const source = [
    'import { demo } from "./lib.ts";',
    "console.log(demo());",
    "",
  ].join("\n");
  const lib = [
    "interface Child { k: string; name: string }",
    "interface Node { k: string; name: string; child: Child }",
    "export function rewriteAll<T>(node: T, source: string, target: string): T {",
    "  if (node !== null && typeof node === `object`) {",
    "    const written = node as { k?: unknown; name?: unknown };",
    "    if (written.k === `call` && written.name === source) {",
    "      return { ...(node as object), name: target } as T;",
    "    }",
    "    return Object.fromEntries(",
    "      Object.entries(node as Record<string, unknown>).map(([name, entry]) => [name, rewriteAll(entry, source, target)]),",
    "    ) as T;",
    "  }",
    "  return node;",
    "}",
    "export function demo(): string {",
    "  const node: Node = { k: `record`, name: `outer`, child: { k: `call`, name: `old` } };",
    "  const written = rewriteAll(node, `old`, `new`);",
    "  return `${written.name} ${written.child.name}`;",
    "}",
    "",
  ].join("\n");
  await assert.rejects(
    () => build(source, "c", { "lib.ts": lib }),
    /a construct outside the subset the compiler reads reached the body/,
  );
});

test("a record is an object to typeof, and its fields are the copy's", async () => {
  // The shape the compiler's own `callsRewritten` is written in: a value the
  // read cannot name is tested with `typeof` and read by field, and the record
  // it is answers `object` because the block's header carries its layout. The
  // field written beside the spread lands in the copy and leaves the base
  // alone.
  const source = [
    'import { demo } from "./lib.ts";',
    "console.log(demo());",
    "",
  ].join("\n");
  const lib = [
    "interface Call { k: string; name: string; args: number[] }",
    "export function rewriteOne<T>(node: T, source: string, target: string): T {",
    "  if (node !== null && typeof node === `object`) {",
    "    const written = node as { k?: unknown; name?: unknown; args?: unknown };",
    "    if (written.k === `call` && written.name === source && Array.isArray(written.args)) {",
    "      return { ...(node as object), name: target } as T;",
    "    }",
    "  }",
    "  return node;",
    "}",
    "export function demo(): string {",
    "  const call: Call = { k: `call`, name: `old`, args: [1] };",
    "  const written = rewriteOne(call, `old`, `new`);",
    "  return `${written.k === `call` ? written.name : `no`} ${call.name}`;",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "new old", `the ${backend} backend rewrites the copy`);
  }
});

test("a spread of a value the read cannot name is a record with a field written", async () => {
  // `{ ...(node as object), name }` is the record `node` copied, with the one
  // written field set at the offset and kind the record's layout states. The
  // copy keeps the layout, so the value reads through the shape the base did,
  // and the base is untouched: a text, a number, a reference and a list are
  // each written the way the field holds them.
  const source = [
    'import { demo } from "./lib.ts";',
    "console.log(demo());",
    "",
  ].join("\n");
  const lib = [
    "interface Child { n: number }",
    "interface Node { k: string; name: string; count: number; child: Child; args: number[] }",
    "export function renamed<T>(node: T, name: string): T {",
    "  return { ...(node as object), name } as T;",
    "}",
    "export function rethought<T>(node: T, name: string, count: number, child: Child, args: number[]): T {",
    "  return { ...(node as object), name, count, child, args } as T;",
    "}",
    "export function demo(): string {",
    "  const child: Child = { n: 5 };",
    "  const node: Node = { k: `call`, name: `old`, count: 3, child, args: [1] };",
    "  const renamedNode = renamed(node, `new`);",
    "  const rethoughtNode = rethought(node, `n2`, 9, { n: 6 }, [7, 8]);",
    "  return [",
    "    `${renamedNode.k} ${renamedNode.name} ${renamedNode.count} ${renamedNode.child.n} ${renamedNode.args.length}`,",
    "    `${rethoughtNode.name} ${rethoughtNode.count} ${rethoughtNode.child.n} ${rethoughtNode.args[1]}`,",
    "    `${node.name} ${node.count} ${node.child.n} ${node.args.length}`,",
    "  ].join(`; `);",
    "}",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, { "lib.ts": lib }, backend);
    assert.equal(output.trim(), "call new 3 5 1; n2 9 6 8; old 3 5 1", `the ${backend} backend writes the fields`);
  }
});

test("the JavaScript forms a package writes are the statements they mean", async () => {
  // A loop's condition that writes, a labelled block a break leaves, a return
  // that steps before it answers, a declaration of several names, a dictionary
  // entry written where an expression goes, and `void 0`. Each is a form a
  // package is written in, and a program built from them has to print what the
  // source prints under Node.
  const output = await agreesWithNode([
    "function drain(value: number): number {",
    "  while ((value = value - 1) > 0) {",
    "    if (value === 2) continue;",
    "  }",
    "  return value;",
    "}",
    "function parse(n: number): number {",
    "  int: {",
    "    if (n > 1) break int;",
    "    return 1;",
    "  }",
    "  return 0;",
    "}",
    "function next(i: number): number {",
    "  let a = 0, b = 2;",
    "  a = 3;",
    "  return i++, a + b + i;",
    "}",
    "function demo(): string {",
    "  const record = Object.create(null) as Record<string, number>;",
    "  const written = (record[`k`] = 4);",
    "  return `${written} ${record[`k`]}`;",
    "}",
    "console.log(`${drain(5)} ${parse(1)} ${parse(2)} ${next(1)} ${demo()}`);",
    "",
  ].join("\n"));
  // `void 0 === undefined` is read by the frontend and is not in this list: the
  // program prints the comparison of two absent values as false, which is a
  // wrong answer the resolver owes (see the self-hosting spec).
  assert.equal(output.trim(), "0 1 0 7 4 4");
});

test("structuredClone copies a record and the list and record inside it", async () => {
  // The copy is its own block of values: writing one does not write the other,
  // at either level the value is nested.
  const output = await agreesWithNode([
    "function g(): number {",
    "  const base = { values: [1, 2], nested: { n: 3 } };",
    "  const copy = structuredClone(base);",
    "  copy.values[0] = 9;",
    "  copy.nested.n = 7;",
    "  return base.values[0] * 100 + base.nested.n * 10 + copy.values[0] + copy.nested.n;",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "146");
});

test("encodeURIComponent writes the bytes a URI component leaves unescaped", async () => {
  const output = await agreesWithNode([
    "function g(): string {",
    "  return encodeURIComponent(`a b&c/é`);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "a%20b%26c%2F%C3%A9");
});

test("BigInt of a number written at run time is that whole number", async () => {
  const output = await agreesWithNode([
    "function g(): number {",
    "  const n = 128;",
    "  return Number(BigInt(n) >> 3n);",
    "}",
    "console.log(g());",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "16");
});

test("a class method named call is the method, not Function.prototype.call", async () => {
  // The function form is only the function form when the receiver is a
  // function value. `this.call` is the class's method.
  const source = [
    "class Counter {",
    "  private base: number;",
    "  constructor(base: number) { this.base = base; }",
    "  private call(n: number): number { return this.base + n; }",
    "  run(): number { return this.call(2); }",
    "}",
    "export function demo(): number { return new Counter(3).run(); }",
    "console.log(demo());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "5");
});

test("a loop variable shadows a boxed text of the same name", async () => {
  // The local `key` is a boxed text; the loop's `key` is the element itself.
  // Tracking the box by source name made the element read `*key` and the C
  // compiler refused a char where a string was expected.
  const output = await agreesWithNode([
    "function collect(names: string[]): string {",
    '  let key = "first";',
    '  let out = "";',
    "  for (const key of names) out += key;",
    "  return key + out;",
    "}",
    'console.log(collect(["a", "b"]));',
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "firstab");
});

test("a number is written at the digits the source asked for", async () => {
  const output = await agreesWithNode([
    "function hex(value: number): string { return value.toString(16); }",
    "function fixed(value: number): string { return value.toFixed(2); }",
    "function precision(value: number): string { return value.toPrecision(3); }",
    "console.log(hex(255), fixed(1.5), precision(1.2345));",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "ff 1.50 1.23");
});

test("a closure captures a wide number as the value it is", async () => {
  // A wide number is four limbs and a closure slot is one word, so the
  // capture travels as the dynamic value its decimal text is.
  const output = await agreesWithNode([
    "function limbs(value: u256): string {",
    "  return [0, 1, 2, 3].map((limb) => ((value >> BigInt(limb * 64)) & 0xffffffffffffffffn).toString(16)).join(`,`);",
    "}",
    "console.log(limbs(0x1234567890abcdefn));",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "1234567890abcdef,0,0,0");
});

test("a wide number left out is the zero of its four limbs", async () => {
  // A wide number is a struct, so its absence is all four limbs zero rather
  // than the null pointer a scalar or a reference is absent as.
  const source = [
    "function absent(value: u256 | null): boolean { return value === null; }",
    "function demo(): string {",
    "  const held: u256 | null = null;",
    "  return String(absent(held)) + ` ` + String(absent(5n));",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "true false", `the ${backend} backend reads an absent wide number`);
  }
});

test("the length of a walked element is the block it holds", async () => {
  // A loop element is a name the walk declares, not a buffer with a sidecar:
  // its length is the header the runtime put in front of the block.
  const output = await agreesWithNode([
    "function chunks(): number[][] {",
    "  return [[1, 2], [3]];",
    "}",
    "function total(): number {",
    "  let n = 0;",
    "  for (const chunk of chunks()) n += chunk.length;",
    "  return n;",
    "}",
    "console.log(total());",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "3");
});

test("a loop over a copied name walks the name it copied", async () => {
  // The copy of a name is dropped, and the loop's buffer is a bare string
  // rather than a value: it has to be renamed with the rest of the reads.
  const source = [
    "function total(items: number[]): number {",
    "  const pending = items;",
    "  let n = 0;",
    "  for (const item of pending) n += item;",
    "  return n;",
    "}",
    "const a = new Float64Array([1, 2, 3]);",
    "console.log(total(a));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "6", `the ${backend} backend walks the copied name`);
  }
});

test("a number in a radix keeps its sign and its fraction", async () => {
  // A whole number in base sixteen carries the leading minus of a negative
  // value, and a double is exact in a power of two: 255.5 is ff.8, and the
  // fraction of 0.1 is the bits the double holds rather than a truncation.
  const source = [
    "function hex(value: number): string { return value.toString(16); }",
    "function two(value: number): string { return value.toString(2); }",
    "function demo(): string {",
    "  return [hex(-255), hex(255.5), two(-5), hex(2 ** 63), hex(0.1)].join(` `);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "-ff ff.8 -101 8000000000000000 0.1999999999999a", `the ${backend} backend writes the radix`);
  }
});

test("a wide number in a radix carries its sign", async () => {
  // The signed wide formatter writes the magnitude with a leading minus rather
  // than the two's complement limbs a negative number is held as.
  const source = [
    "function hex(value: u256): string { return value.toString(16); }",
    "function demo(): string {",
    "  const negative: i256 = -255n;",
    "  return hex(0x1234n) + ` ` + negative.toString(16) + ` ` + negative.toString(2);",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "1234 -ff -11111111", `the ${backend} backend writes a wide radix`);
  }
});

test("a copy in one branch is not the copy of another", async () => {
  // Two branches each declare `held` over a different name. The copy is the
  // binding of the block it is declared in, so the loop and the reads of one
  // branch never name the value the other branch copied.
  const source = [
    "function pick(flag: boolean, a: number[], b: number[]): number {",
    "  let n = 0;",
    "  if (flag) { const held = a; for (const x of held) n += x; }",
    "  else { const held = b; for (const x of held) n += x * 10; }",
    "  const held = b;",
    "  return n + held[0];",
    "}",
    "const a = new Float64Array([1, 2]);",
    "const b = new Float64Array([3, 4]);",
    "console.log(pick(true, a, b), pick(false, a, b));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "6 73", `the ${backend} backend keeps each branch's copy`);
  }
});

test("a walk over a dynamic value reads the elements the runtime holds", async () => {
  // A `for..of` over a value the read could not type walks the runtime's
  // dynamic array. The C backend wrote `values[i]` on the handle the array is,
  // which subscripted a double; the element is the value the runtime holds at
  // the index, read at the type the loop states.
  const source = [
    "function total(document: string): number {",
    "  const values: any = JSON.parse(document);",
    "  let sum = 0;",
    "  for (const value of values) sum += value;",
    "  return sum;",
    "}",
    "console.log(total(`[1, 2, 3]`));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "6");
});

test("a counted loop's bound reads the index it declares", async () => {
  // The index is in scope in the loop's bound, and the C backend writes the
  // bound into a temporary above the `for`. A bound that reads the index cannot
  // be hoisted there: the temporary named a variable the `for` had not declared
  // yet, which was the self-build's `verifyCandidate` loop.
  const source = [
    "function first(size: number): number {",
    "  let count = 0;",
    "  for (let offset = 0; offset < size + offset - offset; offset += 1) count += 1;",
    "  return count;",
    "}",
    "console.log(first(5));",
    "",
  ].join("\n");
  // The C backend is the self-build's, and the machine backend's counted
  // loop holds its bound in a register of its own; a bound that reads the
  // counter it is testing is the separate machine slice.
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "5", "the C backend reads the index in the bound");
});

test("a compound loop condition is the while loop it is", async () => {
  // `for (i = 0; i < n && at + i < total; i++)` is two conditions joined by
  // `&&`, not a counted loop whose bound is `n && ...`. Reading the bound as a
  // whole expression made the loop stop at the truth the condition answered:
  // it ran one turn instead of five.
  const source = [
    "function first(size: number, at: number, total: number): number {",
    "  let count = 0;",
    "  for (let offset = 0; offset < size && at + offset < total; offset += 1) count += 1;",
    "  return count;",
    "}",
    "console.log(first(10, 2, 7));",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(source, {}, backend);
    assert.equal(output.trim(), "5", `the ${backend} backend joins the conditions`);
  }
});

test("a module map a function writes is read and written through its getter", async () => {
  // The map is state the module holds, not a constant: the first read makes it
  // and every later call reads the same one.
  const output = await agreesWithNode([
    "const cache: Map<string, number> = new Map<string, number>();",
    "export function remember(key: string, value: number): number {",
    "  const known = cache.get(key);",
    "  if (known !== undefined) return known;",
    "  cache.set(key, value);",
    "  return value;",
    "}",
    "console.log(remember(`a`, 3) + remember(`a`, 5));",
    "",
  ].join("\n"));
  assert.equal(output.trim(), "6");
});

test("a dynamic list written into a named list field is read as the block it is", async () => {
  // `put` writes the field through a key the read cannot name, so the write
  // crosses the runtime's dynamic setter. The field is declared `Item[]`, and
  // a dynamic list of records written into it has to become the compiled block
  // of the pointers those records are; stored as the dynamic handle it was,
  // the typed read loaded the handle as a block and refused a pointer the
  // runtime did not make.
  const source = [
    "interface Item { n: number }",
    "class Box { items: Item[] = []; }",
    "function put(box: any, key: string, value: any): void {",
    "  box[key] = value;",
    "}",
    "function demo(): string {",
    "  const box = new Box();",
    "  const dynamic: any[] = [];",
    "  dynamic.push({ n: 1 });",
    "  dynamic.push({ n: 2 });",
    "  put(box, `items`, dynamic);",
    "  const held = box as Box;",
    "  const items = held.items;",
    "  const first = items[0];",
    "  const second = items[1];",
    "  return `${items.length} ${first.n} ${second.n}`;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "2 1 2");
});

test("an absent text is not a string the typeof guard accepts", async () => {
  // A union of a text and an absent member has no member the value model can
  // hold: the absent text is no pointer, and boxing it as the empty string
  // made `typeof` answer string. The union is the dynamic value, and the boxed
  // absence is the null handle the guard tests against.
  const source = [
    "interface Held { name?: string }",
    "function pick(value: string | undefined): string {",
    "  return typeof value === `string` ? value : `none`;",
    "}",
    "function demo(held: Held): string {",
    "  return pick(held.name);",
    "}",
    "console.log(demo({ name: `x` }), demo({}));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "x none");
});

test("a field read of an absent value answers absence", async () => {
  // `record["model"]` over an absent record is the absent field, not a
  // dictionary the runtime did not make. A build reads the previous record
  // before it knows whether one is there.
  const source = [
    "function read(value: any): string {",
    "  const field = value[`model`];",
    "  return field === undefined ? `none` : String(field);",
    "}",
    "console.log(read({}), read({ model: `x` }));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "none x");
});

test("a cast to an optional text is the handle a typeof guard tests", async () => {
  // `field as string | undefined` names the dynamic handle, not the text the
  // read was laid out as: the absent field is no pointer, and the `typeof`
  // guard has to tell the two apart at run time.
  const source = [
    "interface Held { name?: string }",
    "function demo(held: Held): string {",
    "  const value = held.name as string | undefined;",
    "  return typeof value === `string` ? value : `none`;",
    "}",
    "console.log(demo({ name: `x` }), demo({}));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "x none");
});

test("an absent dynamic written into a text field is the absence it was", async () => {
  // A record field declared text holds the null pointer for a dynamic value
  // that is absent: rendering it as the text "null" makes the field read as a
  // string that is always there, and the truth of it is not the absence.
  const source = [
    "interface R { s: string }",
    "function make(v: any): R { return { s: v }; }",
    "function demo(v: any): string {",
    "  const r = make(v);",
    "  return r.s ? r.s : `none`;",
    "}",
    "console.log(demo(`x`), demo(null));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "x none");
});

test("a tuple is indexed by the pair fields it is held as", async () => {
  // A tuple is the pair record `first`/`second` at run time. `pair[0]` used
  // to read the pair's address as an array handle, which answered nothing the
  // pair held.
  const source = [
    "interface Entry { params: readonly (readonly [string, string])[] }",
    "function demo(): string {",
    "  const entries: Entry = { params: [[`a`, `b`], [`c`, `d`]] };",
    "  let out = ``;",
    "  for (const param of entries.params) out += `${param[0]}${param[1]}`;",
    "  return out;",
    "}",
    "console.log(demo());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "abcd");
});

test("an interface method is a field of the object it is called on", async () => {
  // A call through an interface reads the method from the record by name. The
  // class object carried no method field, so the read found nothing and the
  // call entered a null closure.
  const source = [
    "interface Greeter { greet(name: string): string }",
    "class English implements Greeter {",
    "  greet(name: string): string { return `hi ${name}`; }",
    "}",
    "function use(g: Greeter): string { return g.greet(`x`); }",
    "console.log(use(new English()));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "hi x");
});

test("a method read by name is called with the receiver its field holds", async () => {
  // `fieldOf(target, "method").call(target, a, b)` names a method through a
  // dynamic read and then calls it. The field read carries no function type,
  // so the call used to pass the receiver as an extra argument and read every
  // parameter as `any`: the method's own parameters are the declaration's.
  const source = [
    "interface T { lit(text: string, type: string): string }",
    "class D implements T { lit(text: string, type: string): string { return `${text}/${type}`; } }",
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "class E {",
    "  private t: T;",
    "  constructor(t: T) { this.t = t; }",
    "  run(): string { return (fieldOf(this.t, `lit`) as (...args: any[]) => any).call(this.t, `a`, `b`); }",
    "}",
    "console.log(new E(new D()).run());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "a/b");
});

test("a member method call reads the method's parameters past a rest assertion", async () => {
  // `(this.target.print as (...args: unknown[]) => string[])(value, ...)` is a
  // direct member call. The assertion is a cast: the field's declaration
  // states the parameters, and a trailing argument past the arity is ignored
  // as JavaScript ignores it.
  const source = [
    "interface T { n: number }",
    "interface P { print(value: string, type: T, kind: string, bigint: boolean, style: string): string }",
    "class D implements P {",
    "  print(value: string, type: T, kind: string, bigint: boolean, style: string): string {",
    "    return `${value}|${type.n}|${kind}|${bigint}|${style}`;",
    "  }",
    "}",
    "class E {",
    "  private p: P;",
    "  constructor(p: P) { this.p = p; }",
    "  run(): string { return (this.p.print as unknown as (...args: unknown[]) => string)(`v`, { n: 3 }, `k`, true, `s`, undefined); }",
    "}",
    "console.log(new E(new D()).run());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c", true, false);
  assert.equal(output.trim(), "v|3|k|true|s");
});

test("a dynamic object cast to a record reads a named reference field as its pointer", async () => {
  // The view a cast builds copies each field from the dynamic object to the
  // record layout. A named reference field is the pointer the handle names,
  // not the handle's bits: the view wrote the double the handle is, and the
  // reader took those bits for an address.
  const output = await agreesWithNode([
    "interface Inner { n: number }",
    "interface Outer { path: string; inner: Inner; count: number }",
    "function read(value: any): number {",
    "  const outer = value as Outer;",
    "  return outer.inner.n + outer.count;",
    "}",
    "function run(): number {",
    "  const inner = { n: 7 };",
    "  const value: any = { path: `x`, inner, count: 3 };",
    "  return read(value);",
    "}",
    "console.log(run());",
    "",
  ].join("\n"), {}, "c");
  assert.equal(output.trim(), "10");
});

test("an absent union field read by name is the nothing it was written as", async () => {
  // `fieldOf(n, "v")` reads a field the object laid out as a union of record
  // shapes. A null written there is the zero word, and the view of a record
  // the read builds has to answer no record rather than an empty one: an
  // empty record is a value, and the program would take the arm that reads it.
  const source = [
    "type U = { k: \"a\"; a: number } | { k: \"b\"; b: number };",
    "interface Node { k: string; v: U | null }",
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "function makeNone(): Node { return { k: \"leaf\", v: null }; }",
    "function makeSome(): Node { return { k: \"leaf\", v: { k: \"b\", b: 2 } }; }",
    "function read(n: Node): string {",
    "  const v = fieldOf(n, \"v\") as U | null;",
    "  if (v === null) return \"none\";",
    "  return String(fieldOf(v, \"k\"));",
    "}",
    "console.log(read(makeNone()));",
    "console.log(read(makeSome()));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "none\nb");
});

test("a short circuit does not read a field of the value it skipped", async () => {
  // The deciding arm of `&&` and `||` is read once where the operator is. It
  // used to be hoisted into the enclosing block, so the left arm of the `||`
  // inside this `&&` ran on a turn the `&&` had already skipped, and reading
  // `base.k` of an object without a base faulted where the source reads
  // nothing.
  const source = [
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "function check(value: any): boolean {",
    "  return fieldOf(value, \"k\") === \"member\" && fieldOf(value, \"base\").k === \"ident\" && (fieldOf(value, \"base\").name === \"this\" || fieldOf(value, \"base\").name === \"self\") && fieldOf(value, \"more\") !== null;",
    "}",
    "console.log(check({ k: \"member\", base: { k: \"ident\", name: \"this\" }, more: 1 }));",
    "console.log(check({ k: \"call\" }));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "true\nfalse");
});

test("a short circuit does not run an inlined callee it skipped", async () => {
  // A pure callee is written in front of its call so the rounds after it see
  // what the body computed. A call in the right arm of `&&` is not read on a
  // turn the left arm skipped, so moving its body in front of the statement
  // read `value.kind` of the null the guard had already refused. The call is
  // left where the source wrote it.
  const source = [
    "type Shape = { kind: string };",
    "function isRef(value: Shape): boolean { return value.kind === \"ref\"; }",
    "function check(value: Shape | null): boolean { return value !== null && isRef(value); }",
    "console.log(check(null));",
    "console.log(check({ kind: \"ref\" }));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "false\ntrue");
});

test("a text short circuit runs its arms once, and only the arm it takes", async () => {
  // A number beside a text is the test and the text is the value, so the arm
  // is converted to text as it answers. The deciding arm used to be converted
  // before the test, which ran a call in it a second time, and the arm the
  // short circuit skipped was converted too.
  const source = [
    "function next(): number { console.log(\"next\"); return 0; }",
    "function later(): number { console.log(\"later\"); return 1; }",
    "function fallback(): string { return (next() || \"fallback\") as string; }",
    "console.log(fallback());",
    "function skipped(): string { return (\"fallback\" || later()) as string; }",
    "console.log(skipped());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "next\nfallback\nfallback");
});

test("a field a dictionary does not hold is the absence the source tests", async () => {
  // A missing key answers the null handle the language calls undefined, not a
  // NaN: a NaN is a number the source can hold, and `field !== undefined` was
  // true for it, so a read of a field a record does not lay out took the arm
  // that used it. The number conversion of the absence is still NaN, as the
  // source's Number(undefined) is.
  const source = [
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "const missing = fieldOf({}, \"n\");",
    "const held = fieldOf({ n: 2 }, \"n\");",
    "console.log(Number(missing));",
    "console.log(missing !== undefined ? \"present\" : \"absent\");",
    "console.log(held !== undefined ? \"present\" : \"absent\");",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "NaN\nabsent\npresent");
});

test("a coalesce arm read at a record is the pointer the use declares", async () => {
  // `(fields["selectedCandidates"] ?? {}) as Record<string, string>` decides on
  // a dynamic field read: the arm is the record the cast names, and the C
  // emitter binds it at that pointer. Binding the double a dynamic value is
  // carried in wrote a number where the arm's use read a record pointer.
  const source = [
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "function line(build: any): string {",
    "  const fields = build as Record<string, unknown>;",
    "  const selected = (fields[\"selectedCandidates\"] ?? {}) as Record<string, string>;",
    "  const names = Object.keys(selected);",
    "  return names.length === 0 ? \"-\" : names.map((name) => `${name}#${String(fieldOf(selected, name))}`).join(\",\");",
    "}",
    "console.log(line({ selectedCandidates: { a: \"1\", b: \"2\" } }));",
    "console.log(line({}));",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "a#1,b#2\n-");
});

test("a field read of a record cast written where it is used is the pointer", async () => {
  // `(fieldOf(holder, "box") as Box).value` reads the field of the cast without
  // a name in between. The cast's value is the pointer the record is, not the
  // double a dynamic field is carried in, and the read is what says so.
  const source = [
    "function fieldOf(value: unknown, key: string): unknown {",
    "  return (value as Record<string, unknown>)[key];",
    "}",
    "class Box { value: number = 7; }",
    "class Holder { box: Box = new Box(); }",
    "function read(): number {",
    "  const holder = new Holder();",
    "  return (fieldOf(holder, `box`) as Box).value;",
    "}",
    "console.log(read());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "7");
});

test("a field read of an awaited record is the record the await answers", async () => {
  // `fieldOf(await info(), "size")` reads a field of the record an await
  // answers. The value is the record view the use names, and reading it asks
  // for no handle: asking a second time handed the pointer where the runtime
  // takes the double a dynamic value is carried in.
  const source = [
    "class Info { size: number = 3 }",
    "async function info(): Promise<Info> { return new Info(); }",
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "async function size(): Promise<number> { return Number(fieldOf(await info(), \"size\")); }",
    "console.log(await size());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "3");
});

test("a field held at an unshaped reference is the dynamic word it holds", async () => {
  // The field a union-typed property writes is laid out as `ref<any>`: the
  // record holds the dynamic word itself, not the address of a pointer. Reading
  // it as a pointer followed the handle's payload as an address and answered
  // nothing.
  const source = [
    "type U = { k: \"a\" } | { k: \"b\"; n: number };",
    "interface Box { v: U | null }",
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "export function read(): string {",
    "  const box: Box = { v: { k: \"b\", n: 2 } };",
    "  const v = fieldOf(box, \"v\");",
    "  return v === null ? \"none\" : String(fieldOf(v, \"n\"));",
    "}",
    "console.log(read());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "2");
});

test("an array argument's length is bound in the call, not the statement", async () => {
  // `flag ? slots(1).map(double) : []` passes the array `slots(1)` answers to
  // `map` with its length. The length is read from a binding of that value, and
  // the binding belongs to the call: in the statement it ran on the arm the
  // conditional does not take.
  const source = [
    "function slots(n: number): number[] { console.log(\"slots\"); return [n]; }",
    "function double(x: number): number { return x * 2; }",
    "function pick(flag: boolean): number[] {",
    "  return flag ? slots(1).map(double) : [];",
    "}",
    "console.log(pick(false).length);",
    "console.log(pick(true).length);",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "0\nslots\n1");
});

test("a typed list written through a dynamic field is the block its declaration names", async () => {
  // The optimizer writes a rebuilt statement list through `setFieldOn`, whose
  // parameters are untyped, and the field is declared `Item[]`. Boxing the list
  // as a dynamic array used to box each record pointer as a number, so the
  // field's compiled reader found no records there. The word a list of names is
  // boxed from is the declared element's, and the write lays it back down as
  // the block of those pointers.
  const source = [
    "class Item { n: number = 0; }",
    "class Box { items: Item[] = []; }",
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "function setFieldOn(value: any, key: string, next: any): void { value[key] = next; }",
    "export function rewrite(box: Box): number {",
    "  const held = fieldOf(box, \"items\");",
    "  const rebuilt: Item[] = [];",
    "  for (const item of held) rebuilt.push(item);",
    "  setFieldOn(box, \"items\", rebuilt);",
    "  return box.items.length + box.items[1].n;",
    "}",
    "export function run(): number {",
    "  const box = new Box();",
    "  const first = new Item();",
    "  first.n = 1;",
    "  const second = new Item();",
    "  second.n = 2;",
    "  box.items = [first, second];",
    "  return rewrite(box);",
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "4");
});

test("a typed list of texts written through a dynamic field is the block its declaration names", async () => {
  // The same write as the test above, with texts rather than records. A text's
  // word is the pointer to its bytes, not a handle, so laying the boxed list
  // down through the reference path stored the boxed array's own address and
  // the field's reader measured that as a list of text pointers.
  const source = [
    "class Box { names: string[] = []; }",
    "function fieldOf(value: any, key: string): any { return value[key]; }",
    "function setFieldOn(value: any, key: string, next: any): void { value[key] = next; }",
    "export function rewrite(box: Box): string {",
    "  const held = fieldOf(box, \"names\");",
    "  const rebuilt: string[] = [];",
    "  for (const name of held) rebuilt.push(name);",
    "  setFieldOn(box, \"names\", rebuilt);",
    "  return box.names.join(\",\");",
    "}",
    "export function run(): string {",
    "  const box = new Box();",
    "  box.names = [\"a\", \"bc\"];",
    "  return rewrite(box);",
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  const output = await agreesWithNode(source, {}, "c");
  assert.equal(output.trim(), "a,bc");
});

test("a recursive remove unlinks a symbolic link and keeps its target", async () => {
  // `rm` on a link removes the link. Following the link emptied the directory
  // it named and left the link itself, which is the opposite of what the
  // source says a remove is.
  const directory = await scratch("blaze-symlink-");
  const target = join(directory, "target");
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "keep.txt"), "keep", "utf8");
  const link = join(directory, "link");
  await symlink(target, link);
  const source = [
    "export function run(): string {",
    `  fs.rmSync(\`${link}\`, 1);`,
    `  return \`\${fs.existsSync(\`${link}\`)} \${fs.existsSync(\`${target}/keep.txt\`)}\`;`,
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  for (const backend of ["c", "machine"] as const) {
    const { binary } = await build(source, backend, {}, false);
    const output = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(output.code, 0, `the ${backend} backend exits cleanly: ${output.stderr}`);
    assert.equal(output.stdout.trim(), "0 1", `the ${backend} backend removes the link and keeps the target`);
  }
});

test("a file holding a zero byte is read and written whole", async () => {
  // A text carries its length, and a file is the bytes it holds, including the
  // zero bytes in them. Measuring either with strlen stopped at the first zero
  // and wrote or read a prefix of the file.
  const directory = await scratch("blaze-zero-byte-");
  const input = join(directory, "input.bin");
  const output = join(directory, "output.bin");
  await writeFile(input, Buffer.from([0x61, 0x00, 0x62]));
  const source = [
    "export function run(): string {",
    `  const text = fs.readFileSync(\`${input}\`, \`utf8\`) as string;`,
    `  fs.writeFileSync(\`${output}\`, text);`,
    "  return `${text.length}`;",
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", {}, false);
  const printed = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(printed.code, 0, `the program exits cleanly: ${printed.stderr}`);
  assert.equal(printed.stdout.trim(), "3", "the text holds three bytes");
  const bytes = await readFile(output);
  assert.deepEqual([...bytes], [0x61, 0x00, 0x62], "the file holds the bytes the text holds");
});

test("a command whose child fills both pipes completes on the program path", async () => {
  // The program's `runCommand` runner writes its input beside reading the two
  // output streams. Writing the whole input first deadlocks against a child
  // that fills its output pipe before reading stdin, and a blocking input
  // pipe hangs as soon as the input is larger than the pipe's capacity.
  const big = "x".repeat(200000);
  const source = [
    "export function run(): number {",
    "  const text = fs.readFileSync(`input.txt`, `utf8`) as string;",
    '  const result = runCommand("yes x | head -c 200000; cat >/dev/null; printf done", text, 10000, "");',
    "  return result.length;",
    "}",
    "console.log(run());",
    "",
  ].join("\n");
  const { binary } = await build(source, "c", { "input.txt": big }, false, false, false);
  const printed = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(printed.code, 0, `the program exits cleanly: ${printed.stderr}`);
  assert.equal(printed.stdout.trim(), "700075", "the child drained both its input and its output");
});

test("a primitive wrapper instanceof test is false for language values", async () => {
  // The subset has no boxed String, Number or Boolean objects: a text is the
  // primitive, and a number is the number. Folding all three tests to "the
  // value is there" sent every object down the wrapper branch of a JSON walk.
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(
      [
        "function tag(value: unknown): string {",
        "  if (value instanceof String || value instanceof Number || value instanceof Boolean) return `boxed`;",
        "  return `plain`;",
        "}",
        "console.log(tag(`x`), tag(1), tag({ a: 1 }), tag([1]));",
        "",
      ].join("\n"),
      {},
      backend,
    );
    assert.equal(output, "plain plain plain plain\n", `the ${backend} backend keeps wrapper tests false`);
  }
});

test("a typed empty list keeps its element type through array annotations", async () => {
  // `number[]` is the annotation the program reads for an empty block: the
  // suffix was erased, so the declaration was checked as a bare number and the
  // empty list was rebuilt as a dynamic array whose length could not be read.
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(
      [
        "function count(x: number): number {",
        "  const values: number[] = [];",
        "  values.push(x);",
        "  return values.length;",
        "}",
        "const a: number[] = [];",
        "console.log(a.length, count(3));",
        "",
      ].join("\n"),
      {},
      backend,
    );
    assert.equal(output, "0 1\n", `the ${backend} backend reads the length of an empty typed list`);
  }
});

test("an absent optional field renders undefined while null renders null", async () => {
  // A conditional spread that writes nothing leaves the field undefined, and
  // an explicit null writes the boxed null value. String and interpolation see
  // the two words the source does, which the compiler's own optional checks
  // rely on.
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(
      [
        "interface P { name: string; type: string | null; default?: unknown }",
        "function fieldOf(value: unknown, key: string): any { return (value as Record<string, unknown>)[key]; }",
        "function make(omitted: unknown): P {",
        '  return { name: "a", type: null, ...(omitted === undefined ? {} : { default: omitted }) };',
        "}",
        "function demo(): string {",
        "  const a = make(undefined);",
        "  const b = make(7);",
        '  return `${String(fieldOf(a, "type"))}|${String(fieldOf(a, "default"))}|${String(fieldOf(b, "type"))}|${String(fieldOf(b, "default"))}`;',
        "}",
        "console.log(demo());",
        "",
      ].join("\n"),
      {},
      backend,
    );
    assert.equal(output, "null|undefined|null|7\n", `the ${backend} backend keeps undefined distinct from null`);
  }
});

test("a record crossing a dynamic boundary keeps its identity and field writes land", async () => {
  // The view of a record at the layout it already has is that record, not a
  // copy, and a dynamic write of a number stores the number rather than the
  // boxed handle's bits. A copied view lost the write and a boxed write left
  // the field holding a handle as a double.
  for (const backend of ["c", "machine"] as const) {
    const output = await agreesWithNode(
      [
        "interface Box { value: number }",
        "function fieldOf(value: any, key: any): any { return value[key]; }",
        "function setField(value: any, key: string, next: any): void { value[key] = next; }",
        "function make(): Box { return { value: 1 }; }",
        "function first(items: any): Box { return (fieldOf(items, 0) as unknown) as Box; }",
        "function demo(): number {",
        "  const box = make();",
        "  const list = [box];",
        "  const item = first(list);",
        '  setField(item, "value", 7);',
        "  return box.value;",
        "}",
        "console.log(demo());",
        "",
      ].join("\n"),
      {},
      backend,
    );
    assert.equal(output, "7\n", `the ${backend} backend writes the record the view names`);
  }
});

test("a structural clone keeps text and nested record fields", async () => {
  // Cloning through a dynamic object rebuilds nested records from the layout
  // registered under the field type, and the text conversion reads the
  // registered string handle a record field carries.
  const output = await agreesWithNode(
    [
      "interface Slot { kind: string; name: string }",
      "interface Box { k: string; slot: Slot; line: number }",
      "function copy(node: Box): Box {",
      "  const made: Record<string, unknown> = {};",
      "  for (const name of Object.keys(node)) made[name] = (node as unknown as Record<string, unknown>)[name];",
      "  return made as unknown as Box;",
      "}",
      'function makeOne(): Box { return { k: "let", slot: { kind: "value", name: "x" }, line: 7 }; }',
      "function demo(): string {",
      "  const one = makeOne();",
      "  const two = copy(one);",
      "  return `${two.k} ${two.slot.name} ${two.line}`;",
      "}",
      "console.log(demo());",
      "",
    ].join("\n"),
    {},
    "c",
  );
  assert.equal(output, "let x 7\n", "the C backend keeps the cloned fields");
});

test("a loop over a dynamic list keeps the elements it holds", async () => {
  // `chunks: any` is a dynamic list: its elements are the words it holds, not
  // numbers. Formatting each element as a number turned every text chunk into
  // `0` while the store laid its JSON down.
  const output = await agreesWithNode(
    [
      "function join(chunks: any): string {",
      "  let batch = ``;",
      "  for (const chunk of chunks) batch += chunk;",
      "  return batch;",
      "}",
      "function demo(): string { return join([`a`, `b`, `c`]); }",
      "console.log(demo());",
      "",
    ].join("\n"),
    {},
    "c",
  );
  assert.equal(output, "abc\n", "the C backend reads the dynamic list's elements");
});
