/**
 * The rules a review may propose, as they behave on real functions.
 *
 * A proposal is a name and a block, and the compiler answers it by rewriting
 * the IR or by saying why it will not. What is checked here is both halves:
 * that a rule which holds produces a function the compiler may still lower —
 * and computes what the original computed — and that a rule which does not
 * hold is refused with a reason rather than applied to something it was not
 * aimed at.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProposal, describeSites, inlineCalls, renameBindings, replaceBlockIds, REPAIR_RULES, type RepairOutcome } from "../semantics/repair.ts";
import { printSemanticFunction, parseSemanticFunction } from "../semantics/ir-text.ts";
import { validateSemanticFunction } from "../semantics/ir-validate.ts";
import { foldedCandidate } from "../codegen.ts";
import { parseReview, type Proposal } from "../core/proposal.ts";
import { phaseOf, semanticsOf } from "./phase.ts";
import type { SemanticBlock, SemanticFunction, SemanticType } from "../core/semantic-ir.ts";
import type { Candidate, FunctionContract, ProgramContract } from "../core/types.ts";

/** The proposals a review of `answer` carries, or nothing if it cannot be read. */
function proposalsIn(answer: string): Proposal[] {
  const parsed = parseReview(answer);
  assert.ok("review" in parsed, `the answer is not a review: ${"unusable" in parsed ? parsed.unusable : ""}`);
  return [...parsed.review.proposals];
}

function repaired(...proposals: string[]): string {
  return ["verdict: repaired", "reason: for the test", ...proposals.map((one) => `proposal: ${one}`)].join("\n");
}

const LIBRARY: Record<string, string> = {
  "main.ts": "import { work, twice } from './lib.ts';\nconsole.log(work(2));\n",
  "lib.ts": [
    "export function twice(x: number): number {",
    "  return x + x;",
    "}",
    "",
    "export function work(scale: number): number {",
    "  let total = 0;",
    "  for (let i = 0; i < 4; i += 1) {",
    "    total += (i * scale) / 8 + (i * scale) / 16 + (i * scale) / (scale * scale) + (i * scale) / (scale * scale);",
    "  }",
    "  return total + twice(scale);",
    "}",
    "",
    "export function plain(scale: number): number {",
    "  let total = 0;",
    "  for (let i = 0; i < 4; i += 1) {",
    "    total += i * scale;",
    "  }",
    "  return total;",
    "}",
    "",
    "export function shadow(t: number, u: number): number {",
    "  let total = t;",
    "  if (t > 3) {",
    "    let t = 100;",
    "    total = t + u;",
    "  }",
    "  return total;",
    "}",
    "",
    "export function caller(x: number, u: number): number {",
    "  return shadow(x, u) + shadow(x + 1, u);",
    "}",
    "",
    "export function twiceOf(x: number): number {",
    "  return x + x;",
    "}",
    "",
    "export function twoCalls(a: number, b: number): number {",
    "  return twiceOf(a) + twiceOf(b);",
    "}",
    "",
    "export function partly(one: number, two: number): number {",
    "  return twiceOf(one) + twiceOf(twiceOf(two));",
    "}",
    "",
    "export function shell(v: number): number {",
    "  return v + 1;",
    "}",
    "",
    "export function wrapped(t: number): number {",
    "  return shell(twiceOf(t));",
    "}",
    "",
  ].join("\n"),
};

const phase = phaseOf("typescript", LIBRARY, "main.ts");
const program: ProgramContract = phase.program;
const semantics = semanticsOf(phase);
const contracts: Record<string, FunctionContract> = Object.fromEntries(
  program.files.flatMap((file) => Object.entries(file.functions)),
);
const context = { functions: new Map(Object.entries(semantics)) };

function resolved(name: string): SemanticFunction {
  return semantics[name] as SemanticFunction;
}

/** Applies one proposal and hands back the revision, or the refusal. */
function apply(name: string, proposal: Proposal): { ir: string; note: string; partial?: readonly string[] } | { refused: string } {
  const outcome = applyProposal(resolved(name), proposal, context);
  if ("refused" in outcome) return outcome;
  // Every rule has to leave a function the compiler may lower: that is what
  // makes an applied proposal an artifact rather than an edit.
  validateSemanticFunction(outcome.applied, contracts[name]);
  return { ir: printSemanticFunction(outcome.applied), note: outcome.note, partial: outcome.partial };
}

test("the catalogue is the one the prompt offers, and every rule is applied and refused by it", () => {
  assert.deepEqual(
    REPAIR_RULES.map((rule) => rule.name),
    ["hoist-invariant", "common-subexpression", "reciprocal-multiply", "inline-call"],
  );
  for (const rule of REPAIR_RULES) {
    assert.ok(rule.summary.length > 0, `${rule.name} says what it does`);
    assert.ok(rule.applies.length > 0, `${rule.name} says when it holds`);
  }
});

test("the two rules that bind a value say a read of memory is never one", () => {
  // A model reads `applies` before it proposes and cannot read the rule, so an
  // exclusion the text leaves out is one it proposes against. A memory read is
  // the exclusion that actually refuses rules in practice — the IR holds no
  // length and no null test — and it is not visible in the shape of the value.
  for (const rule of REPAIR_RULES.filter((entry) => entry.name === "hoist-invariant" || entry.name === "common-subexpression")) {
    assert.match(rule.applies, /read of memory/, `${rule.name} says a read of memory is excluded`);
  }
});

test("a loop is named by the block it leaves for, and the site index says so", () => {
  const sites = describeSites(resolved("work"));
  assert.ok(sites.some((line) => /^loop b\d+:/.test(line)), sites.join("\n"));
  assert.ok(sites.some((line) => /^block entry: the function body/.test(line)), sites.join("\n"));
});

