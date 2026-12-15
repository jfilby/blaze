/**
 * The host boundary, held by a test.
 *
 * A compiler that runs on a native runtime cannot import a Node module. The
 * compiler asks `core/platform.ts` for a host service instead, and that module
 * answers from `core/platform-node.ts`, which is the one file allowed to name a
 * Node module. This test keeps a new `node:` import out of every other source.
 *
 * The check parses the file rather than matching its text: the WASM host
 * runtime is written as a string that holds `import { readFileSync } from
 * "node:fs"`, and that string is a program the compiler writes, not a module
 * the compiler imports.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { parseArgs as nodeParseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readdirEntries, stat, statOrNull } from "../core/platform.ts";

const COMPILER_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The one source that may name the Node modules the compiler runs on. */
const ADAPTER = "core/platform-node.ts";

/** The directories that hold no compiler binary. */
const NOT_COMPILER: ReadonlySet<string> = new Set(["node_modules", ".blaze", "test", "bench", "scratch"]);

/** Every compiler source, as a path relative to the package. */
async function compilerSources(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : 1));
    for (const entry of entries) {
      if (NOT_COMPILER.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".ts")) {
        found.push(relative(COMPILER_ROOT, path).split(sep).join("/"));
      }
    }
  };
  await walk(COMPILER_ROOT);
  return found;
}

