/**
 * The self-hosting fixed point, as an opt-in integration test.
 *
 * A fixed point is three builds of the same tree: the Node compiler builds
 * stage 1, stage 1 builds stage 2, and stage 2 builds stage 3. The stages are
 * compared on what a build answers — IR text, command results and delivered
 * program output — not on the bytes of the binaries, which a timestamp or a
 * linker's own ordering changes.
 *
 * Three compiler builds take minutes each and need a C toolchain, so the test
 * runs only when BLAZE_FIXED_POINT is set. The unit suite stays fast; a release
 * check sets the variable and runs this file on its own.
 */

import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { run } from "../core/process.ts";
import { projectIdFor } from "../compiler.ts";

const enabled = process.env["BLAZE_FIXED_POINT"] === "1";
const root = resolve(import.meta.dirname ?? ".", "..");
const project = join(root, "blaze.toml");
const state = join(root, ".blaze");

interface BuildStatus {
  status?: string;
  output?: string;
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function command(compiler: string[], args: readonly string[], cwd: string, timeoutMs = 60 * 1000): CommandResult {
  const result = run(compiler[0] as string, [...compiler.slice(1), ...args], { cwd, timeoutMs });
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

function inspectIn(compiler: string[], name: string, cwd: string): BuildStatus {
  const result = command(compiler, ["inspect", name], cwd);
  assert.equal(result.code, 0, `${compiler.join(" ")} inspect failed:\n${result.stderr}`);
  return JSON.parse(result.stdout) as BuildStatus;
}

function inspect(compiler: string[]): BuildStatus {
  return inspectIn(compiler, "compiler", root);
}

/** The binary a stage delivered, which the next stage runs. */
function delivered(compiler: string[], stage: string): string {
  const status = inspect(compiler);
  assert.equal(status.status, "success", `the stage did not build: ${JSON.stringify(status)}`);
  assert.ok(status.output !== undefined, "the stage has no output path");
  const binary = resolve(state, status.output as string);
  assert.ok(existsSync(binary), `the stage did not deliver ${binary}`);
  // The next build writes the same output path, so the binary this stage ran
  // is kept beside it. Reading the path after the next build would compare a
  // stage with itself.
  const kept = `${binary}.${stage}`;
  copyFileSync(binary, kept);
  chmodSync(kept, 0o755);
  return kept;
}

function build(compiler: string[]): void {
  // A recompile reviews every one of the compiler's ~7800 functions from the
  // semantic IR before any code is generated. That is a CPU-bound pass over the
  // whole module graph and takes about a minute now; the old half-hour limit
  // killed a build that was still making progress rather than one that had
  // failed.
  const result = command(compiler, ["build", project, "--recompile", "--verify", "none"], root, 8 * 60 * 60 * 1000);
  assert.equal(result.code, 0, `${compiler.join(" ")} failed:\n${result.stderr}\n${result.stdout}`);
}

/**
 * Removes what the next stage regenerates: the per-function work tree and the
 * aggregate records. One compiler build writes tens of gigabytes of them, and
 * keeping every stage's would fill the disk before stage 3. The build record,
 * contract and delivered binary are what the next stage reads.
 */
function cleanWork(): void {
  const projects = join(state, "projects");
  if (!existsSync(projects)) return;
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(projects, entry.name);
    rmSync(join(directory, "work"), { recursive: true, force: true });
    // The contract and input records are the frontend's cache. A stage with a
    // source tree of its own re-resolves them; leaving a one-gigabyte contract
    // beside a small JSON reader is the storage hazard the build already knows.
    for (const file of ["generation.json", "incremental.json", "candidates.json", "contract.json", "input.json"]) {
      rmSync(join(directory, file), { force: true });
    }
  }
}

function ir(compiler: string[], fn: string): string {
  const result = command(compiler, ["ir", project, "--function", fn], root, 10 * 60 * 1000);
  assert.equal(result.code, 0, `${compiler.join(" ")} ir ${fn} failed:\n${result.stderr}`);
  return result.stdout;
}

/** A source fixture and the project file that turns it into a build. */
function fixture(
  directory: string,
  source: string,
  files: Readonly<Record<string, string | Uint8Array>> = {},
  project?: readonly string[],
): { cwd: string; name: string } {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "main.ts"), source, "utf8");
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, name), bytes);
  writeFileSync(join(directory, "blaze.toml"), (project ?? [
    'language = "typescript"',
    'sourceFile = "main.ts"',
    // The deliverable compiler is built through the C backend, so the programs
    // it is asked to build here take the same path.
    'output = "c"',
    'backend = "c"',
    "verifyProgram = false",
    "verifyCandidates = false",
    "benchmarkCandidates = false",
    "",
  ]).join("\n"), "utf8");
  return { cwd: directory, name: projectIdFor(join(directory, "blaze.toml")) };
}

/**
 * A build's answer for a fixture: the command itself, the IR of its function,
 * and the output of the program the build delivered. A difference in any of
 * them is a difference in what the compiler resolved from the same source.
 */