test("hoist-invariant binds a value a loop computes again above the loop", () => {
  // `scale * scale` is computed twice per iteration and never changes, so it
  // is bound once above the loop and read by name inside it. `i * scale` is
  // computed just as often and is left where it is: it reads the counter, and
  // the counter is a different value on every iteration.
  const outcome = apply("work", proposalsIn(repaired("hoist-invariant b1"))[0] as Proposal);
  assert.ok("ir" in outcome, "the rule applies");
  assert.match(outcome.ir, /let value\[f64\] hoisted\d+ immutable = \[mul\[f64\] local\[f64\] scale local\[f64\] scale\]/);
  assert.match(outcome.ir, /\[div\[f64\] \[mul\[f64\] local\[f64\] i local\[f64\] scale\] local\[f64\] hoisted\d+\]/);
  assert.match(outcome.note, /hoisted 1 value\(s\) out of b1/);
});

test("hoist-invariant refuses a loop that computes nothing twice", () => {
  const outcome = apply("plain", proposalsIn(repaired("hoist-invariant b1"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /nothing more than once/);
});

test("hoist-invariant refuses a function that has no loop", () => {
  const outcome = apply("twice", proposalsIn(repaired("hoist-invariant entry"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /no loop is written in block entry or leaves for it/);
});

test("common-subexpression binds what a block computes twice", () => {
  const outcome = apply("work", proposalsIn(repaired("common-subexpression b2"))[0] as Proposal);
  assert.ok("ir" in outcome);
  assert.match(outcome.ir, /let value\[f64\] shared\d+ immutable = /);
  assert.match(outcome.note, /bound \d+ repeated value\(s\) in b2/);
});

test("common-subexpression refuses a block whose only repetition cannot be bound", () => {
  // `plain` does write a value twice — the `0` its accumulator starts at — so
  // a refusal that claimed it computed nothing twice was not describing the
  // body. What it computed twice was a literal, and the refusal says so.
  const outcome = apply("plain", proposalsIn(repaired("common-subexpression entry"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /it is a name or a literal/);
});

test("reciprocal-multiply turns a division by a power of two into a multiplication", () => {
  const outcome = apply("work", proposalsIn(repaired("reciprocal-multiply b2"))[0] as Proposal);
  assert.ok("ir" in outcome);
  assert.match(outcome.ir, /\[mul\[f64\] \[mul\[f64\] local\[f64\] i local\[f64\] scale\] const\[f64\] 0\.125\]/);
  assert.match(outcome.ir, /const\[f64\] 0\.0625/);
  assert.doesNotMatch(outcome.ir, /const\[f64\] (8|16)\]/, "no division by a power of two is left");
});

test("reciprocal-multiply refuses a block that divides by nothing of the kind", () => {
  const outcome = apply("twice", proposalsIn(repaired("reciprocal-multiply entry"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /divides by nothing that is a power of two/);
});

test("inline-call puts a callee's body where the call was", () => {
  const outcome = apply("work", proposalsIn(repaired("inline-call entry callee=twice"))[0] as Proposal);
  assert.ok("ir" in outcome);
  // The body of `twice` is the caller's, under a name of its own, and the
  // edge the body no longer makes is gone with it.
  assert.match(outcome.ir, /let value\[f64\] inlined\d+ immutable = \[add\[f64\] local\[f64\] scale local\[f64\] scale\]/);
  assert.doesNotMatch(outcome.ir, /call twice/);
  assert.match(outcome.note, /inlined twice into entry and bound what it returns/);
});

test("inline-call refuses a callee the program does not have", () => {
  const outcome = apply("work", proposalsIn(repaired("inline-call entry callee=thrice"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /thrice is not a function of this program/);
});

test("inline-call refuses a callee that declares a name one of its blocks shadows", () => {
  // The substitution that puts a callee's body where the call was is by name,
  // and a name a block declares over another name of the same function is two
  // bindings under one spelling. Renaming the shadow sends the parameter's own
  // reads to it and leaving it sends the shadow's reads to the argument:
  // `caller(10, 5)` answered 31 where the program answers 210, because the
  // inlined `let t = 100` was read as the caller's `x` and `10 + 5` was written
  // where `100 + 5` was. The pass the compiler runs on its own does this too,
  // and nothing downstream reports it.
  const outcome = apply("caller", proposalsIn(repaired("inline-call entry callee=shadow"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /shadow declares "t" in a block of its own/);
});

test("inline-call refuses a block that does not call the callee", () => {
  const outcome = apply("twice", proposalsIn(repaired("inline-call entry callee=twice"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /twice is not called in block entry/);
});

test("inline-call puts the body where every call in the block was", () => {
  // A proposal names a rule, a block and a callee: it does not name one of the
  // calls, and there is nothing to choose between two written the same way.
  // Both are inlined, each with the arguments it was written with and names of
  // its own, and the block ends by calling the callee none. It used to be
  // refused as a call no single one of was named.
  const outcome = apply("twoCalls", proposalsIn(repaired("inline-call entry callee=twiceOf"))[0] as Proposal);
  assert.ok("ir" in outcome, "the rule holds on this block");
  assert.doesNotMatch(outcome.ir, /call twiceOf/, "no call to the callee is left");
  assert.match(
    outcome.ir,
    /let value\[f64\] inlined\d+ immutable = \[add\[f64\] local\[f64\] a local\[f64\] a\]/,
    "the first call's body is under a name of its own",
  );
  assert.match(
    outcome.ir,
    /let value\[f64\] inlined\d+ immutable = \[add\[f64\] local\[f64\] b local\[f64\] b\]/,
    "and so is the second's, over its own argument",
  );
  assert.match(outcome.note, /inlined twiceOf into entry 2 times and bound what each returns/);
  assert.equal(outcome.partial, undefined, "nothing was left undone");
});

test("proposal and automatic inlining check the argument types of every call", () => {
  const lib = [
    "export function same(a: string, b: string): string { return a + b; }",
    "export function work(value: any): string {",
    "  const first = same(\"x\", \"x\");",
    "  return first + same(value, \"x\");",
    "}",
  ].join("\n");
  const files = { "main.ts": "import { work } from './lib.ts';\nconsole.log(work(2));\n", "lib.ts": lib };
  const own = phaseOf("typescript", files, "main.ts");
  const ownSemantics = semanticsOf(own);
  const ownContracts: Record<string, FunctionContract> = Object.fromEntries(
    own.program.files.flatMap((file) => Object.entries(file.functions)),
  );
  const ownContext = { functions: new Map(Object.entries(ownSemantics)) };
  const proposal = proposalsIn(repaired("inline-call entry callee=same"))[0] as Proposal;
  const proposed = applyProposal(structuredClone(ownSemantics.work as SemanticFunction), proposal, ownContext);
  assert.ok("applied" in proposed, "the compatible call is inlined");
  validateSemanticFunction(proposed.applied, ownContracts.work as FunctionContract);
  const proposedIr = printSemanticFunction(proposed.applied);
  assert.equal((proposedIr.match(/call same/g) ?? []).length, 1, "the mismatched call stays a call");
  assert.equal(proposed.partial?.length, 1, "the proposal reports the call it left");
  assert.ok((proposed.partial?.[0] ?? "").length > 0, "the call left behind says why it was not inlined");

  const automatic = inlineCalls(structuredClone(ownSemantics.work as SemanticFunction), ownContext);
  validateSemanticFunction(automatic, ownContracts.work as FunctionContract);
  const automaticIr = printSemanticFunction(automatic);
  assert.equal((automaticIr.match(/call same/g) ?? []).length, 1, "the automatic pass leaves the same mismatched call");
  assert.deepEqual(automatic.calls.map((edge) => edge.callee), ["same"], "and keeps the edge that call needs");
});

test("inline-call inlines the calls it can and says which it could not", () => {
  // The second call is written with an argument that is itself a call, which
  // would run after the body inlined in front of it, so it cannot be written.
  // The first one still can, and what is left in the block is reported rather
  // than hidden behind a refusal of the whole proposal.
  const outcome = apply("partly", proposalsIn(repaired("inline-call entry callee=twiceOf"))[0] as Proposal);
  assert.ok("ir" in outcome, "the rule holds on the first of the two calls");
  assert.match(
    outcome.ir,
    /let value\[f64\] inlined\d+ immutable = \[add\[f64\] local\[f64\] one local\[f64\] one\]/,
    "the call that could be written was",
  );
  assert.match(outcome.ir, /call twiceOf/, "the call it could not write is still there");
  assert.match(outcome.note, /inlined twiceOf into entry and bound what it returns/);
  assert.equal(outcome.partial?.length, 1, "and the one it left is said");
  assert.match(outcome.partial?.[0], /is called with an argument that is itself a call/);
});

test("inline-call puts the body where a call written inside another call's arguments was", () => {
  // A call an argument holds is a call the block makes: `shell(twiceOf(t))` is
  // the terminator's own value, and the body goes in front of it while the
  // statement around it — the call to `shell` — stays where it was.
  const outcome = apply("wrapped", proposalsIn(repaired("inline-call entry callee=twiceOf"))[0] as Proposal);
  assert.ok("ir" in outcome);
  assert.doesNotMatch(outcome.ir, /call twiceOf/);
  assert.match(outcome.ir, /let value\[f64\] inlined\d+ immutable = \[add\[f64\] local\[f64\] t local\[f64\] t\]/);
  assert.match(outcome.ir, /return \[call\[f64\] shell \[arg\[f64\] local\[f64\] inlined\d+\] /, "the call around it is still called");
  assert.match(outcome.note, /inlined twiceOf into entry and bound what it returns/);
});

test("a rule that does not exist is refused with the ones that do", () => {
  const outcome = apply("work", proposalsIn(repaired("unroll b1"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /there is no rule named "unroll": the rules are hoist-invariant, common-subexpression, reciprocal-multiply, inline-call/);
});

test("an argument a rule does not take is refused rather than ignored", () => {
  const outcome = apply("work", proposalsIn(repaired("hoist-invariant b1 factor=2"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /hoist-invariant takes no factor: it takes nothing at all/);
});

test("a rule aimed at a block that is not there is refused with the blocks that are", () => {
  const outcome = apply("work", proposalsIn(repaired("common-subexpression b9"))[0] as Proposal);
  assert.ok("refused" in outcome);
  assert.match(outcome.refused, /no block is named b9; the blocks are entry, b\d+/);
});

test("a rule aimed at a block the body does not have is refused, and the body is untouched", () => {
  const target = resolved("work");
  const before = printSemanticFunction(target);
  const outcome = applyProposal(target, proposalsIn(repaired("common-subexpression b9"))[0] as Proposal, context);
  assert.ok("refused" in outcome, "the missing block is refused");
  assert.match(outcome.refused, /no block is named b9/);
  assert.equal(printSemanticFunction(target), before, "a refused proposal leaves the caller's tree alone");
});

// The two rules below used to hand back a function that computes something
// other than what the source computes, and the validator accepted both. A rule
// that is applied is an artifact the compiler lowers, so a rewrite that
// changes the answer is not a missed opportunity, it is a wrong program.

/** Applies one proposal to a source of its own, and says what came of it. */
function against(
  lib: string,
  name: string,
  proposalText: string,
): { ir: string; note: string } | { refused: string } {
  const files = { "main.ts": `import { ${name} } from './lib.ts';\nconsole.log(${name}(2));\n`, "lib.ts": lib };
  const own = phaseOf("typescript", files, "main.ts");
  const ownProgram: ProgramContract = own.program;
  const ownSemantics = semanticsOf(own);
  const ownContracts: Record<string, FunctionContract> = Object.fromEntries(
    ownProgram.files.flatMap((file) => Object.entries(file.functions)),
  );
  const proposal = proposalsIn(repaired(proposalText))[0] as Proposal;
  const outcome = applyProposal(structuredClone(ownSemantics[name] as SemanticFunction), proposal, {
    functions: new Map(Object.entries(ownSemantics)),
  });
  if ("refused" in outcome) return outcome;
  validateSemanticFunction(outcome.applied, ownContracts[name] as FunctionContract);
  return { ir: printSemanticFunction(outcome.applied), note: outcome.note };
}

test("inline-call writes under a name of the callee's own, not the caller's", () => {
  // This used to be refused, and the reason was a real defect rather than a
  // real obstacle: a `set` names what it writes as a bare string, so the
  // spliced body carried `x = x + 1` over onto `work`'s own `x`, and the value
  // the caller read back was a write it never made. `work(5)` is 11 and the
  // spliced body returned 12. A parameter is a copy of its argument, so the
  // write now lands on a temporary of its own and the caller's `x` is what it
  // was.
  const parameter = against(
    [
      "export function bump(x: number): number { x = x + 1; return x; }",
      "export function work(x: number): number {",
      "  const y = bump(x);",
      "  return x + y;",
      "}",
    ].join("\n"),
    "work",
    "inline-call entry callee=bump",
  );
  assert.ok(!("refused" in parameter), `a callee that writes its parameter is inlinable: ${JSON.stringify(parameter)}`);
  assert.match(parameter.ir, /inlined\d+ = \[add\[f64\] local\[f64\] inlined\d+/, "the write is on a copy of its own");
  assert.doesNotMatch(parameter.ir, /^\s*set x = /m, "the write did not land on the caller's parameter");
  // The caller's own `x` is still read where the caller read it, so the answer
  // is 5 + 6 rather than 6 + 6.
  assert.match(parameter.ir, /return \[add\[f64\] local\[f64\] x local\[f64\] y\]/, "the caller reads its own x");

  const local = against(
    [
      "export function bump(x: number): number { let acc = x; acc = x + 1; return acc; }",
      "export function work(x: number): number {",
      "  let acc = 100;",
      "  const y = bump(x);",
      "  return acc + y;",
      "}",
    ].join("\n"),
    "work",
    "inline-call entry callee=bump",
  );
  assert.ok(!("refused" in local), `a callee that writes its own local is inlinable: ${JSON.stringify(local)}`);
  // The callee's `acc` is renamed, so the caller's own `acc = 100` is what the
  // caller reads back: 100 + 6, not 6 + 6.
  assert.match(local.ir, /let value\[f64\] inlined\d+ mutable = local\[f64\] x/, "the callee's local was renamed into this function");
  assert.match(local.ir, /let value\[f64\] acc mutable = const\[f64\] 100/, "the caller's own local is still the one it declared");
  assert.match(local.ir, /return \[add\[f64\] local\[f64\] acc local\[f64\] y\]/, "the caller reads its own acc");
});

test("common-subexpression refuses a value a nested block shadows", () => {
  // `a * 2` is computed once through the arm's own `a` and once through the
  // parameter. The two are written the same way and the key compares the
  // writing, so the rule saw one repeated value and bound it at the top of
  // `entry`, where the name it reads is the parameter. `work(2)` is 24; the
  // bound body returns 8.
  const outcome = against(
    [
      "export function work(a: number): number {",
      "  let s = 0;",
      "  if (a > 0) {",
      "    let a = 10;",
      "    s = a * 2;",
      "  }",
      "  return s + a * 2;",
      "}",
    ].join("\n"),
    "work",
    "common-subexpression entry",
  );
  assert.ok("refused" in outcome, "a value a nested block shadows is not one value");
  assert.match(outcome.refused, /it reads a name the region writes/);
});

test("a value that reads through an object is not bound under a negation", () => {
  // `-a[i]` is an element read under a negation, and `isSafeToCompute` answered
  // true for a `unary` without looking at the operand, so the rule bound the
  // read to a name. Binding it put the read at the top of the block, on every
  // turn, where the source performed it only on the turns its own code reached:
  // the same reason an `element` of its own is refused, and the operand is read
  // on the same turn the whole is.
  const negated = against(
    [
      "export function work(a: Float64Array): number {",
      "  let total = 0;",
      "  for (let i = 0; i < 3; i += 1) {",
      "    total = total - (-a[i]) - (-a[i]);",
      "  }",
      "  return total;",
      "}",
    ].join("\n"),
    "work",
    "common-subexpression b2",
  );
  assert.ok("refused" in negated, "a read through an object is not bound under a negation");
  assert.match(negated.refused, /it reads memory/);
});

// A refusal is what the next round is handed, so a refusal that does not say
// which value it refused tells a model that was right about the repetition
// that it was wrong about it, and it proposes the same thing again. These are
// the three cases that actually occur: a read of memory, a call, and a name.

test("a refusal names the value it refused and the reason, so the next round can act on it", () => {
  // The case from a real build: `checksum` reads `node.left` once in the guard
  // and once in the return, so the repetition is real and the refusal has to be
  // about the read rather than about the count. The value is quoted the way the
  // IR prints it, because that is the text the model read to decide it was
  // repeated in the first place. The object has to be built from a real field
  // for the read to be one: a parameter typed `any` with no object behind it
  // resolves to no field at all, and there is nothing to refuse.
  const outcome = against(
    [
      "export function create(depth: number): any {",
      "  return { left: null, right: null };",
      "}",
      "export function checksum(node: any): number {",
      "  if (!node.left) { return 1; }",
      "  return 1 + checksum(node.left) + checksum(node.right);",
      "}",
    ].join("\n"),
    "checksum",
    "common-subexpression entry",
  );
  assert.ok("refused" in outcome, "a read of memory is not bound");
  assert.match(outcome.refused, /computes `\[load_field\[ref<any>\] local\[ref<any>\] node Object1 left\]` 2 times/);
  assert.match(outcome.refused, /it reads memory/);
});

test("a refusal says a repeated call is a call, and a repeated name is a name", () => {
  const called = against(
    [
      "export function twice(x: number): number { return x + x; }",
      "export function work(scale: number): number {",
      "  return twice(scale) + twice(scale);",
      "}",
    ].join("\n"),
    "work",
    "common-subexpression entry",
  );
  assert.ok("refused" in called, "a call is never bound");
  assert.match(called.refused, /it calls something/);

  const named = against(
    [
      "export function work(scale: number): number {",
      "  let total = scale + scale;",
      "  return total * scale + scale;",
      "}",
    ].join("\n"),
    "work",
    "common-subexpression entry",
  );
  assert.ok("refused" in named, "a name is read rather than computed");
  assert.match(named.refused, /it is a name or a literal/);
});

test("inline-call keeps a call edge a terminator still makes", () => {
  // `twice` is called from a statement, which the rule inlines, and from the
  // return terminator, which it does not. The call edges are what the printed
  // artifact declares its callees from, so dropping the edge left a function
  // that calls `twice` and declares no callee, and the compiler refused to
  // read its own artifact back.
  const lib = [
    "export function twice(x: number): number {",
    "  return x + x;",
    "}",
    "",
    "export function work(n: number): number {",
    "  let t = 0;",
    "  if (n > 0) { t = twice(n); }",
    "  return t + twice(n);",
    "}",
  ].join("\n");
  const files = { "main.ts": "import { work } from './lib.ts';\nconsole.log(work(3));\n", "lib.ts": lib };
  const own = phaseOf("typescript", files, "main.ts");
  const ownProgram: ProgramContract = own.program;
  const ownSemantics = semanticsOf(own);
  const proposal = proposalsIn(repaired("inline-call b1 callee=twice"))[0] as Proposal;
  const outcome = applyProposal(structuredClone(ownSemantics.work as SemanticFunction), proposal, {
    functions: new Map(Object.entries(ownSemantics)),
  });
  assert.ok("applied" in outcome, "the call in the arm is inlined");
  assert.deepEqual(
    outcome.applied.calls.map((edge) => edge.callee),
    ["twice"],
    "the terminator still calls it, so the edge is still declared",
  );
  // The artifact is read back, which is what a build does to a revised IR.
  const reread = parseSemanticFunction(printSemanticFunction(outcome.applied), ownProgram);
  assert.deepEqual(
    reread.calls.map((edge) => edge.callee),
    ["twice"],
  );
});

test("common-subexpression binds a value under the declaration it reads", () => {
  // `n * n` is computed twice and never changes, so it is bound once. The
  // binding cannot go at the top of the block: `n` is declared in this block,
  // and a binding written above that declaration reads a slot nothing has
  // filled in yet, which the validator refuses and the C backend cannot
  // write. It goes directly under the declaration instead, and every use of
  // the name is still below it.
  const lib = [
    "export function squared(): number {",
    "  let n = 2;",
    "  let first = n * n;",
    "  let spare = 5;",
    "  let second = n * n;",
    "  return first + second + spare;",
    "}",
    "",
  ].join("\n");
  const files = { "main.ts": "import { squared } from './lib.ts';\nconsole.log(squared());\n", "lib.ts": lib };
  const own = phaseOf("typescript", files, "main.ts");
  const ownSemantics = semanticsOf(own);
  const outcome = applyProposal(structuredClone(ownSemantics.squared as SemanticFunction), proposalsIn(repaired("common-subexpression entry"))[0] as Proposal, {
    functions: new Map(Object.entries(ownSemantics)),
  });
  assert.ok("applied" in outcome, "the rule applies: the value is computed twice and nothing writes it");
  // `apply` above is what every other test here goes through, and it validates:
  // this is the assertion that the binding is written under `let n`.
  validateSemanticFunction(outcome.applied, own.program.files[1].functions.squared as FunctionContract);
  const statements = (outcome.applied as SemanticFunction).entry.statements;
  const bound = statements.findIndex((statement) => statement.k === "let" && statement.slot.name.startsWith("shared"));
  const declared = statements.findIndex((statement) => statement.k === "let" && statement.slot.name === "n");
  assert.ok(bound !== -1, `a value was bound: ${JSON.stringify(statements)}`);
  assert.ok(bound > declared, "the binding is written after the declaration it reads");
  // And the artifact a build lowers is the one the source is: 4 + 4 + 5.
  const reread = parseSemanticFunction(printSemanticFunction(outcome.applied), own.program);
  assert.equal(validateSemanticFunction(reread, own.program.files[1].functions.squared as FunctionContract), undefined);
});

test("an accumulator is inlinable, which is the callee most worth inlining", () => {
  // A helper that accumulates is the commonest shape in a program written this
  // way, and it used to be refused for writing at all. It is also the callee
  // where a call costs the most: the loop inside it is the work, and a call to
  // it from inside another loop pays for the call and the frame every turn.
  const outcome = attemptOn(
    "usesAccumulator",
    [
      "export function accumulate(scale: number): number {",
      "  let total = 0;",
      "  let i = 0;",
      "  while (i < 4) { total = total + i * scale; i = i + 1; }",
      "  return total;",
      "}",
      "",
      "export function usesAccumulator(scale: number): number {",
      "  let total = 0;",
      "  let j = 0;",
      "  while (j < 3) { total = total + accumulate(scale); j = j + 1; }",
      "  return total;",
      "}",
      "",
    ].join("\n"),
    "inline-call b2 callee=accumulate",
  );
  assert.ok(typeof outcome === "object" && "applied" in outcome, `an accumulator is inlinable: ${JSON.stringify(outcome)}`);
  const ir = typeof outcome === "object" && "applied" in outcome ? printSemanticFunction(outcome.applied) : "";
  assert.match(ir, /inlined\d+/, "the callee's names were renamed into this function");
  assert.doesNotMatch(ir, /\bcall(?:\[[^\]]*\])?\s+accumulate\b/, "the call the body replaced is gone from the caller");
});

/** Resolves one function of its own library and applies one proposal to it. */
function attemptOn(name: string, lib: string, proposal: string): RepairOutcome | "refused" {
  const files = { "main.ts": `import { ${name} } from './lib.ts';\nconsole.log(${name}());\n`, "lib.ts": lib };
  const own = phaseOf("typescript", files, "main.ts");
  const ownSemantics = semanticsOf(own);
  const proposalText = proposalsIn(repaired(proposal))[0] as Proposal;
  const outcome = applyProposal(
    structuredClone(ownSemantics[name] as SemanticFunction),
    proposalText,
    { functions: new Map(Object.entries(ownSemantics)) },
  );
  if (!("applied" in outcome)) return "refused";
  // An applied rule has to leave a function the compiler may still lower, and
  // it has to leave the program the source wrote.
  validateSemanticFunction(outcome.applied, own.program.files[1].functions[name] as FunctionContract);
  return outcome;
}

test("hoist-invariant refuses a value a write through another name would change", () => {
  // `a` and `b` are two names for one object, and the loop writes `b`. The IR
  // carries no alias information, so nothing that reads names can tell that
  // `a.v + a.v` is a different value on the second turn than on the first: the
  // value is judged unchanged while the memory it reads is written under the
  // other name. Hoisted above the loop it is read once, on the first turn, and
  // the program answers 0 where the source answers 4.
  const lib = [
    "export function aliased(): number {",
    "  const a = { v: 0 };",
    "  const b = a;",
    "  let total = 0;",
    "  for (let i = 0; i < 3; i += 1) {",
    "    total = a.v + a.v;",
    "    b.v = i + 1;",
    "  }",
    "  return total;",
    "}",
    "",
  ].join("\n");
  const outcome = attemptOn("aliased", lib, "hoist-invariant b1");
  assert.equal(outcome, "refused", "a value read through memory is not hoisted out of a loop that writes memory");
});

test("no rule binds a value that can fault on a turn that did not use to compute it", () => {
  // A name is computed once, where it is written, and read wherever the value
  // was. When the value was only computed inside an arm, binding it computes
  // it on every turn instead. `10 / d` is an integer division, and there is no
  // division by zero on a whole number on any target: the C backend raises
  // `SIGFPE` and a module traps. The function is well defined at `d = 0`
  // because the arm that divides is not taken there.
  const lib = [
    "export function guarded(d: bigint, n: bigint): bigint {",
    "  let total = 0n;",
    "  if (n > 0n) { total = 10n / d; }",
    "  if (n > 1n) { total = total + 10n / d; }",
    "  return total;",
    "}",
    "",
  ].join("\n");
  assert.equal(
    attemptOn("guarded", lib, "common-subexpression entry"),
    "refused",
    "a division of whole numbers is not bound out of the arm that guards it",
  );

  // The same shape with a load instead of a division. There is no bounds check
  // on an element access at any mode, because the IR holds no length for one,
  // so binding the read makes the program read past the end of the buffer on
  // the turns where the arm was not taken. The rule still holds here — `n > 0`
  // is computed twice and can fault on neither — so what it must not do is
  // bind the read beside it.
  const reads = [
    "export function reads(a: Float64Array, n: number): number {",
    "  let total = 0;",
    "  if (n > 0) { total = a[0]; }",
    "  if (n > 0) { total = total + a[0]; }",
    "  return total;",
    "}",
    "",
  ].join("\n");
  const bound = attemptOn("reads", reads, "common-subexpression entry");
  assert.ok(bound !== "refused" && "applied" in bound, "the comparison is bound: it is computed twice and safe");
  const ir = printSemanticFunction(bound.applied);
  const bindings = ir.split("\n").filter((line) => /^\s*let .*shared\d+.*= \[/.test(line));
  assert.ok(bindings.length > 0, `something was bound: ${ir}`);
  assert.ok(
    bindings.every((line) => !line.includes("element")),
    `a load was bound out of the arm that guards it: ${bindings.join(" | ")}`,
  );
});

test("replaceBlockIds renames control-flow ids without rewriting IR text or metadata", () => {
  const number: SemanticType = { kind: "primitive", name: "f64" };
  const object = { kind: "ref" as const, of: null, name: "entry" };
  const text = { k: "text" as const, type: { kind: "text" as const }, parts: [{ k: "text" as const, text: "entry" }] };
  const block: SemanticBlock = {
    id: "entry",
    statements: [
      { k: "let", slot: { kind: "value", name: "b1", mutable: false, type: number }, value: { k: "global", type: number, id: "b1", slot: 0 }, line: 1 },
      { k: "let", slot: { kind: "text", name: "message", mutable: false }, value: text, line: 2 },
      {
        k: "call",
        call: {
          callee: "b1",
          signature: { name: "entry", symbol: "entry", params: [], returns: "void" },
          args: [],
          argTypes: [],
          returns: { kind: "void" },
          effects: [],
          ownership: "none",
          retain: false,
          builtin: false,
        },
        line: 3,
      },
      { k: "storeField", object: { k: "local", type: object, name: "b1" }, layout: "entry", field: "b1", value: text, line: 4 },
      {
        k: "loop",
        loop: {
          kind: "while",
          condition: { k: "bool", type: { kind: "primitive", name: "bool" }, value: true },
          header: "b1",
          exit: "entry",
          body: { id: "b1", statements: [], releases: [], terminator: { k: "jump", target: "b1", releases: [] } },
        },
        line: 5,
      },
    ],
    releases: [],
    terminator: { k: "next" },
  };
  const renamed = replaceBlockIds(block, new Map([["entry", "callerEntry"], ["b1", "calleeBlock"]]));
  assert.equal(renamed.id, "callerEntry");
  const loop = renamed.statements[4];
  assert.ok(loop.k === "loop" && loop.loop.kind === "while");
  assert.equal(loop.loop.header, "calleeBlock");
  assert.equal(loop.loop.exit, "callerEntry");
  assert.equal(loop.loop.body.id, "calleeBlock");
  assert.deepEqual(loop.loop.body.terminator, { k: "jump", target: "calleeBlock", releases: [] });
  for (const at of [0, 1, 2, 3]) assert.deepEqual(renamed.statements[at], block.statements[at], "a value, symbol, type, layout or field name is not a block id");
});

/* -------------------------------------------------------------------------- */
/* inlineCalls                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Contracts a library, resolves it, and inlines into one of its functions
 * without a proposal naming anything — which is how the compiler now asks.
 */
function inlined(lib: string, name: string): { ir: string; fn: SemanticFunction } | { refused: string } {
  const files = { "main.ts": `import { ${name} } from './lib.ts';\nconsole.log(${name}(2));\n`, "lib.ts": lib };
  const own = phaseOf("typescript", files, "main.ts");
  const ownSemantics = semanticsOf(own);
  const contracts: Record<string, FunctionContract> = Object.fromEntries(
    own.program.files.flatMap((file) => Object.entries(file.functions)),
  );
  const fn = inlineCalls(structuredClone(ownSemantics[name] as SemanticFunction), {
    functions: new Map(Object.entries(ownSemantics)),
  });
  // What the compiler does on its own has to leave a function it may still
  // lower, exactly as a proposal it applied has to.
  validateSemanticFunction(fn, contracts[name] as FunctionContract);
  return { ir: printSemanticFunction(fn), fn };
}

test("a callee that calls nothing is put where its call was", () => {
  const result = inlined(
    [
      "export function twice(x: number): number {",
      "  return x + x;",
      "}",
      "",
      "export function work(x: number): number {",
      "  return twice(x);",
      "}",
      "",
    ].join("\n"),
    "work",
  );
  assert.ok("ir" in result);
  assert.doesNotMatch(result.ir, /call twice/, "the call is gone");
  assert.deepEqual(result.fn.calls, [], "and the edge the body no longer makes is gone with it");
});

test("inlining a for-of loop substitutes the array its parameter was given", () => {
  const result = inlined(
    [
      "export function total(xs: number[]): number {",
      "  let sum = 0;",
      "  for (const x of xs) { sum += x; }",
      "  return sum;",
      "}",
      "export function work(values: number[]): number {",
      "  return total(values);",
      "}",
    ].join("\n"),
    "work",
  );
  assert.ok("ir" in result);
  assert.match(result.ir, /for_of\[f64\] inlined\d+ of values index inlined\d+/);
  assert.doesNotMatch(result.ir, /of xs\b/, "the callee's parameter is not left undeclared");
  assert.deepEqual(result.fn.calls, [], "the loop body no longer calls through total");
});

test("inlining a written parameter does not rename type text", () => {
  // A written parameter named `text` is copied to a fresh local. The rename
  // belongs to binding names only: the builtin text.slice's parameter and return
  // types are the word `text`, not a read of that local.
  const result = inlined(
    [
      "export function cut(text: string): string {",
      "  text = text.trim();",
      "  return text.slice(1);",
      "}",
      "export function work(value: string): string {",
      "  return cut(value);",
      "}",
      "",
    ].join("\n"),
    "work",
  );
  assert.ok("ir" in result);
  assert.match(result.ir, /call\[text\] text\.slice \[arg\[text\]/);
  assert.doesNotMatch(result.ir, /inlined1"\s*\]|type: "inlined1"/);
});

test("inlining a closure call substitutes the value it calls through", () => {
  // `stop(fn, n)` calls its function parameter through a value. Renaming the
  // body must replace that value with the argument, not leave the callee's
  // parameter spelling in the IR.
  const source = [
    "function stop(fn: (n: number) => void, n: number): void { fn(n); }",
    "export function work(n: number): void { stop(() => {}, n); }",
    "main();",
  ].join("\n");
  const phase = phaseOf("typescript", { "main.ts": source }, "main.ts");
  const fn = structuredClone(semanticsOf(phase)["stop"] as SemanticFunction);
  const replacement = { k: "local" as const, type: { kind: "ref" as const, of: null }, name: "replacement" };
  const refused = renameBindings(
    fn.entry,
    { reads: new Map([["fn", replacement]]), targets: new Map([["fn", "replacement"]]) },
    new Set(["replacement"]),
    "stop",
  );
  assert.equal(refused, null);
  assert.match(printSemanticFunction(fn), /through local\[ref<any>\] replacement/);
});

test("a callee that writes its parameter does not write the caller's name", () => {
  // A parameter is a copy of the argument, so `bump(x)` leaving `x` alone is
  // what the source says: `work(5)` is 11 and a write that reached through
  // would answer 12. Nothing proposes this rewrite now — the compiler asks for
  // it on every candidate of every build — so the copy has to hold without one.
  const result = inlined(
    [
      "export function bump(x: number): number {",
      "  x = x + 1;",
      "  return x;",
      "}",
      "",
      "export function work(x: number): number {",
      "  const y = bump(x);",
      "  return x + y;",
      "}",
      "",
    ].join("\n"),
    "work",
  );
  assert.ok("ir" in result);
  assert.doesNotMatch(result.ir, /call bump/);
  // The temporary is a place the spliced body writes — `x = x + 1` inside
  // `bump` lands on it — so it is bound as a name that can be written, and the
  // caller's own `x` is still a binding.
  assert.match(result.ir, /let value\[f64\] inlined\d+ mutable = local\[f64\] x/, "the argument is copied to a temporary of its own");
  assert.match(result.ir, /return \[add\[f64\] local\[f64\] x local\[f64\] y\]/, "and the caller still reads its own x");
});

test("a callee whose loop counts in a name the caller has is written under a name of its own", () => {
  // A loop binds its counter the way a declaration does, and it is not a `let`,
  // so the name has to be collected from the loop itself. `i` here is the
  // caller's buffer, and the callee's `i` is twelve whole numbers: one spelling
  // for both of them is `o[i] = a[i]` reading a limb out of a counter.
  const result = inlined(
    [
      "export function copy12(o: Float64Array, a: Float64Array): void {",
      "  for (let i = 0; i < 12; i++) {",
      "    o[i] = a[i];",
      "  }",
      "}",
      "",
      "export function work(o: Float64Array, a: Float64Array, i: Float64Array, n: number): void {",
      "  for (let k = 0; k < n; k++) {",
      "    copy12(o, a);",
      "  }",
      "}",
      "",
    ].join("\n"),
    "work",
  );
  assert.ok("ir" in result);
  assert.match(result.ir, /for\[i64\] inlined\d+ from/, "the counter of the loop the callee brought is renamed");
  assert.doesNotMatch(result.ir, /for\[i64\] i from/, "so it is not the caller's buffer of the same name");
  // The loop the callee brought names two blocks of its own: the header it
  // enters by, which is the id the caller's own loop is already written with,
  // and the one it leaves for, which before the splice was the callee's entry
  // block and is now the block the call was written in.
  assert.match(result.ir, /header inlined_block\d+ exit b2/, "it leaves for the block the call was written in");
  assert.equal((result.ir.match(/header b1/g) ?? []).length, 1, "and only the caller's own loop is written with b1");
});

test("a callee that calls something is left alone, however deep the recursion", () => {
  // `twice` calls itself, so `work` calling `twice` cannot be spliced: the
  // body would hold the call that has to be put into it. A pass that cannot
  // see the end of that has to be bounded by the calls the function was
  // written with, which is what `inlineCalls` rounds on.
  const result = inlined(
    [
      "export function countdown(n: number): number {",
      "  if (n <= 0) { return 0; }",
      "  return countdown(n - 1);",
      "}",
      "",
      "export function work(n: number): number {",
      "  return countdown(n);",
      "}",
      "",
    ].join("\n"),
    "work",
  );
  assert.ok("ir" in result);
  assert.match(result.ir, /call countdown/, "the call the compiler cannot remove is still there");
});

test("the fold inlines, and every path to an object goes through the fold", () => {
  // The compiler does not ask for the rewrite; the fold does, on the way to
  // every object and module. This is what says so: a candidate folded with the
  // program's functions has no call left in it, and the same candidate folded
  // without them is handed back untouched rather than half rewritten.
  const files = {
    "main.ts": "import { work } from './lib.ts';\nconsole.log(work(2));\n",
    "lib.ts": ["export function twice(x: number): number {", "  return x + x;", "}", "", "export function work(x: number): number {", "  return twice(x);", "}", ""].join("\n"),
  };
  const phase = phaseOf("typescript", files, "main.ts");
  const semantics = semanticsOf(phase);
  const candidate: Candidate = {
    id: "c1",
    text: printSemanticFunction(semantics.work as SemanticFunction),
    model: "the test",
    modelConfig: "none",
    generatedAt: "1970-01-01T00:00:00.000Z",
    candidate: 1,
    round: 1,
  };
  const withFunctions = foldedCandidate(candidate, phase.program, semantics);
  assert.doesNotMatch(withFunctions.text, /call twice/, `the fold inlined it: ${withFunctions.text}`);
  const alone = foldedCandidate(candidate, phase.program, {});
  assert.match(alone.text, /call twice/, "and it rewrites nothing it was not given the bodies for");
});
