import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_TARGET } from "../core/target.ts";
import type { FunctionContract } from "../core/types.ts";
import type { SemanticFunction } from "../core/semantic-ir.ts";
import { runtimeHeaderSource } from "../runtime/abi.ts";
import { inspectObject } from "../toolchain/assembler.ts";
import { C_KEYWORDS, cEscape, cHeaderNames, cMemberName, cSymbolLabel, cSymbolName } from "../toolchain/c-names.ts";
import { compileC, cSignature } from "../toolchain/csource.ts";
import { compileFunctionC, generateFunctionC } from "../toolchain/ir-c.ts";
import { buildObject } from "../toolchain/ir-machine.ts";
import { generateHarness } from "../toolchain/linker.ts";
import { body } from "./definition.ts";
import { scratch } from "./scratch.ts";

const RESERVED = { ...C_KEYWORDS, ...cHeaderNames() };

function contractFor(symbol: string): FunctionContract {
  return {
    version: "1",
    function: { name: symbol, symbol, params: [], returns: "text" },
    requires: [],
    ensures: ["result == `ok`"],
    memory: { reads: [], writes: [], aliasing: [] },
    effects: [],
    numeric: { floatingPoint: "ieee754", rounding: "nearest", fastMath: false },
    optimize: { primary: "throughput" },
    definition: body([]),
  };
}

function functionFor(symbol: string): SemanticFunction {
  return {
    name: symbol,
    symbol,
    params: [],
    returns: { kind: "primitive", name: "f64" },
    requires: [],
    ensures: [],
    effects: [],
    allocates: false,
    prints: false,
    readsArgv: false,
    objects: {},
    calls: [],
    entry: {
      id: "entry",
      statements: [],
      releases: [],
      terminator: { k: "return", value: { k: "const", type: { kind: "primitive", name: "f64" }, text: "7" } },
    },
  };
}

test("C escaping is injective across reserved names and its own namespace", () => {
  const renamed = cEscape("rename", RESERVED);
  assert.notEqual(renamed, "rename");
  assert.equal(cEscape("rename_", RESERVED), "rename_");
  assert.notEqual(renamed, cEscape("rename_", RESERVED));
  assert.equal(cEscape("ordinary", RESERVED), "ordinary");

  const collidingReserved: Record<string, true> = { ...RESERVED, [renamed]: true };
  assert.equal(cEscape("rename", collidingReserved), `${renamed}_`);
  assert.notEqual(cEscape(renamed, collidingReserved), cEscape("rename", collidingReserved));

  const namespaceNames = ["blaze_helper", "blaze_rt_initialize", "__asm__", "__attribute__", renamed];
  const escaped = namespaceNames.map((name) => cEscape(name, RESERVED));
  assert.equal(new Set(escaped).size, escaped.length);
  for (let index = 0; index < namespaceNames.length; index += 1) {
    assert.notEqual(escaped[index], namespaceNames[index], namespaceNames[index]);
  }
});

test("member sanitizing and keyword escaping are injective", () => {
  assert.equal(cMemberName("a_b"), "a_b");
  assert.notEqual(cMemberName("a-b"), "a_b");
  assert.notEqual(cMemberName("a-b"), cMemberName("a_b"));
  assert.equal(cMemberName("long_"), "long_");
  assert.notEqual(cMemberName("long"), "long_");
  assert.equal(cMemberName("size_t"), "size_t");
  assert.equal(cMemberName("alpha"), "alpha");
});

