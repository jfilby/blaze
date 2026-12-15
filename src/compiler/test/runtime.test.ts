import assert from "node:assert/strict";
import { isRuntimeSymbol } from "../runtime/symbols.ts";
import { test } from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { writeProject } from "./project.ts";
import { runBuild } from "../compiler.ts";
import { storeDirectory } from "./scratch.ts";
import { run } from "../core/process.ts";
import {
  RUNTIME_ABI,
  RUNTIME_NAME,
  runtimeHeaderSource,
  runtimeSourceSource,
} from "../runtime/abi.ts";
import { buildStandaloneRuntime } from "../runtime/standalone.ts";
import { generateHostSource, generateRuntimeAdapterSource } from "../runtime/nim.ts";
import { generateHarness } from "../toolchain/linker.ts";
import { body } from "./definition.ts";
import { buildIrReviewPrompt, type ReviewRequest } from "../ai/review.ts";
import { printSemanticFunction } from "../semantics/ir-text.ts";
import { programWithSemantics } from "./phase.ts";
import type { FunctionContract, SourceInput } from "../core/types.ts";
import { scratch } from "./scratch.ts";

const REPLAY = new URL("./fixtures/runtime-dot-product-replay.json", import.meta.url).pathname;
const OBJECT_REPLAY = new URL("./fixtures/runtime-object-replay.json", import.meta.url).pathname;
const INPUT: SourceInput = {
  language: "nim",
  source: [
    "proc dotProduct(a: ptr float32, b: ptr float32, n: usize): float32 =",
    "  var acc: float32 = 0.0",
    "  for i in 0 ..< n:",
    "    acc += a[i] * b[i]",
    "  result = acc",
    "",
  ].join("\n"),
  entry: "dotProduct",
  target: { arch: "x86_64", os: "linux", abi: "sysv", cpu: "", features: [] },
  // The fixture this file replays is the IR the compiler resolves for this.
  output: "machine",
  generation: { maxCandidates: 1, maxAttempts: 1 },
  test: { randomCases: 4, maxLength: 32, seed: 11 },
  benchmark: { iterations: 50 },
};

/**
 * A program whose only function allocates. Its contract states the memory
 * effect, and that is what puts the runtime in reach of the lowering: the
 * model writes the IR, and the compiler writes the call the object is built by.
 */
const ALLOCATING: SourceInput = {
  language: "typescript",
  source: [
    "export function make(): any {",
    "  return { left: null, right: null };",
    "}",
    "const made = make();",
    "",
  ].join("\n"),
  target: { arch: "x86_64", os: "linux", abi: "sysv", cpu: "", features: [] },
  output: "machine",
  generation: { maxCandidates: 1, maxAttempts: 1 },
};

const quiet = () => {};

async function workspace(name: string, input: SourceInput = INPUT): Promise<string> {
  const directory = await scratch(`blaze-${name}-`);
  await writeProject(join(directory, "input.toml"), input);
  return directory;
}

/** The compiler state of a project, in the directory the build ran in. */
function project(directory: string): Promise<string> {
  return storeDirectory(directory, "input");
}

/** One header line per vector: two lengths, then the scalar, then both buffers. */
const VECTORS = ["run", "3 3 3", "1 2 3", "1 1 1", "2 2 2", "4 4 4", "1 1 1 1", ""].join("\n");

function results(stdout: string): number[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("RESULT "))
    .map((line) => Number(line.split(" ")[1]));
}

const nimAvailable = run("nim", ["--version"], { timeoutMs: 30_000 }).code === 0;

test("every runtime the ABI describes is implemented on both sides of the boundary", () => {
  const header = runtimeHeaderSource();
  const standalone = runtimeSourceSource();
  const adapter = generateRuntimeAdapterSource();
  for (const item of RUNTIME_ABI) {
    assert.ok(isRuntimeSymbol(item.symbol), `${item.symbol} must be referenceable by a candidate`);
    assert.ok(header.includes(`${item.symbol}(`), `${item.symbol} must be declared in ${RUNTIME_NAME}.h`);
    assert.ok(standalone.includes(`${item.symbol}(`), `${item.symbol} must be implemented by the compiler runtime`);
    assert.ok(adapter.includes(`proc ${item.symbol}*(`), `${item.symbol} must be implemented by the Nim adapter`);
  }
  // A redefinition makes the Nim adapter fail to compile even though every
  // name appears in its source, so the adapter defines each exported proc once.
  const defined: string[] = [];
  for (const line of adapter.split("\n")) {
    const match = /^proc (\w+)\*/.exec(line);
    if (match !== null) defined.push(match[1] as string);
  }
  const duplicates = defined.filter((name, at) => defined.indexOf(name) !== at);
  assert.deepEqual(duplicates, [], "the Nim adapter defines every exported proc once");
});

test("the path functions resolve a POSIX path the way the host does", async () => {
  // `posix.dirname`, `posix.join` and `posix.normalize` are the path work the
  // compiler does on its own imports. The host's own POSIX implementation is
  // what the answers are compared to.
  const root = await scratch("blaze-path-");
  const plain = join(root, "plain");
  await mkdir(plain);
  await writeFile(join(plain, "blaze_rt.h"), runtimeHeaderSource(), "utf8");
  await writeFile(join(plain, "blaze_rt.c"), runtimeSourceSource(), "utf8");
  const dirs = ["/a/b/c", "a/b/", "a", "/", "", "//a", "/a/b//"];
  const normals = ["a//b/./../c/", "/../x", "", "..", "../a", "/a/../../b", "a/.."];
  const joins: [string, string][] = [["/a/b", "d/../e"], ["", ""], ["a", ""], ["", "a"], ["a/", "/b"], ["a", ".."]];
  const calls: string[] = [];
  for (const path of dirs) calls.push(`  printf("D%s\\n", blaze_rt_path_dirname("${path}"));`);
  for (const path of normals) calls.push(`  printf("N%s\\n", blaze_rt_path_normalize("${path}"));`);
  for (const [left, right] of joins) calls.push(`  printf("J%s\\n", blaze_rt_path_join("${left}", "${right}"));`);
  await writeFile(
    join(plain, "paths.c"),
    ['#include <stdio.h>', '#include "blaze_rt.h"', "int main(void) {", "  blaze_rt_initialize();", ...calls, "  return 0;", "}", ""].join("\n"),
    "utf8",
  );
  const built = run("gcc", ["-std=c11", "-O2", "-o", "paths", "paths.c", "blaze_rt.c", "-lm"], { cwd: plain, timeoutMs: 120_000 });
  assert.equal(built.code, 0, built.stderr);
  const delivered = run(join(plain, "paths"), [], { cwd: plain });
  assert.equal(delivered.code, 0, delivered.stderr);
  const expected = [
    ...dirs.map((path) => `D${posix.dirname(path)}`),
    ...normals.map((path) => `N${posix.normalize(path)}`),
    ...joins.map(([left, right]) => `J${posix.join(left, right)}`),
  ];
  assert.deepEqual(delivered.stdout.trim().split("\n"), expected);
});