function fixtureAnswer(compiler: string[], at: { cwd: string; name: string }, fn: string): CommandResult & { ir: string; program: CommandResult } {
  const built = command(compiler, ["build", "blaze.toml", "--recompile", "--verify", "none"], at.cwd, 10 * 60 * 1000);
  assert.equal(built.code, 0, `fixture build failed:\n${built.stderr}\n${built.stdout}`);
  const status = inspectIn(compiler, at.name, at.cwd);
  assert.equal(status.status, "success", `the fixture did not build: ${JSON.stringify(status)}`);
  assert.ok(status.output !== undefined, "the fixture has no output path");
  const binary = resolve(at.cwd, ".blaze", status.output as string);
  assert.ok(existsSync(binary), `the fixture did not deliver ${binary}`);
  // A native delivery copies the linked program; the copy keeps the bytes and
  // not the executable bit. The stage comparison runs the program, so the bit
  // is put back here rather than left to the host's copy.
  chmodSync(binary, 0o755);
  const printed = command(compiler, ["ir", "blaze.toml", "--function", fn], at.cwd);
  assert.equal(printed.code, 0, `fixture IR failed:\n${printed.stderr}\n${printed.stdout}`);
  const program = command([binary], [], at.cwd);
  assert.equal(program.code, 0, `fixture program failed:\n${program.stderr}\n${program.stdout}`);
  return { ...built, ir: printed.stdout, program };
}

/** The record fields a stage may answer differently without the answers being different. */
const VOLATILE: Record<string, true> = {
  startedAt: true, finishedAt: true, durationMs: true, duration: true,
  createdAt: true, updatedAt: true, elapsedMs: true,
};