test("the reserved header table includes the names generated C can collide with", () => {
  const names = cHeaderNames();
  for (const name of [
    "aligned_alloc", "at_quick_exit", "quick_exit", "div_t", "ldiv_t", "lldiv_t", "float_t", "double_t", "sig_atomic_t",
    "fpclassify", "isfinite", "isinf", "isnan", "isnormal", "signbit",
    "isalnum", "isalpha", "isblank", "iscntrl", "isdigit", "isgraph", "islower", "isprint", "ispunct", "isspace", "isupper", "isxdigit", "tolower", "toupper",
    "pthread_t", "pthread_mutex_t", "pthread_cond_t", "pthread_create", "pthread_join", "pthread_mutex_init", "pthread_mutex_destroy",
    "pthread_mutex_lock", "pthread_mutex_unlock", "pthread_cond_init", "pthread_cond_destroy", "pthread_cond_broadcast", "pthread_cond_timedwait",
    "stat", "lstat", "fstat", "open", "close", "read", "write", "mkdir", "rmdir", "unlink", "opendir", "readdir", "closedir",
    "clock_gettime", "nanosleep", "strdup", "realpath", "mkstemp", "mkdtemp", "getcwd", "chdir", "poll", "fcntl",
  ]) {
    assert.equal(names[name], true, name);
  }
  assert.notEqual(cSymbolName("blaze_rt_initialize"), "blaze_rt_initialize");
  assert.notEqual(cSymbolName("blaze_helper"), "blaze_helper");
  assert.equal(cSymbolLabel("rename"), "");
});

test("the harness calls the same escaped ELF name without a raw asm label", () => {
  const contract = contractFor("rename");
  const harness = generateHarness(contract, "run\n");
  const escaped = cSymbolName("rename");
  assert.ok(harness.includes(`extern const char* ${escaped}()`), harness);
  assert.ok(harness.includes(`const char* value = ${escaped}();`), harness);
  assert.ok(!harness.includes("__asm__"), harness);
});

test("compiled C exports the escaped symbol rather than libc rename", async () => {
  const directory = await scratch("blaze-c-name-csource-");
  const contract = contractFor("rename");
  const sourcePath = join(directory, "rename.c");
  const objectPath = join(directory, "rename.o");
  const source = `${cSignature(contract)} { return "ok"; }\n`;
  await compileC({
    source,
    contract,
    mode: "debug",
    target: DEFAULT_TARGET,
    sourcePath,
    objectPath,
  });
  const escaped = cSymbolName("rename");
  const info = inspectObject(objectPath, escaped);
  assert.deepEqual(info.defined, [escaped]);
  assert.ok(!info.defined.includes("rename"));
});

test("a machine object cannot capture a runtime symbol", async () => {
  const directory = await scratch("blaze-c-name-machine-");
  const objectPath = join(directory, "runtime-name.o");
  const symbol = "blaze_rt_initialize";
  const textContract = contractFor(symbol);
  const contract: FunctionContract = {
    ...textContract,
    function: { ...textContract.function, returns: "f64" },
    ensures: [],
  };
  await buildObject({
    fn: functionFor(symbol),
    contract,
    target: DEFAULT_TARGET,
    callable: new Set(),
    objectPath,
  });
  const escaped = cSymbolName(symbol);
  const info = inspectObject(objectPath, escaped);
  assert.deepEqual(info.defined, [escaped]);
  assert.ok(!info.defined.includes(symbol));
});

test("lowered C and its delivered assembly use the escaped symbol consistently", async () => {
  const directory = await scratch("blaze-c-name-lowered-");
  await writeFile(join(directory, "blaze_rt.h"), runtimeHeaderSource(), "utf8");
  const fn = functionFor("rename");
  const textContract = contractFor("rename");
  const contract: FunctionContract = {
    ...textContract,
    function: { ...textContract.function, returns: "f64" },
    ensures: [],
  };
  const sourcePath = join(directory, "rename.c");
  const assemblyPath = join(directory, "rename.s");
  const objectPath = join(directory, "rename.o");
  const generated = generateFunctionC(fn);
  const escaped = cSymbolName("rename");
  assert.ok(generated.includes(`double ${escaped}(void) {`), generated);
  assert.ok(!generated.includes("__asm__"), generated);

  await compileFunctionC({
    fn,
    contract,
    mode: "debug",
    target: DEFAULT_TARGET,
    sourcePath,
    assemblyPath,
    objectPath,
    includeDirectories: [directory],
  });
  const assembly = await readFile(assemblyPath, "utf8");
  assert.ok(assembly.includes(`.globl\t${escaped}`), assembly);
  assert.ok(!assembly.includes(".globl\trename\n"), assembly);
  const info = inspectObject(objectPath, escaped);
  assert.deepEqual(info.defined, [escaped]);
});