/** The Node modules one source imports, as every form of import states them. */
function nodeImports(path: string, source: string): string[] {
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const modules: string[] = [];
  const add = (specifier: ts.Node | undefined): void => {
    if (specifier !== undefined && ts.isStringLiteral(specifier) && specifier.text.startsWith("node:")) {
      modules.push(specifier.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(callee) && callee.text === "require";
      if ((dynamic || required) && node.arguments.length > 0) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return modules;
}

test("the boundary scan sees every form of import and not a string that spells one", () => {
  const source = [
    'import { readFileSync } from "node:fs";',
    'export { spawn } from "node:child_process";',
    'import path = require("node:path");',
    'const os = import("node:os");',
    'const util = require("node:util");',
    'const held = `import { createHash } from "node:crypto"`;',
    "",
  ].join("\n");
  assert.deepEqual(nodeImports("sample.ts", source), [
    "node:fs",
    "node:child_process",
    "node:path",
    "node:os",
    "node:util",
  ]);
});

test("the compiler names a Node module only in the platform adapter", async () => {
  const offenders: string[] = [];
  for (const path of await compilerSources()) {
    if (path === ADAPTER) continue;
    const source = await readFile(join(COMPILER_ROOT, path), "utf8");
    const modules = nodeImports(path, source);
    if (modules.length > 0) offenders.push(`${path}: ${modules.join(", ")}`);
  }
  assert.deepEqual(offenders, [], "import a host service from core/platform.ts, not from a Node module");
});

test("the platform adapter is the file the boundary names", async () => {
  const sources = await compilerSources();
  assert.ok(sources.includes(ADAPTER), "the adapter is part of the compiler");
  const adapter = await readFile(join(COMPILER_ROOT, ADAPTER), "utf8");
  assert.ok(nodeImports(ADAPTER, adapter).length > 0, "the adapter is where the Node modules are named");
  const boundary = await readFile(join(COMPILER_ROOT, "core/platform.ts"), "utf8");
  assert.deepEqual(nodeImports("core/platform.ts", boundary), [], "the platform interface names no host module");
});

test("a directory entry answers the two questions the compiler asks of it", async () => {
  // The entry a listing answers is `DirectoryEntry`, the shape the boundary
  // states, so a source that asks whether an entry is a file reads the same
  // answer a native adapter gives without the host's type crossing with it.
  const entries = await readdirEntries(COMPILER_ROOT);
  const entry = entries.find((one) => one.name === "cli.ts");
  assert.ok(entry !== undefined, "the compiler's own entry is listed");
  assert.equal(entry.isFile(), true);
  assert.equal(entry.isDirectory(), false);
  const info = await stat(join(COMPILER_ROOT, "cli.ts"));
  assert.ok(info.size > 0, "the size of a file the compiler reads is its bytes");
  assert.equal(info.isFile(), true);
  assert.equal(info.isDirectory(), false);
});

test("a stat of a path that is not there answers the absence", async () => {
  // A build asks whether a cache entry exists before it makes one. The answer
  // is the absence, not a failure a caller has to catch: a native adapter that
  // raised here ended a build on the first cache miss.
  assert.equal(await statOrNull(join(COMPILER_ROOT, "a-file-no-build-made")), null);
  const info = await statOrNull(join(COMPILER_ROOT, "cli.ts"));
  assert.ok(info !== null, "a file that is there is answered");
  assert.ok(info.size > 0, "with the size the caller asks for");
  assert.equal(info.isFile(), true);
});

test("the native file services refuse a missing path with Node-shaped codes", () => {
  const adapter = new URL("../core/platform-native.ts", import.meta.url).href;
  const script = `
    const messages = [];
    globalThis.hostWriteError = (text) => messages.push(text);
    globalThis.readTextFile = () => "";
    globalThis.fs = {
      existsSync: () => 0,
      fileKindSync: () => 0,
      dirCountSync: () => -1,
      fsyncPath: () => 0,
      rmSync: () => 0,
      readFileSync: () => 0,
    };
    const platform = await import(${JSON.stringify(adapter)});
    const results = {};
    for (const [name, call] of Object.entries({
      readFile: () => platform.readFile("/missing"),
      readFileSync: () => platform.readFileSync("/missing"),
      stat: () => platform.stat("/missing"),
      readdir: () => platform.readdir("/missing"),
      rm: () => platform.rm("/missing", false, false),
      sync: async () => {
        const handle = await platform.open("/missing", "r");
        await handle.sync();
      },
    })) {
      try {
        await call();
        results[name] = { thrown: false };
      } catch (error) {
        results[name] = { thrown: true, code: error.code, message: error.message };
      }
    }
    console.log(JSON.stringify(results));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  const results = JSON.parse(output) as Record<string, { thrown: boolean; code?: string; message?: string }>;
  for (const [name, result] of Object.entries(results)) {
    assert.equal(result.thrown, true, `${name} refuses a missing path`);
    assert.equal(result.code, "ENOENT", `${name} carries ENOENT`);
    assert.match(result.message ?? "", /\/missing/, `${name} names the path`);
  }
});

test("the native parseArgs agrees with node:util across short clusters and values", () => {
  const options = {
    verbose: { type: "boolean" as const, short: "v" },
    output: { type: "string" as const, short: "o" },
    force: { type: "boolean" as const, short: "f" },
    name: { type: "string" as const },
  };
  const corpus = [
    ["-v"],
    ["-vo", "x"],
    ["-vox"],
    ["-ov"],
    ["-o", "x"],
    ["-ox"],
    ["-o=x"],
    ["--output", "x"],
    ["--output=x"],
    ["--output="],
    ["--output", "-v"],
    ["-o", "-v"],
    ["--output", "--force"],
    ["-vx"],
    ["-"],
    ["--", "-v"],
    ["missing"],
    ["--unknown"],
    ["--force=true"],
    ["-vf"],
    ["-fv"],
    ["-vvo", "x"],
    ["-o"],
    ["--verbose", "x"],
    ["x", "-v"],
    ["-o", "-"],
    ["--output", "-"],
    ["--output", "--"],
    ["-o", "--"],
    ["-vo"],
    ["-v", "-o"],
    ["-vof", "x"],
    ["-fvo", "x"],
    ["-oxtra"],
    ["-o", ""],
    ["--output", ""],
    ["-v", "-v"],
    ["-o", "a", "-o", "b"],
  ];
  // The native adapter is outside the Node typecheck, so load it in a child
  // the same way the compiled compiler would run its own module.
  const adapter = new URL("../core/platform-native.ts", import.meta.url).href;
  const script = `
    const { parseArgs } = await import(${JSON.stringify(adapter)});
    const input = JSON.parse(process.argv[1]);
    const results = [];
    for (const args of input) {
      try { results.push({ ok: true, value: parseArgs(args, ${JSON.stringify(options)}) }); }
      catch { results.push({ ok: false }); }
    }
    console.log(JSON.stringify(results));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(corpus)], { encoding: "utf8" });
  const native = JSON.parse(output) as Array<{ ok: boolean; value?: unknown }>;
  for (let at = 0; at < corpus.length; at += 1) {
    const args = corpus[at] as string[];
    const ours = native[at] as { ok: boolean; value?: unknown };
    let theirs: unknown;
    let theirsFailed = false;
    try {
      theirs = nodeParseArgs({ args, options, allowPositionals: true });
    } catch {
      theirsFailed = true;
    }
    assert.equal(!ours.ok, theirsFailed, `refusal differs for ${JSON.stringify(args)}`);
    if (ours.ok) {
      assert.deepEqual(ours.value, JSON.parse(JSON.stringify(theirs)), `value differs for ${JSON.stringify(args)}`);
    }
  }
});