test("the file services write, list, move and remove what the host does", async () => {
  // The compiler's own host adapter writes its store and reads it back, so the
  // runtime answers the file services the adapter asks for: a write that
  // replaces or appends, a size and a kind, a directory made with its parents,
  // the entries of a directory by name and by kind, a copy and a move, and a
  // removal that takes a tree with it. The probe runs in its own directory and
  // builds the tree it asks about.
  const directory = await scratch("blaze-files-");
  const probe = [
    "#include <stdio.h>",
    "#include <string.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    '  if (blaze_rt_dir_make("tree/one/two", 1.0) != 1.0) return 1;',
    '  if (blaze_rt_file_kind("tree/one/two") != 2.0) return 2;',
    '  if (blaze_rt_file_write("tree/one/two/one.txt", "hello", 0.0) != 1.0) return 3;',
    '  if (blaze_rt_file_size("tree/one/two/one.txt") != 5.0) return 4;',
    '  if (blaze_rt_file_kind("tree/one/two/one.txt") != 1.0) return 5;',
    '  if (blaze_rt_file_exists("tree/one/two/none.txt") != 0.0) return 6;',
    '  if (blaze_rt_file_write("tree/one/two/one.txt", " world", 1.0) != 1.0) return 7;',
    '  if (strcmp(blaze_rt_to_text(blaze_value_from_dynamic(blaze_rt_file_read("tree/one/two/one.txt", "utf8"))), "hello world") != 0) return 8;',
    '  if (blaze_rt_file_copy("tree/one/two/one.txt", "tree/one/two/copy.txt") != 1.0) return 9;',
    '  if (blaze_rt_file_size("tree/one/two/copy.txt") != 11.0) return 10;',
    '  if (blaze_rt_file_rename("tree/one/two/copy.txt", "tree/one/moved.txt") != 1.0) return 11;',
    '  if (blaze_rt_file_exists("tree/one/moved.txt") != 1.0) return 12;',
    '  if (blaze_rt_file_exists("tree/one/two/copy.txt") != 0.0) return 13;',
    '  if (blaze_rt_dir_count("tree/one") != 2.0) return 14;',
    "  int sawTwo = 0, sawMoved = 0;",
    "  for (int at = 0; at < 2; at++) {",
    '    const char* name = blaze_rt_dir_name("tree/one", (double)at);',
    '    if (strcmp(name, "two") == 0) {',
    '      if (blaze_rt_dir_is_dir("tree/one", (double)at) != 1.0) return 15;',
    "      sawTwo = 1;",
    "    }",
    '    if (strcmp(name, "moved.txt") == 0) {',
    '      if (blaze_rt_dir_is_dir("tree/one", (double)at) != 0.0) return 16;',
    "      sawMoved = 1;",
    "    }",
    "  }",
    "  if (!sawTwo || !sawMoved) return 17;",
    '  if (blaze_rt_file_sync("tree/one") != 1.0) return 28;',
    "  if (blaze_rt_env_count() < 1.0) return 30;",
    '  if (strlen(blaze_rt_env_at(0)) == 0) return 31;',
    '  if (strchr(blaze_rt_env_at(0), 0x3d) == NULL) return 32;',
    "  if (blaze_rt_cpu_count() < 1.0) return 33;",
    '  if (blaze_rt_file_remove("tree", 1.0) != 1.0) return 18;',
    '  if (blaze_rt_file_exists("tree") != 0.0) return 19;',
    '  const char* absent = blaze_rt_file_read_text("no-such-file", "utf8");',
    "  if (absent == NULL || blaze_rt_text_length(absent) != 0) return 34;",
    "  if (blaze_rt_current_dir()[0] == 0) return 20;",
    "  if (blaze_rt_temp_dir()[0] == 0) return 21;",
    "  if (blaze_rt_process_id() <= 0.0) return 22;",
    '  if (strcmp(blaze_rt_host_platform(), "unknown") == 0) return 23;',
    '  if (strcmp(blaze_rt_host_arch(), "unknown") == 0) return 24;',
    "  const char* id = blaze_rt_random_uuid();",
    '  if (strlen(id) != 36 || id[8] != 0x2d || id[13] != 0x2d || id[18] != 0x2d || id[23] != 0x2d) return 25;',
    "  if (id[14] != '4') return 26;",
    '  if (strchr("89ab", id[19]) == NULL) return 27;',
    "  if (blaze_rt_sleep_ms(1) != 1.0) return 29;",
    "  return 0;",
    "}",
    "",
  ].join("\n");
  await mkdir(join(directory, "run"));
  await writeFile(join(join(directory, "run"), `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(join(directory, "run"), "runtime.c"), runtimeSourceSource(), "utf8");
  await writeFile(join(join(directory, "run"), "probe.c"), probe, "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-o", "probe", "probe.c", "runtime.c", "-lm"], {
    cwd: join(directory, "run"),
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const delivered = run(join(join(directory, "run"), "probe"), [], { cwd: join(directory, "run"), timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, `the file services answer the host (exit ${delivered.code})`);
});

test("the command services start a program, wait for it, and answer what it said", async () => {
  // The compiler's host adapter runs cc, as and ld, and reads what they said:
  // the command is the arguments, the directory it runs in, the variables its
  // environment overrides, the text on its standard input, and the two streams
  // it wrote. The probe asks the runtime directly, so a failure names the
  // service rather than a compiler stage.
  const directory = await scratch("blaze-command-");
  const probe = [
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    "  double echo = blaze_rt_command_new();",
    '  blaze_rt_command_arg(echo, "/bin/echo");',
    '  blaze_rt_command_arg(echo, "hello");',
    "  if (blaze_rt_command_run(echo, 5000) != 0.0) return 1;",
    '  if (strcmp(blaze_rt_command_stdout(echo), "hello\\n") != 0) return 2;',
    '  if (blaze_rt_command_stderr(echo)[0] != 0) return 3;',
    "  blaze_rt_command_free(echo);",
    "  double status = blaze_rt_command_new();",
    '  blaze_rt_command_arg(status, "sh");',
    '  blaze_rt_command_arg(status, "-c");',
    '  blaze_rt_command_arg(status, "exit 3");',
    "  if (blaze_rt_command_run(status, 5000) != 3.0) return 4;",
    "  blaze_rt_command_free(status);",
    "  double slow = blaze_rt_command_new();",
    '  blaze_rt_command_arg(slow, "/bin/sh");',
    '  blaze_rt_command_arg(slow, "-c");',
    '  blaze_rt_command_arg(slow, "sleep 5");',
    "  if (blaze_rt_command_run(slow, 100) != -3.0) return 5;",
    "  if (blaze_rt_command_timed_out(slow) != 1.0) return 6;",
    "  if (blaze_rt_command_signal(slow) != 9.0) return 7;",
    "  blaze_rt_command_free(slow);",
    "  double where = blaze_rt_command_new();",
    '  blaze_rt_command_arg(where, "/bin/sh");',
    '  blaze_rt_command_arg(where, "-c");',
    '  blaze_rt_command_arg(where, "pwd");',
    '  blaze_rt_command_cwd(where, "/tmp");',
    "  if (blaze_rt_command_run(where, 5000) != 0.0) return 8;",
    '  if (strcmp(blaze_rt_command_stdout(where), "/tmp\\n") != 0) return 9;',
    "  blaze_rt_command_free(where);",
    "  double env = blaze_rt_command_new();",
    '  blaze_rt_command_arg(env, "/bin/sh");',
    '  blaze_rt_command_arg(env, "-c");',
    '  blaze_rt_command_arg(env, "printf %s \\"$BLAZE_TEST\\"");',
    '  blaze_rt_command_env(env, "BLAZE_TEST", "yes");',
    "  if (blaze_rt_command_run(env, 5000) != 0.0) return 10;",
    '  if (strcmp(blaze_rt_command_stdout(env), "yes") != 0) return 11;',
    "  blaze_rt_command_free(env);",
    "  double feed = blaze_rt_command_new();",
    '  blaze_rt_command_arg(feed, "/bin/sh");',
    '  blaze_rt_command_arg(feed, "-c");',
    '  blaze_rt_command_arg(feed, "read line; echo got:$line");',
    '  blaze_rt_command_input(feed, "abc\\n");',
    "  if (blaze_rt_command_run(feed, 5000) != 0.0) return 12;",
    '  if (strcmp(blaze_rt_command_stdout(feed), "got:abc\\n") != 0) return 13;',
    "  blaze_rt_command_free(feed);",
    "  double missing = blaze_rt_command_new();",
    '  blaze_rt_command_arg(missing, "no-such-command-xyz");',
    "  if (blaze_rt_command_run(missing, 5000) != -1.0) return 14;",
    "  if (blaze_rt_command_errno(missing) != 2.0) return 15;",
    "  blaze_rt_command_free(missing);",
    '  FILE* plain = fopen("noexec", "w");',
    '  if (plain == NULL) return 24;',
    '  fputs("not executable", plain);',
    "  fclose(plain);",
    "  double denied = blaze_rt_command_new();",
    '  blaze_rt_command_arg(denied, "./noexec");',
    "  if (blaze_rt_command_run(denied, 5000) != -1.0) return 25;",
    "  if (blaze_rt_command_errno(denied) != 13.0) return 26;",
    "  blaze_rt_command_free(denied);",
    "  char* big = (char*)malloc(200001);",
    "  if (big == NULL) return 16;",
    "  memset(big, 'a', 200000);",
    "  big[200000] = 0;",
    "  double pump = blaze_rt_command_new();",
    '  blaze_rt_command_arg(pump, "/bin/sh");',
    '  blaze_rt_command_arg(pump, "-c");',
    '  blaze_rt_command_arg(pump, "yes x | head -c 200000; cat >/dev/null");',
    "  blaze_rt_command_input(pump, big);",
    "  if (blaze_rt_command_run(pump, 10000) != 0.0) return 17;",
    '  if (strlen(blaze_rt_command_stdout(pump)) != 200000) return 18;',
    "  blaze_rt_command_free(pump);",
    "  double early = blaze_rt_command_new();",
    '  blaze_rt_command_arg(early, "true");',
    "  blaze_rt_command_input(early, big);",
    "  if (blaze_rt_command_run(early, 5000) != 0.0) return 19;",
    "  blaze_rt_command_free(early);",
    "  double unread = blaze_rt_command_new();",
    '  blaze_rt_command_arg(unread, "sleep");',
    '  blaze_rt_command_arg(unread, "5");',
    "  blaze_rt_command_input(unread, big);",
    "  if (blaze_rt_command_run(unread, 100) != -3.0) return 20;",
    "  if (blaze_rt_command_timed_out(unread) != 1.0) return 21;",
    "  blaze_rt_command_free(unread);",
    "  const char* zero = blaze_rt_string_new((const unsigned char*)\"a\\0b\", 3);",
    "  double bytes = blaze_rt_command_new();",
    '  blaze_rt_command_arg(bytes, "wc");',
    '  blaze_rt_command_arg(bytes, "-c");',
    "  blaze_rt_command_input(bytes, zero);",
    "  if (blaze_rt_command_run(bytes, 5000) != 0.0) return 22;",
    '  if (strcmp(blaze_rt_command_stdout(bytes), "3\\n") != 0) return 23;',
    "  blaze_rt_command_free(bytes);",
    "  free(big);",
    "  return 0;",
    "}",
    "",
  ].join("\n");
  await mkdir(join(directory, "run"));
  await writeFile(join(join(directory, "run"), `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(join(directory, "run"), "runtime.c"), runtimeSourceSource(), "utf8");
  await writeFile(join(join(directory, "run"), "probe.c"), probe, "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-o", "probe", "probe.c", "runtime.c", "-lm"], {
    cwd: join(directory, "run"),
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const delivered = run(join(join(directory, "run"), "probe"), [], { cwd: join(directory, "run"), timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, `the command services answer the host (exit ${delivered.code})`);
});

test("a danger runtime still answers the ABI where its own arithmetic would not", async () => {
  // `danger` leaves out the checks a program makes of itself. Two of the
  // runtime's own answers are not such a check: `index - 2` underflows to a
  // pointer before the argument array, and `size - 1` underflows to the
  // largest size there is, which copied a whole number into a buffer of
  // nothing and ended the run on a fault. The ABI promises NaN for an index
  // that names no argument and 0 for a size of 0, in every mode.
  const probe = [
    "#include <stdio.h>",
    "#include <stddef.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    "  double args[1] = {5.0};",
    `  ${RUNTIME_NAME}_arguments_set(args, 1);`,
    `  printf("%f\\n", ${RUNTIME_NAME}_argv(0));`,
    `  printf("%f\\n", ${RUNTIME_NAME}_argv(1));`,
    `  printf("%f\\n", ${RUNTIME_NAME}_argv(2));`,
    `  printf("%f\\n", ${RUNTIME_NAME}_argv(3));`,
    `  printf("%zu\\n", ${RUNTIME_NAME}_format_number(1.5, (unsigned char*)0, 0));`,
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  for (const mode of ["debug", "danger"] as const) {
    const directory = await scratch(`blaze-argv-${mode}-`);
    await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
    await writeFile(join(directory, "runtime.c"), runtimeSourceSource(mode), "utf8");
    await writeFile(join(directory, "probe.c"), probe, "utf8");
    const binary = join(directory, "probe");
    const built = run("gcc", ["-std=c11", "-O0", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
      timeoutMs: 120_000,
    });
    assert.equal(built.code, 0, built.stderr);
    const result = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(result.code, 0, `${mode} must answer rather than fault`);
    assert.deepEqual(
      result.stdout.trim().split("\n"),
      ["nan", "nan", "5.000000", "nan", "0"],
      `${mode}: an index that names no argument is NaN, and a buffer of nothing is written nothing`,
    );
  }
});

test("an argument read before the host gave any is NaN in every mode", async () => {
  // The probe harness a candidate is checked by calls the function without
  // giving the runtime any arguments, so `blaze_rt_arguments` is still the null
  // it starts as. A read of index 2 is the first argument, which is one the host
  // never gave, and answering it means reading a null pointer: the check that
  // decides it is the runtime's own arithmetic over an index the program built,
  // not a check a program makes of itself, so `danger` keeps it. Without it a
  // candidate of any program that reads `process.argv` is killed by the probe
  // before it is ever run. NaN rather than 0 is the answer the source gives:
  // reading an argument a program was not given is `+undefined`.
  const probe = [
    "#include <stdio.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    `  printf("%f\\n", ${RUNTIME_NAME}_argv(2));`,
    `  printf("%f\\n", ${RUNTIME_NAME}_argv(3));`,
    `  printf("%zu\\n", ${RUNTIME_NAME}_argv_count());`,
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  for (const mode of ["debug", "danger"] as const) {
    const directory = await scratch(`blaze-argv-none-${mode}-`);
    await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
    await writeFile(join(directory, "runtime.c"), runtimeSourceSource(mode), "utf8");
    await writeFile(join(directory, "probe.c"), probe, "utf8");
    const binary = join(directory, "probe");
    const built = run("gcc", ["-std=c11", "-O0", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
      timeoutMs: 120_000,
    });
    assert.equal(built.code, 0, built.stderr);
    const result = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(result.code, 0, `${mode} must answer rather than fault`);
    // No arguments were given, so the count is the program and the file it runs
    // and every argument the program asked for is the NaN the ABI promises.
    assert.deepEqual(result.stdout.trim().split("\n"), ["nan", "nan", "2"], `${mode}: no argument is NaN, and two entries are always there`);
  }
});

test("a released block is the next block of its size, and a null release is nothing", async () => {
  // Two things the small-block pool decides. A block that is released goes back
  // onto the list of its own class, so the block a program gets next is one it
  // had before — and it is cleared on the way out, because a block the program
  // wrote to is not the zeroed block a cleared block promises. And the ABI says
  // a null pointer is ignored, in every mode: a program releases a name when it
  // goes out of scope, and a name whose value is nothing is a program that
  // never made one. Without that, `danger` reads the header of a null pointer
  // on the first release of a value that was never built.
  const probe = [
    "#include <stdio.h>",
    "#include <string.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    `  ${RUNTIME_NAME}_release(NULL);`,
    "  /* Two blocks of a class are never the same block, and both are cleared. */",
    "  for (int round = 0; round < 3; round += 1) {",
    "    void* held[128];",
    "    for (int at = 0; at < 128; at += 1) {",
    "      held[at] = blaze_rt_object_new(16, 8);",
    "      if (held[at] == NULL) return 1;",
    "      if (((unsigned long)held[at] % 8) != 0) return 2;",
    "      if (((unsigned char*)held[at])[0] != 0) return 3;",
    "      if (((unsigned char*)held[at])[16] != 0) return 4;",
    "      if (blaze_rt_object_size(held[at]) != 16) return 5;",
    "      memset(held[at], 0xab, 16);",
    "    }",
    "    for (int at = 1; at < 128; at += 1) if (held[at] == held[at - 1]) return 6;",
    "    for (int at = 0; at < 128; at += 1) blaze_rt_release(held[at]);",
    "  }",
    "  /* A reused block is cleared again, which is what a cleared block is. */",
    "  void* again = blaze_rt_object_new(16, 8);",
    "  if (again == NULL) return 7;",
    "  for (int at = 0; at < 17; at += 1) if (((unsigned char*)again)[at] != 0) return 8;",
    "  /* A block that is held twice is released twice and freed once. */",
    "  void* shared = blaze_rt_object_new(32, 8);",
    "  blaze_rt_retain(shared);",
    "  memset(shared, 0x11, 32);",
    "  blaze_rt_release(shared);",
    "  if (((unsigned char*)shared)[0] != 0x11) return 9;",
    "  blaze_rt_release(shared);",
    "  /* A block too large for a class is the host's, and comes back from it. */",
    "  void* large = blaze_rt_object_new(65536, 8);",
    "  if (large == NULL) return 10;",
    "  if (((unsigned char*)large)[65536] != 0) return 11;",
    "  blaze_rt_release(large);",
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  for (const mode of ["debug", "danger"] as const) {
    const directory = await scratch(`blaze-pool-${mode}-`);
    await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
    await writeFile(join(directory, "runtime.c"), runtimeSourceSource(mode), "utf8");
    await writeFile(join(directory, "probe.c"), probe, "utf8");
    const binary = join(directory, "probe");
    const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
      timeoutMs: 120_000,
    });
    assert.equal(built.code, 0, built.stderr);
    const result = run(binary, [], { timeoutMs: 60_000 });
    assert.equal(result.code, 0, `${mode}: the pool must answer every block rather than fault (status ${String(result.code)})`);
  }
});

test("the managed object representation is the same in the header and in the adapter", () => {
  const header = runtimeHeaderSource();
  const adapter = generateRuntimeAdapterSource();
  assert.match(header, /#define BLAZE_RT_HEADER_SIZE 64u/);
  assert.match(adapter, /BlazeHeaderSize = 64'u64/);
  // The fields are the representation: their order and widths agree, so a
  // block written by the C runtime reads the same in the Nim adapter.
  assert.match(
    header,
    /typedef struct blaze_rt_header \{\s*uint64_t magic;[\s\S]*?void\* base;[\s\S]*?uint64_t length;[\s\S]*?uint64_t alignment;[\s\S]*?uint64_t references;[\s\S]*?uint64_t capacity;[\s\S]*?const char\* descriptor;[\s\S]*?uint64_t reserved;[\s\S]*?\} blaze_rt_header;/,
    "the C header states the fields in the order the representation has",
  );
  assert.match(
    adapter,
    /BlazeHeader = object\n\s+magic: uint64\n\s+base: pointer\n\s+length: uint64\n\s+alignment: uint64\n\s+refs: uint64\n\s+capacity: uint64[^\n]*\n\s+descriptor: pointer[^\n]*\n\s+reserved: uint64[^\n]*/,
    "the Nim adapter states the same fields at the same positions",
  );
});

test("a review of a function that allocates names no runtime symbol", () => {
  // The source allocates an object, and the IR the compiler resolved carries
  // that as an effect: the call into the runtime is written by the lowering,
  // so nothing a model reads names one, and nothing a model is asked for can
  // put one into the artifact.
  const files = {
    "module.ts":
      "export function make(): any {\n  return { left: null, right: null };\n}\nconst made = make();\n",
  };
  const { program, semantics } = programWithSemantics("typescript", files, "module.ts");
  const request: ReviewRequest = {
    stage: "ir",
    contract: program.files[0].functions.make,
    unit: { file: "module.ts", function: "make" },
    program,
    semantics,
    target: { arch: "x86_64", os: "linux", abi: "sysv", cpu: "", features: [] },
    output: "machine",
    candidate: 1,
    attempt: 1,
    candidates: 1,
    artifact: printSemanticFunction(semantics.make),
    artifactNote: null,
    feedback: [],
    refusals: [],
  };

  const prompt = buildIrReviewPrompt(request);
  assert.ok(prompt.includes(printSemanticFunction(semantics.make)), "the review reads the resolved IR");
  assert.match(prompt, /^ {2}allocates yes$/m, "the review says the function allocates");
  assert.doesNotMatch(prompt, /^ {2}allocates no$/m, "the effect is not also stated as absent");
  assert.doesNotMatch(prompt, /blaze_rt_object_new/);
  assert.doesNotMatch(prompt, /blaze_rt_release/);
  assert.doesNotMatch(prompt, /blaze_rt_allocate/);
});

test("a standalone build links the compiler runtime, and a function that allocates reaches it", async () => {
  const directory = await workspace("runtime-none");
  const outcome = await runBuild(
    "input.toml",
    { cwd: directory, reuse: false, model: `replay:${REPLAY}` },
    quiet,
    "build",
  );

  assert.equal(outcome.build.runtime, "none");
  assert.equal(outcome.verification.dotProduct[0]?.passed, true);
  assert.equal(outcome.build.status, "success");

  // What a lowering reaches for, the runtime object is there to define, so the
  // whole ABI is in it rather than the few entries one candidate happened to
  // use.
  const runtimeObject = run("nm", ["--defined-only", join(await project(directory), `work/${RUNTIME_NAME}.o`)], { timeoutMs: 30_000 });
  for (const item of RUNTIME_ABI) {
    assert.ok(runtimeObject.stdout.includes(item.symbol), `${item.symbol} must be defined by the compiler runtime`);
  }

  const execution = run(outcome.outputPath!, [], { input: VECTORS, timeoutMs: 60_000 });
  assert.equal(execution.code, 0, execution.stderr);
  assert.deepEqual(results(execution.stdout), [6, 8]);

  // A function whose contract says it allocates is the one that reaches the
  // runtime: the answer is the effect, and the call the object is built by is
  // the compiler's to write, so it lands in the object unresolved and the
  // runtime beside it is what settles it.
  const allocating = await workspace("runtime-none-object", ALLOCATING);
  const built = await runBuild(
    "input.toml",
    { cwd: allocating, reuse: false, model: `replay:${OBJECT_REPLAY}` },
    quiet,
    "build",
  );
  assert.equal(built.build.status, "success");
  const undefinedSymbols = run("nm", ["--defined-only", join(await project(allocating), "work/make/c1.o")], { timeoutMs: 30_000 });
  assert.doesNotMatch(undefinedSymbols.stdout, /blaze_rt_/, "a call the runtime defines belongs to the runtime object");
  const asked = run("nm", ["--undefined-only", join(await project(allocating), "work/make/c1.o")], { timeoutMs: 30_000 });
  // The literal `{ left: null, right: null }` writes every field its layout has,
  // so the block it is given is not cleared and the entry the object names is
  // the uncleared one — the same choice the C backend makes for the same
  // literal. Either entry is the runtime's, which is what this asserts: the
  // allocation is a call the candidate leaves unresolved.
  assert.match(asked.stdout, /blaze_rt_(object_new|allocate_uninitialized)/, "a function that allocates must reach the runtime");
  const beside = run("nm", ["--defined-only", join(await project(allocating), `work/${RUNTIME_NAME}.o`)], { timeoutMs: 30_000 });
  for (const line of asked.stdout.split("\n").filter((entry) => /\sU\s/.test(entry))) {
    const symbol = line.trim().split(/\s+/)[1] ?? "";
    assert.ok(beside.stdout.includes(symbol), `the runtime object must define ${symbol}, which the candidate leaves to it`);
  }
});

test("the C a build compiles includes the runtime ABI, so a function that allocates calls through it", async () => {
  const directory = await workspace("runtime-c", ALLOCATING);
  const outcome = await runBuild(
    "input.toml",
    { cwd: directory, reuse: false, model: `replay:${OBJECT_REPLAY}`, output: "c" },
    quiet,
    "build",
  );

  assert.equal(outcome.build.runtime, "none");
  assert.equal(outcome.build.status, "success");
  // What a `c` build compiles is the C the compiler wrote from the IR, and
  // what it is built from is the header the ABI is declared in: an object the
  // function allocates cannot be built without one. Which entry point it asks
  // for is the emitter's own business — a literal that writes every field of
  // its layout is given a block nothing cleared, and one that leaves a field
  // out a cleared block — so what is checked is that what it asks for is an
  // entry point the ABI declares, and that it asks for something.
  const source = await readFile(join(await project(directory), "work/make/c1.c"), "utf8");
  assert.match(source, /#include "blaze_rt\.h"/);
  const asked = [...new Set(source.match(/blaze_rt_[a-z_]+/g) ?? [])];
  assert.ok(asked.length > 0, "a function that allocates must reach the runtime");
  for (const symbol of asked) {
    assert.ok(isRuntimeSymbol(symbol), `${symbol} is not an entry point of the ABI`);
  }
});

test("a result too small for seventeen decimal places is still the number it is", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  // The verifier reads a double off whichever host ran and holds it to the
  // contract, so a correct result has to survive being printed by either.
  // Nim's `ffDecimal` counts the digits *after the point*, so a result of
  // 1e-18 printed as seventeen zeroes and read back as zero, and a correct
  // candidate was refused on the hosted build and passed on the standalone
  // one. The C harness prints seventeen significant digits and this now does
  // the same.
  const contract: FunctionContract = {
    version: "1",
    function: {
      name: "small",
      symbol: "small",
      params: [
        { name: "x", type: "f64" },
        { name: "a", type: "ptr<f64>" },
        { name: "n", type: "usize" },
      ],
      returns: "f64",
    },
    requires: [],
    ensures: ["result == (x * 1e-18)"],
    memory: { reads: [], writes: [], aliasing: [] },
    effects: [],
    numeric: { floatingPoint: "ieee754", rounding: "nearest", fastMath: false },
    optimize: { primary: "throughput" },
    definition: body([{ kind: "result", value: { k: "ident", name: "x" }, line: 1 }]),
  };
  const candidate = "double small(double x, double* a, unsigned long n) { (void)a; (void)n; return x * 1e-18; }\n";
  const request = "run\n1 1 1\n1\n";
  const root = await scratch("blaze-float-");

  const plain = join(root, "plain");
  await mkdir(plain);
  await writeFile(join(plain, "blaze_rt.h"), runtimeHeaderSource(), "utf8");
  await writeFile(join(plain, "blaze_rt.c"), runtimeSourceSource(), "utf8");
  await writeFile(join(plain, "small.c"), candidate, "utf8");
  await writeFile(join(plain, "harness.c"), generateHarness(contract, request), "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-D_POSIX_C_SOURCE=200809L", "-o", "h", "harness.c", "small.c", "blaze_rt.c", "-lm"], {
    cwd: plain,
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const fromPlain = run(join(plain, "h"), [], { input: request, cwd: plain });
  assert.equal(fromPlain.code, 0, fromPlain.stderr);

  const hosted = join(root, "hosted");
  await mkdir(hosted);
  await writeFile(join(hosted, "blaze_rt.nim"), generateRuntimeAdapterSource(), "utf8");
  await writeFile(join(hosted, "small.c"), candidate, "utf8");
  await writeFile(join(hosted, "host.nim"), generateHostSource(contract, request), "utf8");
  const object = run("gcc", ["-std=c11", "-O2", "-c", "-o", "small.o", "small.c"], { cwd: hosted });
  assert.equal(object.code, 0, object.stderr);
  const linked = run("nim", ["c", "--hints:off", "--warnings:off", `--nimcache:${join(hosted, "nimcache")}`, `--passL:${join(hosted, "small.o")}`, `--out:${join(hosted, "h")}`, "host.nim"], {
    cwd: hosted,
    timeoutMs: 600_000,
  });
  assert.equal(linked.code, 0, linked.stderr);
  const fromHosted = run(join(hosted, "h"), [], { input: request, cwd: hosted });
  assert.equal(fromHosted.code, 0, fromHosted.stderr);

  for (const [host, output] of [
    ["the C harness", fromPlain],
    ["the Nim host", fromHosted],
  ] as const) {
    const line = output.stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
    assert.ok(line !== undefined, `${host} printed no RESULT: ${JSON.stringify(output.stdout)}`);
    assert.equal(Number(line.split(" ")[1]), 1e-18, `${host} must print a form that reads back as the double computed`);
  }
});

test("an unknown runtime is rejected before anything is built", async () => {
  const directory = await workspace("runtime-unknown");
  await assert.rejects(
    runBuild("input.toml", { cwd: directory, reuse: false, model: `replay:${REPLAY}`, runtime: "go" as never }, quiet, "build"),
    /unknown runtime "go"/,
  );
});

test("a WebAssembly module cannot link a host runtime", async () => {
  const directory = await workspace("runtime-wasm");
  await assert.rejects(
    runBuild(
      "input.toml",
      { cwd: directory, reuse: false, model: `replay:${REPLAY}`, output: "wasm", runtime: "nim" },
      quiet,
      "build",
    ),
    /cannot link the "nim" runtime/,
  );
});

test("argv_count counts the program and the file it runs, as process.argv does", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  const directory = await scratch("blaze-argv-count-");
  const probe = [
    "var args: array[3, float64] = [5, 7, 9]",
    `${RUNTIME_NAME}_arguments_set(cast[ptr UncheckedArray[float64]](addr args[0]), csize_t(3))`,
    `echo ${RUNTIME_NAME}_argv_count()`,
    `echo ${RUNTIME_NAME}_argv(0)`,
    `echo ${RUNTIME_NAME}_argv(2)`,
    `echo ${RUNTIME_NAME}_argv(4)`,
    `echo ${RUNTIME_NAME}_argv(5)`,
  ].join("\n");
  const source = join(directory, "probe.nim");
  await writeFile(source, `${generateRuntimeAdapterSource()}\n${probe}\n`, "utf8");
  const binary = join(directory, "probe");
  const built = run("nim", ["c", "--hints:off", "--warnings:off", "-d:release", `--nimcache:${join(directory, "cache")}`, `-o:${binary}`, source], { timeoutMs: 300_000 });
  assert.equal(built.code, 0, built.stderr);
  const out = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(out.code, 0, out.stderr);

  // Three arguments are five entries of process.argv, and the first argument
  // sits at index 2: a count of three would send a program that walked
  // process.argv past its end, and one that returned the raw count. Index 0 and
  // the index past the end name no argument at all, and are NaN.
  assert.deepEqual(out.stdout.trim().split("\n"), ["5", "nan", "5.0", "9.0", "nan"]);
});

test("an over-aligned object is writable across its whole length in the Nim adapter", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  const directory = await scratch("blaze-align-");
  const probe = [
    "for align in [16'u64, 32, 64, 128]:",
    "  let n = 20",
    "  let p = blaze_rt_object_new(csize_t(n), csize_t(align))",
    "  for i in 0 ..< n:",
    "    cast[ptr UncheckedArray[uint8]](p)[i] = uint8(i + 1)",
    "  for i in 0 ..< n:",
    "    if cast[ptr UncheckedArray[uint8]](p)[i] != uint8(i + 1):",
    "      echo \"MISMATCH \", align",
    `  if cast[uint](p) mod align != 0: echo "MISALIGNED ", align`,
    "  if blaze_rt_object_size(p) != csize_t(n): echo \"WRONGSIZE \", align",
    "  blaze_rt_release(p)",
    "echo \"done\"",
  ].join("\n");
  const source = join(directory, "align.nim");
  await writeFile(source, `${generateRuntimeAdapterSource()}\n${probe}\n`, "utf8");
  const binary = join(directory, "align");
  const built = run("nim", ["c", "--hints:off", "--warnings:off", "-d:release", `--nimcache:${join(directory, "cache")}`, `-o:${binary}`, source], { timeoutMs: 300_000 });
  assert.equal(built.code, 0, built.stderr);
  const out = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(out.code, 0, out.stderr);

  // The block covers the gap the alignment leaves as well as the bytes, and
  // the header follows the payload: sizing it by the bytes alone returned a
  // pointer past the end and a header nothing could read.
  assert.equal(out.stdout.trim(), "done");
});

test("an object alignment that leaves the allocator no budget is refused, not wrapped", async () => {
  // The budget the block allocator checks is the cap less the alignment less
  // the header. An alignment of exactly the cap made that subtraction wrap, so
  // the guard read as the whole size_t range, the total wrapped into a 4 KiB
  // allocation, and the payload was then placed a terabyte from it: the
  // header write was a wild write rather than a refusal.
  const directory = await scratch("blaze-alloc-");
  const runtime = await buildStandaloneRuntime(directory);
  const compile = async (request: string[], name: string): Promise<string> => {
    const path = join(directory, `${name}.c`);
    await writeFile(
      path,
      [
        "#include <stdio.h>",
        `#include "${RUNTIME_NAME}.h"`,
        "int main(void) {",
        "  setbuf(stdout, NULL);",
        "  unsigned char* at;",
        "  void* block;",
        ...request,
        "  return 0;",
        "}",
      ].join("\n"),
      "utf8",
    );
    const built = run("gcc", ["-std=c11", "-O2", "-I", directory, "-o", join(directory, name), path, runtime.objectPath, "-lm"]);
    assert.equal(built.code, 0, built.stderr);
    return join(directory, name);
  };

  const atCap = await compile(
    [
      "  block = blaze_rt_object_new((size_t)BLAZE_RT_MAX_ALLOCATION, (size_t)BLAZE_RT_MAX_ALLOCATION);",
      '  printf("answered %p\\n", block);',
    ],
    "at_cap",
  );
  const refused = run(atCap, [], { timeoutMs: 60_000 });
  assert.equal(refused.code, 2, `an alignment at the cap must be refused, not answered:\n${refused.stdout}`);
  assert.match(refused.stderr, /alignment is too large/);

  // The ordinary alignments a contract actually asks for still work, and the
  // block is writable across its whole length.
  const ordinary = await compile(
    [
      "  block = blaze_rt_object_new(64, 64);",
      '  if (blaze_rt_object_size(block) != 64) { printf("wrong size\\n"); return 1; }',
      '  if ((size_t)block % 64 != 0) { printf("misaligned\\n"); return 1; }',
      "  at = (unsigned char*)block;",
      "  for (size_t i = 0; i < 64; i += 1) at[i] = (unsigned char)i;",
      '  for (size_t i = 0; i < 64; i += 1) if (at[i] != (unsigned char)i) { printf("corrupt\\n"); return 1; }',
      "  blaze_rt_release(block);",
      '  printf("ok\\n");',
    ],
    "ordinary",
  );
  const worked = run(ordinary, [], { timeoutMs: 60_000 });
  assert.equal(worked.code, 0, worked.stderr);
  assert.equal(worked.stdout.trim(), "ok");
});

test("a deep copy answers a number itself and keeps a cloned list a list", async () => {
  // A record field typed any holds a number where no reference is, so the copy
  // is the number; and a block the copy lays down is registered as a list, so
  // a later dynamic read of it answers its entries rather than refusing its
  // address as no live pointer.
  const directory = await scratch("blaze-clone-");
  const runtime = await buildStandaloneRuntime(directory);
  const probe = [
    "#include <stdio.h>",
    "#include <stdint.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    "  BlazeValue five = blaze_value_number(5.0);",
    "  BlazeValue copy = blaze_rt_clone(five);",
    '  if (blaze_value_number_of(&copy) != 5.0) { printf("number changed\\n"); return 1; }',
    '  BlazeValue text = blaze_value_from_dynamic(blaze_rt_box_string("a"));',
    "  BlazeValue textCopy = blaze_rt_clone(text);",
    '  const char* textOut = blaze_rt_to_text(textCopy);',
    '  if (textOut == NULL || textOut[0] != \'a\' || textOut[1] != \'\\0\') { printf("text changed\\n"); return 5; }',
    "  void* block = blaze_rt_array_new(2, sizeof(double));",
    "  ((double*)block)[0] = 3.0;",
    "  ((double*)block)[1] = 4.0;",
    '  void* cloned = blaze_rt_clone_block(block, "f64");',
    "  BlazeValue view = blaze_value_from_dynamic((double)(uintptr_t)cloned);",
    "  double* values = blaze_rt_dict_values(view);",
    "  if (blaze_rt_object_size(cloned) != 2 * sizeof(double)) { printf(\"wrong length\\n\"); return 2; }",
    "  void* list = blaze_rt_array_new(2, sizeof(double));",
    "  ((double*)list)[0] = 1.0;",
    "  ((double*)list)[1] = 2.0;",
    "  void* grown = blaze_rt_reallocate(list, 3 * sizeof(double));",
    "  ((double*)grown)[2] = 3.0;",
    "  BlazeValue grownValue = blaze_value_from_dynamic((double)(uintptr_t)grown);",
    "  double* entries = blaze_rt_dict_values(grownValue);",
    "  if (entries[0] != 1.0 || entries[2] != 3.0) { printf(\"grown list lost\\n\"); return 3; }",
    "  void* object = blaze_rt_object_new(16, 16);",
    "  double reference = blaze_value_ref(object);",
    "  blaze_rt_object_describe(object, \"value\\0\" \"0\\0\" \"f64\\0\" \"\\0\");",
    "  if (blaze_rt_to_number(blaze_rt_dict_get(blaze_value_from_dynamic(reference), \"value\")) != 0.0) { printf(\"described object refused\\n\"); return 4; }",
    '  printf("%.17g %.17g\\n", values[0], values[1]);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const path = join(directory, "probe.c");
  await writeFile(path, probe, "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, "-o", join(directory, "probe"), path, runtime.objectPath, "-lm"]);
  assert.equal(built.code, 0, built.stderr);
  const delivered = run(join(directory, "probe"), [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "3 4");
});

test("a region does not rewind over a block another region kept", async () => {
  // `first` allocates a block in its region and returns it; `second` opens a
  // region from another call site. A shared base would rewind over the block
  // `first` kept and hand its bytes to `second`; each loop's base begins at the
  // cursor the call found, so `second` cannot take what `first` still holds.
  const directory = await scratch("blaze-region-");
  const runtime = await buildStandaloneRuntime(directory);
  const probe = [
    "#include <stdio.h>",
    "#include <stdint.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "static double* first(void) {",
    "  blaze_rt_region_enter();",
    "  double* block = (double*)blaze_rt_array_new(2, sizeof(double));",
    "  block[0] = 11.0;",
    "  block[1] = 22.0;",
    "  blaze_rt_region_leave();",
    "  return block;",
    "}",
    "static double* second(void) {",
    "  blaze_rt_region_enter();",
    "  double* block = (double*)blaze_rt_array_new(2, sizeof(double));",
    "  block[0] = 33.0;",
    "  block[1] = 44.0;",
    "  blaze_rt_region_leave();",
    "  return block;",
    "}",
    "int main(void) {",
    "  double* live = first();",
    "  double* other = second();",
    "  if (live == other || live[0] != 11.0 || live[1] != 22.0) { printf(\"region took a live block\\n\"); return 1; }",
    '  printf("%.17g %.17g\\n", live[0], live[1]);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const path = join(directory, "probe.c");
  await writeFile(path, probe, "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, "-o", join(directory, "probe"), path, runtime.objectPath, "-lm"]);
  assert.equal(built.code, 0, built.stderr);
  const delivered = run(join(directory, "probe"), [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "11 22");
});

test("a region invocation keeps what another invocation returned", async () => {
  // A helper's loop begins its region on entry and rewinds it per turn. Two
  // calls of the helper each begin their own base, so the second call's turns
  // cannot take the block the first call returned and the caller still holds.
  const directory = await scratch("blaze-region-invocation-");
  const runtime = await buildStandaloneRuntime(directory);
  const probe = [
    "#include <stdio.h>",
    "#include <stdint.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "static double* grow(void) {",
    "  blaze_rt_region_begin();",
    "  double* out = NULL;",
    "  for (int i = 0; i < 2; i++) {",
    "    blaze_rt_region_rewind();",
    "    out = (double*)blaze_rt_array_new(2, sizeof(double));",
    "    out[0] = 11.0 + i;",
    "    out[1] = 22.0 + i;",
    "  }",
    "  blaze_rt_region_finish();",
    "  return out;",
    "}",
    "int main(void) {",
    "  double* first = grow();",
    "  double* second = grow();",
    "  if (first == second || first[0] != 12.0 || first[1] != 23.0) { printf(\"invocation took a live block\\n\"); return 1; }",
    '  printf("%.17g %.17g\\n", first[0], first[1]);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const path = join(directory, "probe.c");
  await writeFile(path, probe, "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, "-o", join(directory, "probe"), path, runtime.objectPath, "-lm"]);
  assert.equal(built.code, 0, built.stderr);
  const delivered = run(join(directory, "probe"), [], { timeoutMs: 60_000 });
  assert.equal(delivered.code, 0, delivered.stderr);
  assert.equal(delivered.stdout.trim(), "12 23");
});

test("a processor count past the stack arrays does not write past them", async () => {
  // The jobs and the thread handles of a team are two arrays on the stack of
  // whoever asked for the team, and the part count came from a processor count
  // read out of the host with nothing bounding it. A machine reporting more
  // processors than the arrays hold wrote one part past the end of each, over
  // the caller's frame: a segfault rather than a team. The count the host
  // reports is stubbed here, because a test machine has four of them and the
  // bound is what is under test.
  const directory = await scratch("blaze-parts-");
  const runtime = await buildStandaloneRuntime(directory);
  await writeFile(
    join(directory, "stub.c"),
    ["#include <unistd.h>", "long sysconf(int name) { (void)name; return 4096; }", ""].join("\n"),
    "utf8",
  );
  await writeFile(
    join(directory, "parts.c"),
    [
      "#include <stdio.h>",
      `#include "${RUNTIME_NAME}.h"`,
      "static double* out;",
      "static void turn(void* frame, size_t begin, size_t end) {",
      "  (void)frame;",
      "  for (size_t at = begin; at < end; at += 1) out[at] = (double)at * 2.0;",
      "}",
      "int main(void) {",
      "  setbuf(stdout, NULL);",
      "  const size_t count = 512;",
      `  out = (double*)${RUNTIME_NAME}_allocate(count * sizeof(double));`,
      `  ${RUNTIME_NAME}_parallel_for(count, turn, 0);`,
      "  for (size_t at = 0; at < count; at += 1) {",
      "    if (out[at] != (double)at * 2.0) { printf(\"wrong at %zu\\n\", at); return 1; }",
      "  }",
      '  printf("ok\\n");',
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  const binary = join(directory, "parts");
  const built = run(
    "gcc",
    ["-std=c11", "-O1", "-I", directory, "-o", binary, join(directory, "parts.c"), join(directory, "stub.c"), runtime.objectPath, "-lpthread", "-lm"],
    { timeoutMs: 120_000 },
  );
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 120_000 });
  assert.equal(result.code, 0, `a team is cut into what the stack holds:\n${result.stderr}`);
  assert.equal(result.stdout.trim(), "ok");
});

test("a string appended to itself is that string twice, and the block it left is not read", async () => {
  // The emitter binds one temporary per interpolated part, so a string written
  // into itself is one block named on both sides of the append. When the block
  // has no room to grow into, the append allocates, copies the left side, gives
  // the left side back and only then reads the right one — which is that block,
  // already released. A block too large for the pool is handed straight back to
  // the host, so the read after the release is not a value that happens to still
  // be there: it is memory the allocator took, and it faulted.
  const probe = [
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    "  /* Larger than the pool's chunk, so the block is the host's. */",
    "  const size_t n = 128 * 1024;",
    "  char* big = (char*)malloc(n + 1);",
    "  memset(big, 'A', n);",
    "  big[n] = 0;",
    `  const char* s = ${RUNTIME_NAME}_string_new((const unsigned char*)big, n);`,
    "  free(big);",
    `  const char* joined = ${RUNTIME_NAME}_string_append(s, s);`,
    `  if (${RUNTIME_NAME}_string_length(joined) != 2 * n) { printf("length %zu\\n", ${RUNTIME_NAME}_string_length(joined)); return 1; }`,
    "  for (size_t at = 0; at < 2 * n; at += 1) {",
    "    if (joined[at] != 'A') { printf(\"byte %zu is %c\\n\", at, joined[at]); return 2; }",
    "  }",
    `  ${RUNTIME_NAME}_release((void*)joined);`,
    `  ${RUNTIME_NAME}_finalize();`,
    '  printf("ok\\n");',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-self-append-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("release"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, `a string appended to itself must answer that string twice: ${result.stderr}`);
  assert.equal(result.stdout.trim(), "ok");
});

test("a block the slab pools is refused when it is released, as one given to the host is", async () => {
  // The magic is what stands between a released pointer and a second use of it,
  // and the pooled path returned before poisoning it: every block small enough
  // for a slab — every small object, every short string, every small array —
  // kept reading as live, so the check never fired for any of them. A second
  // release then linked the block to itself and the class handed the same
  // address out for ever, which is two live values in one piece of memory and a
  // program that writes through one and reads through the other.
  const probe = [
    "#include <stdio.h>",
    "#include <stdint.h>",
    "#include <stddef.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "",
    "int main(void) {",
    "  void* block = blaze_rt_allocate(64);",
    "  const blaze_rt_header* header = (const blaze_rt_header*)((const char*)block - BLAZE_RT_HEADER_SIZE);",
    '  if (header->magic != BLAZE_RT_MAGIC) { printf("a fresh block does not read as live\\n"); return 1; }',
    `  ${RUNTIME_NAME}_release(block);`,
    '  if (header->magic == BLAZE_RT_MAGIC) { printf("a pooled block still reads as live after its release\\n"); return 2; }',
    `  ${RUNTIME_NAME}_release(block);`,
    '  printf("a second release was refused\\n");',
    "  return 3;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-pooled-release-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("debug"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  // The refusal is the runtime's own: it prints its reason and stops, so the
  // probe's own last line is never reached.
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.notEqual(result.code, 3, `a second release of a pooled block must be refused: ${result.stdout}`);
  assert.match(result.stderr, /not a live runtime pointer/);
});

test("a release inside a region drops one reference and leaves the other holders", async () => {
  // A block in an open region is not recycled — the rewind takes the whole
  // region — but its count is still a count. It used to be cleared instead of
  // dropped, so a block three holders were holding read as free after one of
  // them released it: the next release took the recycling path for a block that
  // two holders were still reading, and the class handed the same address out
  // again.
  const probe = [
    "#include <stdio.h>",
    "#include <stdint.h>",
    "#include <stddef.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "",
    "int main(void) {",
    "  void* held = blaze_rt_allocate(64);",
    "  blaze_rt_retain(held);",
    "  blaze_rt_retain(held);",
    "  blaze_rt_region_enter();",
    "  blaze_rt_release(held);",
    "  blaze_rt_region_leave();",
    "  const blaze_rt_header* header = (const blaze_rt_header*)((const char*)held - BLAZE_RT_HEADER_SIZE);",
    '  printf("%llu\\n", (unsigned long long)header->references);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-region-refs-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("debug"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.stdout.trim(), "2", `two holders are still holding it: ${result.stderr}`);
});

test("a block that is resized has to be one its caller holds alone", async () => {
  // Resizing moves the bytes: a new block is made, the old one is released, and
  // every other holder of the old one is left pointing at what was just released.
  // Carrying the count across the move would keep the *new* block alive for
  // holders that are reading the old one, which is the same dangling pointer
  // with the count agreeing about it — so the shared case is refused by name
  // rather than answered with a block half the program's pointers are wrong
  // about.
  const probe = [
    "#include <stdio.h>",
    "#include <stdint.h>",
    "#include <stddef.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "",
    "int main(void) {",
    "  void* shared = blaze_rt_allocate(64);",
    "  blaze_rt_retain(shared);",
    "  void* moved = blaze_rt_array_resize(shared, 4096, 1);",
    '  printf("a shared block was resized into %p\\n", moved);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-shared-resize-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("debug"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.match(result.stderr, /must be the only reference/);
});

test("a region hands out a block whose read past the end is a zero, as the language answers it", async () => {
  // The alignment is added to a block on top of the payload rather than taken
  // out of the slack the allocator leaves, and those bytes are what a read past
  // the end of an array lands on: the program is allowed to make that read and
  // the language answers it as a zero. A region allocates with a call that
  // clears nothing, so it has to clear the slack as well as the payload — and
  // the region is rewound at the top of every turn, so the slack is exactly the
  // bytes the previous turn wrote there. Clearing the payload alone left a
  // fresh array reading back what the last one wrote past its end.
  const probe = [
    "#include <stdio.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    "  double seen[2] = {0.0, 0.0};",
    "  for (int turn = 0; turn < 2; turn += 1) {",
    `    ${RUNTIME_NAME}_region_enter();`,
    `    double* a = (double*)${RUNTIME_NAME}_array_new(4, sizeof(double));`,
    "    if (a == NULL) return 1;",
    "    a[0] = 1.0;",
    "    if (turn == 0) a[4] = 42.0;",
    "    seen[turn] = a[4];",
    `    ${RUNTIME_NAME}_region_leave();`,
    "  }",
    `  ${RUNTIME_NAME}_finalize();`,
    '  printf("%g %g\\n", seen[0], seen[1]);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-region-slack-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("release"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "42 0", "the second turn's array is a fresh one, so it reads zero past its end");
});

test("a region packs an uncleared block and keeps the slack of a cleared one", async () => {
  // A block that is cleared keeps a whole alignment of room past the end of its
  // payload, because those bytes are what a read past the end of it answers
  // with: the program is allowed to make that read and the language answers it
  // as a zero. A block that is not cleared has no such answer to give — its
  // caller writes every byte before reading any — so the only room it needs
  // past the header is what places its payload, and the header is three
  // sixteens long. A marked loop that builds a value per turn is the working
  // set of a whole program, so the packed form is worth its own test: a node of
  // sixteen bytes advances the cursor by sixty-four and not by eighty.
  const probe = [
    "#include <stdio.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    `  ${RUNTIME_NAME}_region_enter();`,
    `  char* a = (char*)${RUNTIME_NAME}_allocate_uninitialized(16);`,
    `  char* b = (char*)${RUNTIME_NAME}_allocate_uninitialized(16);`,
    `  double* cleared = (double*)${RUNTIME_NAME}_object_new(16, 8);`,
    "  if (a == NULL || b == NULL || cleared == NULL) return 1;",
    "  const int aligned = ((unsigned long long)a % 16) == 0 && ((unsigned long long)b % 16) == 0;",
    '  printf("%lld %d %g\\n", (long long)(b - a), aligned, cleared[2]);',
    `  ${RUNTIME_NAME}_region_leave();`,
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-region-packed-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("release"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout.trim(),
    "80 1 0",
    "an uncleared block is its header and its payload, and a cleared one still answers zero past its end",
  );
});

test("a region opened inside an open region does not take the outer turn's blocks", async () => {
  // A turn of a marked loop may call a function whose own turn is marked too:
  // the compiler marks the innermost loop it can on a path, which is a
  // statement about one body and says nothing about a call into another. The
  // inner region rewinding the shared cursor handed the outer turn's blocks out
  // a second time while the outer turn was still reading them, so a node written
  // before the call read back as whatever the callee built after it.
  const probe = [
    "#include <stdio.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    "  double seen[2] = {0.0, 0.0};",
    "  for (int turn = 0; turn < 2; turn += 1) {",
    `    ${RUNTIME_NAME}_region_enter();`,
    `    double* node = (double*)${RUNTIME_NAME}_array_new(4, sizeof(double));`,
    "    if (node == NULL) return 1;",
    "    node[0] = 7.0;",
    `    ${RUNTIME_NAME}_region_enter();`,
    `    double* scratch = (double*)${RUNTIME_NAME}_array_new(4, sizeof(double));`,
    "    if (scratch == NULL) return 1;",
    "    scratch[0] = 99.0;",
    `    ${RUNTIME_NAME}_region_leave();`,
    "    seen[turn] = node[0];",
    `    ${RUNTIME_NAME}_region_leave();`,
    "  }",
    `  ${RUNTIME_NAME}_finalize();`,
    '  printf("%g %g\\n", seen[0], seen[1]);',
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-region-nested-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("release"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "7 7", "the outer turn keeps its own block across the nested region");
});

test("a region block released after its region closed is not handed out again by the slab", async () => {
  // A block of a region is the region's own: the region hands its memory out
  // again on the next turn, so a block that is released must not reach the
  // slab's released list — the slab would hand those bytes out again while the
  // region is still rewound over them, and two blocks would be live in one
  // piece of memory.
  //
  // The release that comes while the region is open is answered by the depth:
  // nothing is recycled while a region is open. The release that comes after
  // the region closed is answered by the block itself, which has to be told
  // apart from a pooled one — the two share the marker that says "the base of
  // this block is nothing", and a block of a region whose base is nothing was
  // taken for a pooled one and put on the slab's list.
  const probe = [
    "#include <stdio.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    `  ${RUNTIME_NAME}_region_enter();`,
    `  void* held = ${RUNTIME_NAME}_object_new(64, 8);`,
    "  if (held == NULL) return 1;",
    `  ${RUNTIME_NAME}_region_leave();`,
    `  ${RUNTIME_NAME}_release(held);`,
    `  void* outside = ${RUNTIME_NAME}_object_new(64, 8);`,
    "  if (outside == NULL) return 2;",
    '  printf("%d\\n", outside == held);',
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-region-closed-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("release"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "0", "the block of the closed region is not the slab's to hand out again");
});

test("a region left more often than it was entered does not underflow", async () => {
  // A turn that leaves early — a break, or a return out of the function — has
  // the compiler write the closing call on that path as well as at the bottom
  // of the body, so one leave can arrive for no enter. Counting the depth
  // rather than holding a flag is what makes the extra leave end the region
  // instead of taking the count below zero, where the next enter would read as
  // nested one and the cursor would never be rewound again.
  const probe = [
    "#include <stdio.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "static double* turn(void) {",
    `  ${RUNTIME_NAME}_region_enter();`,
    `  double* block = (double*)${RUNTIME_NAME}_array_new(4, sizeof(double));`,
    "  if (block != NULL) block[0] = 1.0;",
    `  ${RUNTIME_NAME}_region_leave();`,
    "  return block;",
    "}",
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    // One leave too many: the depth stays at zero rather than wrapping, so the
    // two turns below are the outermost region's own and the second rewinds to
    // the block the first used.
    `  ${RUNTIME_NAME}_region_enter();`,
    `  ${RUNTIME_NAME}_region_leave();`,
    `  ${RUNTIME_NAME}_region_leave();`,
    "  double* first = turn();",
    "  double* second = turn();",
    "  if (first == NULL || second == NULL) return 1;",
    '  printf("%d\\n", first == second);',
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-region-underflow-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("release"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "1", "the next region rewinds to the block the first turn used");
});

test("a region block released after its region closed is not handed out again by the slab", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  // The same rule the C runtime answers, in the host that runs a Nim program:
  // a block of a region is the region's own, and a release of one after the
  // region closed must not put it on the slab's released list, where an
  // allocation made outside the region is handed those bytes while the region
  // is still rewound over them.
  const probe = [
    "blaze_rt_region_enter()",
    "let held = blaze_rt_object_new(64, 8)",
    "blaze_rt_region_leave()",
    "blaze_rt_release(cast[pointer](held))",
    "let outside = blaze_rt_object_new(64, 8)",
    "if cast[uint](held) == cast[uint](outside):",
    "  echo \"ALIASED\"",
    "else:",
    "  echo \"distinct\"",
    "blaze_rt_release(cast[pointer](outside))",
  ].join("\n");
  const directory = await scratch("blaze-nim-region-closed-");
  const source = join(directory, "region.nim");
  await writeFile(source, `${generateRuntimeAdapterSource()}\n${probe}\n`, "utf8");
  const binary = join(directory, "region");
  const built = run("nim", ["c", "--hints:off", "--warnings:off", "-d:release", `--nimcache:${join(directory, "cache")}`, `-o:${binary}`, source], {
    timeoutMs: 300_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const out = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stdout.trim(), "distinct");
});

test("the Nim adapter joins and clears strings as the C runtime does", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  // Three things the two runtimes have to answer alike, and did not.
  //
  // A joined string's length: both branches of the append leave a header
  // carrying the room the block has rather than the length of the string, and
  // `blaze_rt_text_length` answers `length - 1`, so `"a" + "b"` measured 17.
  //
  // A string handed to both sides: the emitter binds one temporary per
  // interpolated part, so a string written into itself is one block named
  // twice, and the append released the left side before it read the right one.
  //
  // Bytes of text that are not terminated: `$text` scans for the terminator
  // before the slice is taken, so a literal carrying an escape the language
  // writes as a byte of text was cut at that byte.
  const probe = [
    "let joined = blaze_rt_string_append(\"a\", \"b\")",
    "if blaze_rt_string_length(joined) != 2:",
    "  echo \"LENGTH \", blaze_rt_string_length(joined)",
    "var big = newString(400000)",
    "for i in 0 ..< 400000: big[i] = 'A'",
    "let s = blaze_rt_string_new(unsafeAddr big[0], 400000)",
    "let twice = blaze_rt_string_append(s, s)",
    "if blaze_rt_string_length(twice) != 800000:",
    "  echo \"SELFLEN \", blaze_rt_string_length(twice)",
    "for i in 0 ..< 800000:",
    "  if twice[i] != 'A':",
    "    echo \"SELFBYTE \", i",
    "    break",
    "blaze_rt_print_text_n(\"a\\0b\", 3)",
    "echo \"\"",
    "echo \"done\"",
  ].join("\n");
  const directory = await scratch("blaze-nim-strings-");
  const source = join(directory, "strings.nim");
  await writeFile(source, `${generateRuntimeAdapterSource()}\n${probe}\n`, "utf8");
  const binary = join(directory, "strings");
  const built = run("nim", ["c", "--hints:off", "--warnings:off", "-d:release", `--nimcache:${join(directory, "cache")}`, `-o:${binary}`, source], {
    timeoutMs: 300_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const out = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stdout, "a\0b\ndone\n");
});

test("the Nim adapter holds a dictionary as the C runtime does", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  // A dict is lowered to the five dictionary entry points of the ABI, and the
  // Nim adapter had none of them: every hosted build failed, because the host
  // names every entry point so the linker keeps the ones a candidate calls.
  // The probes below are one sequence of operations asked of both runtimes,
  // and what is compared is the answers. A key that is absent is NaN, which
  // is told apart from every value a key can hold; a key written twice is one
  // entry; and handle 0 names no dictionary, exactly as it names no other
  // dynamic value, so a read that found nothing cannot name the first value
  // that was registered.
  const operations = [
    "len0",
    "has0",
    "get0",
    "same",
    "geta",
    "len1",
    "hasa",
    "over",
    "len2",
    "len3",
    "hasb",
    "getx",
    "hasx",
    "len4",
    "gete",
    "lene",
    "nulllen",
    "nullhas",
    "nullget",
    "nullset",
    "push",
    "beyond",
    "number",
    "zero",
  ];
  const expected = `${operations.map((name) => `${name} 1`).join("\n")}\n`;
  const cProbe = [
    "#include <stdio.h>",
    "#include <math.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "",
    "static void show(const char* label, int yes) {",
    '  printf("%s %d\\n", label, yes ? 1 : 0);',
    "}",
    "",
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    `  double d = ${RUNTIME_NAME}_dict_new();`,
    `  show("len0", ${RUNTIME_NAME}_dict_len(d) == 0.0);`,
    `  show("has0", ${RUNTIME_NAME}_dict_has(d, "a") == 0.0);`,
    `  show("get0", isnan(${RUNTIME_NAME}_dict_get(d, "a")));`,
    `  show("same", ${RUNTIME_NAME}_dict_set(d, "a", 15.0) == d);`,
    `  show("geta", ${RUNTIME_NAME}_dict_get(d, "a") == 15.0);`,
    `  show("len1", ${RUNTIME_NAME}_dict_len(d) == 1.0);`,
    `  show("hasa", ${RUNTIME_NAME}_dict_has(d, "a") == 1.0);`,
    `  ${RUNTIME_NAME}_dict_set(d, "a", 25.0);`,
    `  show("over", ${RUNTIME_NAME}_dict_get(d, "a") == 25.0);`,
    `  show("len2", ${RUNTIME_NAME}_dict_len(d) == 1.0);`,
    `  ${RUNTIME_NAME}_dict_set(d, "b", 3.0);`,
    `  show("len3", ${RUNTIME_NAME}_dict_len(d) == 2.0);`,
    `  show("hasb", ${RUNTIME_NAME}_dict_has(d, "b") == 1.0);`,
    `  show("getx", isnan(${RUNTIME_NAME}_dict_get(d, "x")));`,
    `  show("hasx", ${RUNTIME_NAME}_dict_has(d, "x") == 0.0);`,
    `  show("len4", ${RUNTIME_NAME}_dict_len(d) == 2.0);`,
    `  ${RUNTIME_NAME}_dict_set(d, "", 7.0);`,
    `  show("gete", ${RUNTIME_NAME}_dict_get(d, "") == 7.0);`,
    `  show("lene", ${RUNTIME_NAME}_dict_len(d) == 3.0);`,
    `  show("nulllen", ${RUNTIME_NAME}_dict_len(0.0) == 0.0);`,
    `  show("nullhas", ${RUNTIME_NAME}_dict_has(0.0, "a") == 0.0);`,
    `  show("nullget", isnan(${RUNTIME_NAME}_dict_get(0.0, "a")));`,
    `  show("nullset", isnan(${RUNTIME_NAME}_dict_set(0.0, "a", 1.0)));`,
    `  double array = ${RUNTIME_NAME}_dyn_array_new();`,
    `  ${RUNTIME_NAME}_array_push(array, 42.0);`,
    `  show("push", ${RUNTIME_NAME}_array_get(array, 0.0) == 42.0);`,
    `  show("beyond", ${RUNTIME_NAME}_array_get(array, 5.0) == 0.0);`,
    `  show("number", ${RUNTIME_NAME}_to_number(${RUNTIME_NAME}_array_get(array, 5.0)) == 0.0);`,
    `  show("zero", ${RUNTIME_NAME}_to_number(0.0) == 0.0);`,
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const nimProbe = [
    "proc show(label: string, yes: bool) =",
    '  if yes: echo label, " 1" else: echo label, " 0"',
    "",
    "let d = blaze_rt_dict_new()",
    'show("len0", blaze_rt_dict_len(d) == 0.0)',
    'show("has0", blaze_rt_dict_has(d, "a") == 0.0)',
    'show("get0", blaze_rt_dict_get(d, "a") != blaze_rt_dict_get(d, "a"))',
    'show("same", blaze_rt_dict_set(d, "a", 15.0) == d)',
    'show("geta", blaze_rt_dict_get(d, "a") == 15.0)',
    'show("len1", blaze_rt_dict_len(d) == 1.0)',
    'show("hasa", blaze_rt_dict_has(d, "a") == 1.0)',
    'discard blaze_rt_dict_set(d, "a", 25.0)',
    'show("over", blaze_rt_dict_get(d, "a") == 25.0)',
    'show("len2", blaze_rt_dict_len(d) == 1.0)',
    'discard blaze_rt_dict_set(d, "b", 3.0)',
    'show("len3", blaze_rt_dict_len(d) == 2.0)',
    'show("hasb", blaze_rt_dict_has(d, "b") == 1.0)',
    'show("getx", blaze_rt_dict_get(d, "x") != blaze_rt_dict_get(d, "x"))',
    'show("hasx", blaze_rt_dict_has(d, "x") == 0.0)',
    'show("len4", blaze_rt_dict_len(d) == 2.0)',
    'discard blaze_rt_dict_set(d, "", 7.0)',
    'show("gete", blaze_rt_dict_get(d, "") == 7.0)',
    'show("lene", blaze_rt_dict_len(d) == 3.0)',
    'show("nulllen", blaze_rt_dict_len(0.0) == 0.0)',
    'show("nullhas", blaze_rt_dict_has(0.0, "a") == 0.0)',
    'show("nullget", blaze_rt_dict_get(0.0, "a") != blaze_rt_dict_get(0.0, "a"))',
    'show("nullset", blaze_rt_dict_set(0.0, "a", 1.0) != blaze_rt_dict_set(0.0, "a", 1.0))',
    "let array = blaze_rt_dyn_array_new()",
    "discard blaze_rt_array_push(array, 42.0)",
    'show("push", blaze_rt_array_get(array, 0.0) == 42.0)',
    'show("beyond", blaze_rt_array_get(array, 5.0) == 0.0)',
    'show("number", blaze_rt_to_number(blaze_rt_array_get(array, 5.0)) == 0.0)',
    'show("zero", blaze_rt_to_number(0.0) == 0.0)',
  ].join("\n");

  const root = await scratch("blaze-dict-");
  const plain = join(root, "plain");
  await mkdir(plain);
  await writeFile(join(plain, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(plain, `${RUNTIME_NAME}.c`), runtimeSourceSource(), "utf8");
  await writeFile(join(plain, "probe.c"), cProbe, "utf8");
  const built = run("gcc", ["-std=c11", "-O2", "-D_POSIX_C_SOURCE=200809L", "-o", "h", "probe.c", `${RUNTIME_NAME}.c`, "-lm"], {
    cwd: plain,
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const fromPlain = run(join(plain, "h"), [], { cwd: plain, timeoutMs: 60_000 });
  assert.equal(fromPlain.code, 0, fromPlain.stderr);
  assert.equal(fromPlain.stdout, expected, "the C runtime holds a dictionary as the ABI states");

  const hosted = join(root, "hosted");
  await mkdir(hosted);
  const source = join(hosted, "dict.nim");
  await writeFile(source, `${generateRuntimeAdapterSource()}\n${nimProbe}\n`, "utf8");
  const binary = join(hosted, "dict");
  const compiled = run("nim", ["c", "--hints:off", "--warnings:off", "-d:release", `--nimcache:${join(hosted, "cache")}`, `-o:${binary}`, source], {
    timeoutMs: 300_000,
  });
  assert.equal(compiled.code, 0, compiled.stderr);
  const fromHosted = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(fromHosted.code, 0, fromHosted.stderr);
  assert.equal(fromHosted.stdout, expected, "the Nim adapter holds a dictionary as the ABI states");
});

test("a block released inside an open region is not handed out again by the slab", async (t) => {
  if (!nimAvailable) {
    t.skip("the Nim compiler is not installed");
    return;
  }
  // The region is rewound at the top of every turn, so a block released inside
  // it is still wanted: the rewind takes the whole region back, and the next
  // turn's block is the same bytes on purpose. What must not happen is that
  // block reaching the slab's released list, where an allocation made outside
  // the region is handed those bytes while the region is still rewound over
  // them — two live blocks in one piece of memory.
  const probe = [
    "blaze_rt_region_enter()",
    "let held = blaze_rt_object_new(64, 8)",
    "blaze_rt_release(cast[pointer](held))",
    "blaze_rt_region_leave()",
    "let outside = blaze_rt_object_new(64, 8)",
    "if cast[uint](held) == cast[uint](outside):",
    "  echo \"ALIASED\"",
    "else:",
    "  echo \"distinct\"",
    "blaze_rt_release(cast[pointer](outside))",
  ].join("\n");
  const directory = await scratch("blaze-nim-region-");
  const source = join(directory, "region.nim");
  await writeFile(source, `${generateRuntimeAdapterSource()}\n${probe}\n`, "utf8");
  const binary = join(directory, "region");
  const built = run("nim", ["c", "--hints:off", "--warnings:off", "-d:release", `--nimcache:${join(directory, "cache")}`, `-o:${binary}`, source], {
    timeoutMs: 300_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const out = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stdout.trim(), "distinct");
});


test("the runtime reads a date text back to the milliseconds it names", async () => {
  // `Date.parse` stands in the compiler's own build stamps, so the runtime
  // has to answer what the platform answers for the texts `toISOString`
  // writes: the millisecond past the epoch for every complete form, and NaN
  // where the text names no date.
  const probe = [
    "#include <math.h>",
    "#include <stdio.h>",
    "#include <string.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    '  if (blaze_rt_date_parse("2026-11-06T03:21:45.123Z") != 1793935305123.0) return 1;',
    '  if (blaze_rt_date_parse("1970-01-01") != 0.0) return 2;',
    '  if (blaze_rt_date_parse("2026-11-06T05:00:00+01:30") != 1793935800000.0) return 3;',
    '  if (!isnan(blaze_rt_date_parse("not a date"))) return 4;',
    '  if (!isnan(blaze_rt_date_parse(""))) return 5;',
    '  if (blaze_rt_date_parse("2024-02-29T12:00:00Z") != 1709208000000.0) return 6;',
    '  if (blaze_rt_date_parse("2026-11-06") != 1793923200000.0) return 7;',
    '  if (blaze_rt_date_parse("2026-11-06T03:21:45Z") != 1793935305000.0) return 8;',
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-date-parse-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("debug"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, `the milliseconds are the ones the language names (exit ${result.code})`);
});

test("the SHA-256 hasher answers the digest the runtime is named for", async () => {
  // The self-hosting fingerprint is `createHash("sha256")`, so the runtime has
  // to answer the digest the algorithm names. The lengths are the ones the
  // padding is a question at: nothing, fewer bytes than the length field,
  // exactly the fifty-six bytes that start a second block, a full block, and
  // more than one.
  const vectors: [number, string][] = [
    [0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    [55, "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318"],
    [56, "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a"],
    [64, "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"],
    [1000, "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"],
  ];
  const checks = vectors.map(([length, digest]) => {
    const text = "a".repeat(length);
    return [
      "  hasher = blaze_rt_sha256_create();",
      `  hasher = blaze_rt_sha256_update(hasher, ${JSON.stringify(text)});`,
      `  if (strcmp(blaze_rt_to_text(blaze_rt_sha256_digest(hasher)), "${digest}") != 0) return ${100 + length};`,
    ].join("\n");
  });
  const probe = [
    "#include <stdio.h>",
    "#include <string.h>",
    `#include "${RUNTIME_NAME}.h"`,
    "int main(void) {",
    `  ${RUNTIME_NAME}_initialize();`,
    "  /* `createHash`, one update, and the digest of the text. */",
    '  BlazeValue hasher = blaze_rt_sha256_create();',
    '  hasher = blaze_rt_sha256_update(hasher, "abc");',
    '  if (strcmp(blaze_rt_to_text(blaze_rt_sha256_digest(hasher)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") != 0) return 1;',
    "  /* Two updates are the update of the two texts joined. */",
    "  hasher = blaze_rt_sha256_create();",
    '  hasher = blaze_rt_sha256_update(hasher, "a");',
    '  hasher = blaze_rt_sha256_update(hasher, "bc");',
    '  if (strcmp(blaze_rt_to_text(blaze_rt_sha256_digest(hasher)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") != 0) return 2;',
    ...checks,
    `  ${RUNTIME_NAME}_finalize();`,
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const directory = await scratch("blaze-sha256-");
  await writeFile(join(directory, `${RUNTIME_NAME}.h`), runtimeHeaderSource(), "utf8");
  await writeFile(join(directory, "runtime.c"), runtimeSourceSource("debug"), "utf8");
  await writeFile(join(directory, "probe.c"), probe, "utf8");
  const binary = join(directory, "probe");
  const built = run("gcc", ["-std=c11", "-O2", "-I", directory, join(directory, "probe.c"), join(directory, "runtime.c"), "-o", binary, "-lm"], {
    timeoutMs: 120_000,
  });
  assert.equal(built.code, 0, built.stderr);
  const result = run(binary, [], { timeoutMs: 60_000 });
  assert.equal(result.code, 0, `the digest is the one the algorithm names (exit ${result.code})`);
});