/** A build record with the clock, the durations and the absolute paths taken out. */
function normalised(record: unknown, root: string): unknown {
  if (Array.isArray(record)) return record.map((one) => normalised(one, root));
  if (typeof record === "string") return record.split(root).join("<root>").replace(/\/[^ "]*\/\.blaze\//g, "<state>/");
  if (typeof record !== "object" || record === null) return record;
  const out: Record<string, unknown> = {};
  for (const [key, held] of Object.entries(record as Record<string, unknown>)) {
    if (VOLATILE[key] === true) continue;
    out[key] = normalised(held, root);
  }
  return out;
}

test("the native compiler reaches a fixed point over the compiler tree", { skip: !enabled }, () => {
  // Stage 1 is built by Node from the installed tree. The state the test starts
  // from is regenerable, and the contract a previous build left is not what
  // this stage is said to be built from.
  const node = ["node", join(root, "cli.ts")];
  cleanWork();
  build(node);
  const stage1 = delivered(node, "stage1");
  // The record is read where the stage finished: the stored record is the
  // project's one current record, and reading it after the next build reads
  // that build's answer for every stage.
  const record1 = normalised(inspect(node), state);
  cleanWork();

  // Stage 2 and stage 3 are built by the previous stage's binary.
  const one = [stage1];
  build(one);
  const stage2 = delivered(one, "stage2");
  const record2 = normalised(inspect(one), state);
  cleanWork();

  const two = [stage2];
  build(two);
  const stage3 = delivered(two, "stage3");
  const record3 = normalised(inspect(two), state);
  cleanWork();

  // The record the stage wrote is the answer the build reports: the status, the
  // selected candidate, the backend and the engine stamp agree. The clock, the
  // durations and the absolute paths are the run's, not the answer's.
  assert.deepEqual(record2, record1, "the stage 1 and stage 2 build records agree");
  assert.deepEqual(record3, record2, "the stage 2 and stage 3 build records agree");

  // The IR a stage answers for the same function is the fixed point: a
  // difference means a stage changed what it resolves from the same source.
  const functions = ["runBuild", "contractPhaseFor", "programValue", "describeModule"];
  for (const fn of functions) {
    const fromOne = ir(one, fn);
    const fromTwo = ir(two, fn);
    const fromThree = ir([stage3], fn);
    assert.equal(fromTwo, fromOne, `${fn} changed between stage 1 and stage 2`);
    assert.equal(fromThree, fromTwo, `${fn} changed between stage 2 and stage 3`);
  }

  // The same tree must answer the same thing for programs it is asked to build,
  // and must refuse the same source with the same diagnostic.
  const scratch = mkdtempSync(join(tmpdir(), "blaze-fixed-point-"));
  try {
    const program = fixture(join(scratch, "program"), [
      "export function double(n: number): number { return n * 2; }",
      "console.log(double(21));",
      "",
    ].join("\n"));
    const compilers = [node, one, two, [stage3]];
    const expected = fixtureAnswer(compilers[0] as string[], program, "double");
    assert.equal(expected.program.stdout, "42\n", "the fixture program prints what the source prints");
    for (const compiler of compilers.slice(1)) {
      assert.deepEqual(fixtureAnswer(compiler as string[], program, "double"), expected, "a fixture answer changed between stages");
    }

    const zeroByte = fixture(join(scratch, "zero-byte"), [
      "export function run(): string {",
      "  const text = fs.readFileSync(`data.bin`, `utf8`) as string;",
      "  return `${text.length}`;",
      "}",
      "console.log(run());",
      "",
    ].join("\n"), { "data.bin": Uint8Array.from([0x61, 0x00, 0x62]) });
    const zeroExpected = fixtureAnswer(compilers[0] as string[], zeroByte, "run");
    assert.equal(zeroExpected.program.stdout, "3\n", "the fixture text holds its zero byte");
    for (const compiler of compilers.slice(1)) {
      assert.deepEqual(fixtureAnswer(compiler as string[], zeroByte, "run"), zeroExpected, "the zero-byte answer changed between stages");
    }

    // A project file whose strings carry escapes: the Node adapter reads them
    // with smol-toml and a native stage reads them with the compiler's own
    // parser. Both must name the same source file and deliver the same output.
    const tomlEscape = fixture(join(scratch, "toml-escape"), [
      "export function answer(): number { return 7; }",
      "console.log(answer());",
      "",
    ].join("\n"), {}, [
      'language = "typescript"',
      'sourceFile = "m\\u0061in.ts"',
      'output = "\\u0063"',
      'backend = "\\u0063"',
      "verifyProgram = false",
      "verifyCandidates = false",
      "benchmarkCandidates = false",
      "",
    ]);
    const tomlExpected = fixtureAnswer(compilers[0] as string[], tomlEscape, "answer");
    assert.equal(tomlExpected.program.stdout, "7\n", "the escaped project names its source and output");
    for (const compiler of compilers.slice(1)) {
      assert.deepEqual(fixtureAnswer(compiler as string[], tomlEscape, "answer"), tomlExpected, "the escaped project answer changed between stages");
    }

    // A child that fills its output pipe before reading its stdin, while the
    // compiler feeds it more input than a pipe holds. Writing the whole input
    // first deadlocks; the runner has to write beside reading.
    const spawnPipes = fixture(join(scratch, "spawn-pipes"), [
      "export function run(): number {",
      "  const text = fs.readFileSync(`input.txt`, `utf8`) as string;",
      '  const result = runCommand("yes x | head -c 200000; cat >/dev/null; printf done", text, 10000, "");',
      "  return result.length;",
      "}",
      "console.log(run());",
      "",
    ].join("\n"), { "input.txt": "x".repeat(200000) });
    const spawnExpected = fixtureAnswer(compilers[0] as string[], spawnPipes, "run");
    assert.equal(spawnExpected.program.stdout, "700075\n", "the fixture child drained both pipes");
    for (const compiler of compilers.slice(1)) {
      assert.deepEqual(fixtureAnswer(compiler as string[], spawnPipes, "run"), spawnExpected, "the spawn-pipe answer changed between stages");
    }

    // A native compiler has no WebAssembly engine and no child with one, so a
    // wasm target is refused at target resolution before the assembler or the
    // compiler binary itself is spawned. The three native stages answer the
    // same refusal; Node starts with an engine and is not part of this compare.
    const wasmTarget = fixture(join(scratch, "wasm-target"), [
      "export function answer(): number { return 42; }",
      "console.log(answer());",
      "",
    ].join("\n"), {}, [
      'language = "typescript"',
      'sourceFile = "main.ts"',
      'output = "wasm"',
      "verifyProgram = false",
      "verifyCandidates = false",
      "benchmarkCandidates = false",
      "",
    ]);
    const wasmRefusals: CommandResult[] = [];
    for (const compiler of compilers.slice(1)) {
      rmSync(join(wasmTarget.cwd, ".blaze"), { recursive: true, force: true });
      const refusedWasm = command(compiler as string[], ["build", "blaze.toml", "--recompile", "--verify", "none"], wasmTarget.cwd, 10 * 60 * 1000);
      assert.notEqual(refusedWasm.code, 0, "a native stage refuses a wasm target");
      assert.match(refusedWasm.stderr, /this host cannot validate a WebAssembly module/, "the refusal names the missing engine");
      wasmRefusals.push(refusedWasm);
    }
    assert.deepEqual(wasmRefusals[1], wasmRefusals[0], "the wasm refusal changed between stage 1 and stage 2");
    assert.deepEqual(wasmRefusals[2], wasmRefusals[1], "the wasm refusal changed between stage 2 and stage 3");

    const refusal = fixture(join(scratch, "refusal"), [
      "export function unknown(n: number): number { return missing + n; }",
      "",
    ].join("\n"));
    const refused = command(node, ["ir", "blaze.toml", "--function", "unknown"], refusal.cwd);
    assert.notEqual(refused.code, 0, "the frontend refuses the fixture");
    for (const compiler of compilers.slice(1)) {
      assert.deepEqual(command(compiler as string[], ["ir", "blaze.toml", "--function", "unknown"], refusal.cwd), refused, "the refusal changed between stages");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
