/**
 * The rewrites a build applies to the IR on its own, before and after the ones
 * a model proposes.
 *
 * A review proposes, and the rules hold it to: whatever the rules in
 * `repair.ts` do not cover, no build ever does, and the largest thing they do
 * not cover is everything that needs no judgement. Constant folding, the
 * algebraic identities, loop-invariant hoisting, commoning a value a loop
 * computes once, and dropping what nothing reads are all the same on every
 * build, so waiting for a model to propose one is waiting for luck.
 *
 * The pass here is the deterministic half. It is applied to a whole function
 * and to a whole program's own statements, it is applied again after every
 * round a review produced, and it runs to a fixed point, because one of these
 * exposes the next: a fold makes a value hoistable, and a hoist makes two
 * computations the same one.
 *
 * One rewrite is not a rewrite of one body: whole-number arithmetic
 * (`whole-numbers.ts`) reads a whole program, because what it needs to know is
 * what the callers of a function hand it. It therefore runs once, at the end,
 * rather than in the rounds below.
 *
 * Every rewrite here is value-preserving by construction, and the two places
 * that could have been are guarded and say why: folding a floating-point
 * operation is only exact where IEEE says the result is exact, and moving a
 * computation is only the same program where the value reads nothing the
 * region writes and cannot fault. The test a value has to pass is one answer,
 * in `repair.ts`, whichever rewrite is asking: what `hoist-invariant` and
 * `common-subexpression` hold a model's proposal to is what this holds itself.
 */

import type {
  SemanticBlock,
  SemanticCall,
  SemanticFunction,
  SemanticLoop,
  SemanticProgram,
  SemanticSlot,
  SemanticStatement,
  SemanticTextPart,
  SemanticType,
  SemanticValue,
  ArithOp,
  CompareOp,
  UnaryOp,
  TextType,
  Ownership,
  SemanticReduction,
} from "../core/semantic-ir.ts";
import { hasCall, isInteger, isNumber, isTextType, isUnsigned, isWideType, slotType, statementBlocksOf, statementValues, typeEquals, walkValues, TEXT } from "../core/semantic-ir.ts";
import { declaredNames, freshName, isBindable, isSafeToCompute, replaceBlockIds, replaceValues, slotFor, substituteLocals, typeLabel, valueKey } from "./repair.ts";
import { wholeNumberArithmetic } from "./whole-numbers.ts";
import { restructureHotFunction } from "./restructure.ts";
import { markParallelLoops, type Callees } from "./parallel.ts";
import { DEFAULT_COST_MODEL, type CostModel } from "./cost-model.ts";
import { eliminateMutualRecursion, eliminateMutualRecursionInProgram, eliminateRecursion } from "./recursion.ts";
import { markRegionLoops } from "./region.ts";
import type { TypeExpr, FunctionSignature, Effect } from "../core/types.ts";
import type { AssignOperator } from "../core/ir.ts";

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

function setFieldOn(value: unknown, key: string, next: unknown): void {
  (value as Record<string, unknown>)[key] = next;
}

/* -------------------------------------------------------------------------- */
/* Numbers                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The whole-number types, and the width each one holds.
 *
 * `usize` and `isize` are here because they are the two the table was missing
 * and both are reachable: a buffer's offset is a `usize`, so the arithmetic a
 * window is laid out with — `2 * bytesPerFloat * n` in the spectral norm
 * example — reached every fold below as an unfoldable tree and reached a
 * backend as the arithmetic the source wrote. Both are a machine word on every
 * target this compiler builds for, which is the width `ir-machine.ts` gives
 * them, so a value folded here wraps exactly as it would have wrapped there.
 *
 * A loop counter is not one of these and is not the case this table was
 * missing: `ir-resolve.ts` types a counted loop `i64` unless its ends are
 * written at a narrower whole width, so the index a kernel walks an array with
 * was already folding. What was missing is the arithmetic around the array
 * rather than over it.
 */
const WIDTH: Record<string, number> = {
  i8: 8, i16: 16, i32: 32, i64: 64,
  u8: 8, u16: 16, u32: 32, u64: 64,
  usize: 64, isize: 64,
};
const FLOAT_TYPES: Record<string, true> = { f32: true, f64: true };
/** The name of a numeric type, which is what a fold wraps to a width. */
type NumericName =
  | "i8" | "i16" | "i32" | "i64"
  | "u8" | "u16" | "u32" | "u64"
  | "usize" | "isize"
  | "f32" | "f64";

/** The type a folded truth is written at, which is the one the IR gives it. */
const BOOL = { kind: "primitive", name: "bool" } as const;

/**
 * A number as a JavaScript one, or null when its text is not a number this
 * pass can reason about. A literal wider than 2^53 arrives as text and stays
 * text: a double cannot hold it, so folding through one would change the value.
 */
function asNumber(text: string): number | null {
  const value = Number(text);
  if (!Number.isFinite(value) && !/^-?(inf|nan)$/i.test(text)) return null;
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return null;
  return value;
}

/** The text a number is written back as, which is the shortest form of it. */
function asText(value: number): string {
  if (Number.isNaN(value)) return "0 / 0";
  if (value === 1 / 0) return "Infinity";
  if (value === -1 / 0) return "-Infinity";
  if (Object.is(value, -0)) return "-0";
  return String(value);
}

/** The type a whole number is written at, which is what its range follows. */
function numberType(value: SemanticValue): NumericName | null {
  const type = fieldOf(value, "type") as TypeExpr;
  if (type.kind !== "primitive") return null;
  const name = String(fieldOf(type, "name"));
  if (name in WIDTH) return name as NumericName;
  if (fieldOf(FLOAT_TYPES, name) === true) return name as NumericName;
  return null;
}

/**
 * A whole number wrapped to the range of its type, as the backends wrap it.
 *
 * The arithmetic is done in whole numbers of the compiler's own rather than in
 * doubles, because a double holds every integer exactly only up to 2^53 and a
 * 64 bit range is wider than that: `7 % 3` at `i64` came out of the double form
 * as zero, because the sum the signed wrap forms reaches 2.77e19 and rounds on
 * the way back down. The answer a backend gives is the answer modulo 2^64, and
 * that is the question this now asks.
 */
function wrapWhole(value: number, name: NumericName): number {
  const width = WIDTH[name];
  if (width === undefined || !Number.isFinite(value)) return value;
  let modulus = 1n;
  for (let at = 0; at < width; at += 1) modulus = modulus * 2n;
  // A double at or above 2^53 has no fractional part, so this is the very
  // integer the double holds.
  const whole = BigInt(Math.trunc(value));
  if (isUnsigned({ kind: "primitive", name } as SemanticType)) {
    return Number(((whole % modulus) + modulus) % modulus);
  }
  const bound = modulus / 2n;
  return Number(((((whole + bound) % modulus) + modulus) % modulus) - bound);
}

/**
 * The mask every bit of a whole number set is, or null when there is not one
 * this pass can reason about.
 *
 * A 64 bit mask is 18446744073709551615, which is past 2^53 and so is not a
 * number a double holds exactly: `right` is a literal this pass has already
 * refused to read as one, so a `u64 & 0xffffffffffffffff` is left as it was
 * written rather than folded against a mask that has already lost its low bits.
 * That is the same refusal `asNumber` makes and for the same reason.
 */
function allOnesAt(type: SemanticType, name: NumericName): number | null {
  if (!isInteger(type)) return null;
  const width = WIDTH[name];
  if (width === undefined) return null;
  const mask = 2 ** width - 1;
  return Number.isSafeInteger(mask) ? mask : null;
}

/**
 * Folds one operation on two literals, or answers null when it may not.
 *
 * Floating point is where the care is. `0.1 + 0.2` is not `0.3`, and a fold
 * that rounded it to `0.3` would deliver a program that disagrees with the
 * source it was compiled from. So a float operation is only folded when its
 * answer is exact, which is decided by re-reading it back: if the double the
 * operation produced is the double the folded text parses to, the two are the
 * same number, and if they are not, the operation is left as it was written.
 *
 * A whole number folds whenever it is computed, because the backends wrap to
 * the width of the type and this does the same arithmetic.
 */
function foldArithmetic(op: string, left: number, right: number, name: NumericName): number | null {
  const isFloat = FLOAT_TYPES[name] === true;
  let folded: number;
  switch (op) {
    case "add": folded = left + right; break;
    case "sub": folded = left - right; break;
    case "mul": folded = left * right; break;
    case "div":
      if (right === 0) return null;
      folded = left / right;
      break;
    case "mod":
      if (right === 0) return null;
      folded = left % right;
      break;
    case "pow": folded = left ** right; break;
    case "min": folded = Math.min(left, right); break;
    case "max": folded = Math.max(left, right); break;
    case "shl": folded = left * 2 ** shiftCount(right, name); break;
    case "shr": folded = Math.floor(left / 2 ** shiftCount(right, name)); break;
    case "ushr": folded = left >>> right; break;
    case "and": folded = wholeBits(left, right, "and", name); break;
    case "or": folded = wholeBits(left, right, "or", name); break;
    case "xor": folded = wholeBits(left, right, "xor", name); break;
    default: return null;
  }
  if (isFloat) {
    // Only an exact answer is folded, and it is exact when the text written
    // back reads as the very double the operation produced.
    const text = asText(folded);
    const read = Number(text);
    if (Number.isNaN(folded) || Object.is(folded, -0) || !Number.isFinite(folded)) return folded;
    if (!Object.is(read, folded)) return null;
    return folded;
  }
  return wrapWhole(folded, name);
}

/** Two 32 bit values as the signed integer their bits spell. */
function toBits(value: number): number {
  return value | 0;
}

/**
 * The count a shift is taken at, which is the count the backend takes it at:
 * masked to the width the shift is carried out at — 32 bits for the narrow
 * types, which the C compiler promotes to an int and whose count the machine
 * masks, and 64 for the wide ones — because `x << 32` is `x << 0` wherever the
 * backend reads it. A fold that multiplied by the whole count answered a
 * different number than the machine it was folded for: `1 << 32` at `i32` is
 * one, and the product wrapped to the width of the type is zero. A count the
 * language reads as anything else — a wider number, a negative one, one
 * written with a fraction — is read down the same way, because the mask is
 * what the count is read through wherever a shift is taken.
 */
function shiftCount(count: number, name: NumericName): number {
  return count & (WIDTH[name] === 64 ? 63 : 31);
}

/**
 * One bitwise operation over two whole numbers, at the width the type holds.
 *
 * `and`, `or` and `xor` are operations on the bits, so the width they are
 * carried out at is the width of the answer: a 64 bit type carries them over
 * all 64 bits, and reading its sides as 32 bit integers — as the language
 * reads `&`, `|` and `^` at — took the high half of the answer away.
 * `4294967296 | 1` at `usize` is 4294967297, not one.
 *
 * The sides are wrapped to the range of the type first, which is what a
 * register holds, and a narrow one is read as the 32 bit integer the language
 * reads its bitwise sides at, promotion included. The answer is read back at
 * the sign of the type, and one a double does not carry exactly is not an
 * answer at all: the fold leaves the operation as it was written for the
 * backend to compute at the width it wraps to.
 */
function wholeBits(left: number, right: number, op: "and" | "or" | "xor", name: NumericName): number {
  if (WIDTH[name] !== 64) {
    if (String(op) === "and") return toBits(left) & toBits(right);
    if (String(op) === "or") return toBits(left) | toBits(right);
    return toBits(left) ^ toBits(right);
  }
  const modulus = 18446744073709551616n;
  const wrap = (value: number): bigint => {
    const whole = BigInt(Math.trunc(value));
    return ((whole % modulus) + modulus) % modulus;
  };
  const leftBits = wrap(left);
  const rightBits = wrap(right);
  const wrapped = String(op) === "and" ? leftBits & rightBits : String(op) === "or" ? leftBits | rightBits : leftBits ^ rightBits;
  if (!isUnsigned({ kind: "primitive", name } as SemanticType) && wrapped >= 9223372036854775808n) {
    return readBack(wrapped - modulus);
  }
  return readBack(wrapped);
}

/**
 * The number a 64 bit bitwise answer is read back as. A whole number the
 * double cannot hold exactly is not an answer this pass may store: its
 * shortest form reads back as a different number, and wrapping that double —
 * 18446744073709552000 is exactly 2^64 — would land the whole answer on a
 * different bit pattern than the one the operation computed. A number the
 * answer does not carry is read back as the one the wrap leaves alone and the
 * fold that writes it back refuses, so the operation stays as it was written
 * and the backend computes its own width.
 */
function readBack(wrapped: bigint): number {
  const read = Number(wrapped);
  return Number.isSafeInteger(read) ? read : 0 / 0;
}

/* -------------------------------------------------------------------------- */
/* Rewriting one value                                                         */
/* -------------------------------------------------------------------------- */

/** Every value directly inside another. */
export function valueChildren(value: SemanticValue): readonly SemanticValue[] {
  switch (value.k) {
    case "arith":
    case "compare":
    case "logical":
    case "coalesce":
      return [fieldOf(value, "left") as SemanticValue, fieldOf(value, "right") as SemanticValue];
    case "select":
      return [fieldOf(value, "condition") as SemanticValue, fieldOf(value, "then") as SemanticValue, fieldOf(value, "otherwise") as SemanticValue];
    case "unary":
    case "isNull":
      return [fieldOf(value, "operand") as SemanticValue];
    case "toText":
    case "length":
      return [fieldOf(value, "of") as SemanticValue];
    case "element":
      return [fieldOf(value, "of") as SemanticValue, fieldOf(value, "index") as SemanticValue];
    case "loadField":
      return [fieldOf(value, "object") as SemanticValue];
    case "newObject": {
      const children: SemanticValue[] = [];
      for (const field of fieldOf(value, "fields") as readonly { value: SemanticValue }[]) children[children.length] = fieldOf(field, "value") as SemanticValue;
      return children;
    }
    case "buffer": {
      // A count the program settled on when it ran is a value of its own, and
      // a view is a window of a block another name holds: both are read, and a
      // walk that stops at the block reads nothing at all.
      const children: SemanticValue[] = [];
      const count = fieldOf(value, "count") as SemanticValue | null;
      if (count !== null) children[children.length] = count;
      const view = fieldOf(value, "view") as { of: SemanticValue; offset: SemanticValue } | null;
      if (view !== null) {
        children[children.length] = fieldOf(view, "of") as SemanticValue;
        children[children.length] = fieldOf(view, "offset") as SemanticValue;
      }
      for (const one of fieldOf(value, "values") as readonly SemanticValue[]) children[children.length] = one;
      return children;
    }
    case "text": {
      const children: SemanticValue[] = [];
      for (const part of fieldOf(value, "parts") as readonly { k: string; value: SemanticValue }[]) {
        if (part.k === "value") children[children.length] = fieldOf(part, "of") as SemanticValue;
      }
      return children;
    }
    case "argv": {
      const index = fieldOf(value, "index") as SemanticValue | null;
      return index === null ? [] : [index];
    }
    // The arguments of a call are values of their own: a name read in one and a
    // constant written into one are both what the body reads and computes, and
    // a walk that stops at the call answers "nothing here" for both.
    // A call made through a value names that value in `through`, and it is
    // read before the arguments are: it is the callee, and a walk that skipped
    // it read nothing of the name the call is made through — a `let` holding
    // only such a call's callee was dropped as unread.
    case "call": {
      const call = fieldOf(value, "call") as SemanticCall;
      const children: SemanticValue[] = [];
      const through = fieldOf(call, "through") as SemanticValue | undefined;
      if (through !== undefined) children[children.length] = through;
      for (const one of fieldOf(call, "args") as readonly SemanticValue[]) children[children.length] = one;
      return children;
    }
    case "closure":
      return fieldOf(value, "captures") as readonly SemanticValue[];
    case "capture":
      return [fieldOf(value, "closure") as SemanticValue];
    default:
      return [];
  }
}

/** A walk of a value and everything inside it, outermost first. */
export function walkSemanticValue(value: SemanticValue, visit: (value: SemanticValue) => void): void {
  visit(value);
  for (const child of valueChildren(value)) walkSemanticValue(child, visit);
}

/** A value rebuilt with every child replaced. */
function withChildren(value: SemanticValue, children: SemanticValue[]): SemanticValue {
  let at = 0;
  const next = (): SemanticValue => {
    const child = children[at] as SemanticValue;
    at += 1;
    return child;
  };
  switch (value.k) {
    case "arith":
      return { k: "arith", type: fieldOf(value, "type") as SemanticType, op: fieldOf(value, "op") as ArithOp, left: next(), right: next() };
    case "compare":
      return { k: "compare", type: fieldOf(value, "type") as TypeExpr, op: fieldOf(value, "op") as CompareOp, operand: fieldOf(value, "operand") as SemanticType, left: next(), right: next() };
    case "logical":
      return { k: "logical", type: fieldOf(value, "type") as SemanticType, op: String(fieldOf(value, "op")) as "and" | "or", left: next(), right: next() };
    case "coalesce":
      return { k: "coalesce", type: fieldOf(value, "type") as SemanticType, left: next(), right: next() };
    case "select":
      return { k: "select", type: fieldOf(value, "type") as SemanticType, condition: next(), then: next(), otherwise: next() };
    case "unary":
      return { k: "unary", type: fieldOf(value, "type") as SemanticType, op: fieldOf(value, "op") as UnaryOp, operand: next() };
    case "isNull":
      return { k: "isNull", type: fieldOf(value, "type") as TypeExpr, operand: next(), negate: fieldOf(value, "negate") === true };
    case "toText":
      return { k: "toText", type: fieldOf(value, "type") as TextType, of: next(), digits: fieldOf(value, "digits") as number | null, precision: fieldOf(value, "precision") as true | undefined, ...(fieldOf(value, "optional") === true ? { optional: true as const } : {}) };
    case "length":
      return { k: "length", type: fieldOf(value, "type") as SemanticType, of: next() };
    case "element":
      return { k: "element", type: fieldOf(value, "type") as SemanticType, of: next(), index: next() };
    case "loadField":
      return { k: "loadField", type: fieldOf(value, "type") as SemanticType, object: next(), layout: String(fieldOf(value, "layout")), field: String(fieldOf(value, "field")) };
    case "argv":
      return { k: "argv", type: fieldOf(value, "type") as SemanticType, index: fieldOf(value, "index") === null ? null : next() };
    case "call": {
      const oldCall = fieldOf(value, "call") as SemanticCall;
      const through = fieldOf(oldCall, "through") as SemanticValue | undefined;
      const throughValue = through === undefined ? undefined : next();
      const args: SemanticValue[] = [];
      for (let index = through === undefined ? 0 : 1; index < children.length; index += 1) args[args.length] = children[index];
      return {
        k: "call",
        type: fieldOf(value, "type") as SemanticType,
        call: {
          callee: String(fieldOf(oldCall, "callee")),
          through: throughValue,
          signature: fieldOf(oldCall, "signature") as FunctionSignature,
          args,
          argTypes: fieldOf(oldCall, "argTypes") as unknown as SemanticType[],
          returns: fieldOf(oldCall, "returns") as SemanticType,
          effects: fieldOf(oldCall, "effects") as unknown as Effect[],
          ownership: String(fieldOf(oldCall, "ownership")) as Ownership,
          retain: fieldOf(oldCall, "retain") === true,
          builtin: fieldOf(oldCall, "builtin") === true,
        },
      };
    }
    case "newObject": {
      const fields: { name: string; value: SemanticValue }[] = [];
      for (const field of fieldOf(value, "fields") as readonly { name: string }[]) {
        fields[fields.length] = { name: String(fieldOf(field, "name")), value: next() };
      }
      return { k: "newObject", type: fieldOf(value, "type") as SemanticType, layout: String(fieldOf(value, "layout")), fields };
    }
    case "buffer": {
      // The children a buffer holds are the count, then the two sides of a
      // view, then the elements — the same order `valueChildren` walked them
      // out in. Handing every one of them to `values` wrote the folded count
      // into the elements of the buffer and left the count the arithmetic it
      // was before the fold, so a sized buffer the program asked for held a
      // count nothing had folded and an element it never wrote.
      const count = fieldOf(value, "count") === null ? null : next();
      const oldView = fieldOf(value, "view") as { of: SemanticValue; offset: SemanticValue } | null;
      const view = oldView === null ? null : { of: next(), offset: next() };
      const values: SemanticValue[] = [];
      while (at < children.length) values[values.length] = next();
      return {
        k: "buffer",
        type: fieldOf(value, "type") as SemanticType,
        element: fieldOf(value, "element") as SemanticType,
        length: fieldOf(value, "length") as number | null,
        count,
        view,
        values,
      };
    }
    case "text": {
      const parts: SemanticTextPart[] = [];
      for (const part of fieldOf(value, "parts") as readonly SemanticTextPart[]) {
        parts[parts.length] = part.k === "value" ? { k: "value", of: next() } : part;
      }
      return { k: "text", type: fieldOf(value, "type") as TextType, parts };
    }
    case "closure":
      return { k: "closure", type: fieldOf(value, "type") as SemanticType, code: String(fieldOf(value, "code")), signature: fieldOf(value, "signature") as FunctionSignature, captures: children };
    case "capture":
      return { k: "capture", type: fieldOf(value, "type") as SemanticType, closure: next(), index: Number(fieldOf(value, "index")) };
    default:
      return value;
  }
}

/** Every statement of a block that is a block of its own. */
export function nestedSemanticBlocks(block: SemanticBlock): SemanticBlock[] {
  const nested: SemanticBlock[] = [];
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    for (const one of statementBlocksOf(statement)) {
      for (const inner of nestedSemanticBlocks(one)) nested[nested.length] = inner;
    }
  }
  const all: SemanticBlock[] = [block];
  for (const one of nested) all[all.length] = one;
  return all;
}


/* -------------------------------------------------------------------------- */
/* Folding                                                                     */
/* -------------------------------------------------------------------------- */

/** The two values of a node that decides on one of them. */
function literalOf(value: SemanticValue): number | null {
  return value.k === "const" ? asNumber(value.text) : null;
}

/**
 * The small whole number a wide value is written as, or null when it is not
 * one the compiler can read.
 *
 * A wide number is written in three ways: as a literal that is widened to the
 * width on use, and as one of the two constructors that build it from 64-bit
 * limbs. A constant that is a limb or four of them is a number this pass can
 * count with, and everything else — a name, a call that computes — is not.
 */
function smallWideOf(value: SemanticValue): number | null {
  const small = (one: SemanticValue | undefined): number | null => {
    if (one === undefined) return null;
    const written = literalOf(one);
    return written !== null && Number.isInteger(written) && written >= 0 ? written : null;
  };
  if (value.k === "const") return small(value);
  if (value.k !== "call") return null;
  const call = fieldOf(value, "call") as SemanticCall;
  const callee = String(fieldOf(call, "callee"));
  const args = fieldOf(call, "args") as readonly SemanticValue[];
  if (callee === "u256_from_u64x2") {
    const low = small(args[0]);
    const high = small(args[1]);
    return low !== null && high === 0 ? low : null;
  }
  if (callee === "u256_from_u64x4") {
    const low = small(args[0]);
    const rest = [small(args[1]), small(args[2]), small(args[3])];
    return low !== null && rest[0] === 0 && rest[1] === 0 && rest[2] === 0 ? low : null;
  }
  return null;
}

/**
 * `(k * x) mod m`, written as the additions it is, for the counts one
 * addition or two answer.
 *
 * A modular multiply is the one operation in this IR that costs a 64-by-64
 * product for each of sixteen limb pairs, and a small multiplier does not need
 * one: `2 * x` is `x + x`, and a modular addition is the cheap kernel beside
 * the multiply. The elliptic-curve code this was written for doubles a point
 * on every turn, and two of the multiplies in that doubling are by 2 and 3.
 *
 * Only two and three are taken here, and the reason is what a count above them
 * costs without a binding to hold the doubling: `8 * x` is three doublings
 * only if the first is written down once and read three times, and a value
 * that is not bound is computed again at every read — so the three additions
 * of the chain are seven additions of the tree, which is slower than the
 * multiply it replaced. A count of four and above is left as the multiply by
 * this function, and taken by `chainSmallProducts`, which binds the steps and
 * so does not have that tree to pay for.
 *
 * The rewrite is exact for every modulus: `k * x` is `x` added to itself `k`
 * times, and a modular addition answers the same residue whether the additions
 * are done one at a time or all at once.
 */
function modularMultiplyOf(
  value: SemanticValue & { k: "call" },
  multiplier: number,
  other: SemanticValue,
  mod: SemanticValue,
): SemanticValue | null {
  const call = fieldOf(value, "call") as SemanticCall;
  const valueType = fieldOf(value, "type") as SemanticType;
  // The modulus is written into every addition the rewrite makes, and a
  // product by zero or one drops it. A modulus that computes something is not
  // a value the rewrite may read a different number of times than the source
  // did, so it is only rewritten when reading it again is free.
  if (!isSafeToCompute(mod)) return null;
  if (multiplier === 0) {
    // The product by zero is no value at all, so the other side is no longer
    // computed where it was: only a value with nothing to drop is rewritten.
    if (!isSafeToCompute(other)) return null;
    return { k: "const", type: valueType, text: "0" };
  }
  if (multiplier === 1) return other;
  // The answer is the other side written once or twice, so the rewrite is only
  // a saving when writing it twice is free: a name is read, a literal is laid
  // down, and a wide constant built from its limbs is the limbs it is written
  // with. Anything computed would be computed again at every copy, so a
  // product by two of a sum would be two copies of the sum and every operation
  // in it — slower than the one product it replaced.
  if (other.k !== "local" && other.k !== "const" && smallWideOf(other) === null) return null;
  if (multiplier === 2) return callAs(call, "u256_add_mod", [other, other, mod]);
  if (multiplier === 3) return callAs(call, "u256_add_mod", [callAs(call, "u256_add_mod", [other, other, mod]), other, mod]);
  return null;
}

/* -------------------------------------------------------------------------- */
/* A small multiplier written as a chain, with a binding at every step          */
/* -------------------------------------------------------------------------- */

/** The largest count a modular multiply is written as a chain of additions for. */
const SMALL_COUNT_LIMIT = 16;

/**
 * The small count a modular multiply is written as a chain for, or null when
 * the value is not one.
 *
 * A count is read the way the count in `modularMultiplyOf` is: a literal, or a
 * wide constant built from its limbs. A count above the limit stays a multiply,
 * because the chain is a doubling per bit and a product is one kernel call: the
 * chain answers a count of sixteen with four additions where the multiply is
 * the sixteen limb products the kernel executes, but a count of a thousand
 * would be nine additions against the same kernel, and the kernel is the one
 * thing that answers the whole range.
 */
function smallCountOf(value: SemanticValue): number | null {
  const written = smallWideOf(value);
  if (written === null || written < 2 || written > SMALL_COUNT_LIMIT) return null;
  return written;
}

/**
 * `k * x` as `x` added to itself, with a binding between the steps.
 *
 * `modularMultiplyOf` writes a multiply by two or three as the additions it is,
 * but only where the other side is free to write twice: a name, a literal, or a
 * wide constant built from its limbs. The curve's doubling multiplies a sum it
 * computed by two, and eight times a square by eight, and both of those sides
 * are read more than once — so the rewrite it makes is not available, and the
 * multiply stays.
 *
 * A binding makes it available: the side is computed once into a name, and then
 * read. The count is walked from its highest bit down, doubling the accumulator
 * at every step and adding the side where the bit is set, which is the binary
 * form of the multiply and costs a doubling per bit plus one addition per set
 * bit. A doubling reads the accumulator twice, so each step's binding is read
 * more than once and stays where it is put; the multiply by eight that a
 * doubling of a point begins with is three additions rather than sixteen limb
 * products.
 *
 * A count of two or three over a side that is free is already the rewrite
 * `modularMultiplyOf` makes, so this one only has the chain to add: it is
 * applied after the fold, and it takes what the fold left.
 */
function chainOf(
  value: SemanticValue & { k: "call" },
  bindings: SemanticStatement[],
  taken: Set<string>,
  line: number,
): SemanticValue | null {
  const call = fieldOf(value, "call") as SemanticCall;
  const callee = String(fieldOf(call, "callee"));
  const valueType = fieldOf(value, "type") as SemanticType;
  const signature = fieldOf(call, "signature") as FunctionSignature;
  if (callee !== "u256_mul_mod" || !isWideType(valueType)) return null;
  const callArgs = fieldOf(call, "args") as readonly SemanticValue[];
  const left = callArgs[0];
  const right = callArgs[1];
  const mod = callArgs[2];
  if (left === undefined || right === undefined || mod === undefined) return null;
  const count = smallCountOf(left) ?? smallCountOf(right);
  if (count === null) return null;
  // Every addition in the chain reads the modulus, so a modulus that computes
  // something would be computed once per step instead of the once the source
  // wrote.
  if (!isSafeToCompute(mod)) return null;
  const other = smallCountOf(left) !== null ? right : left;
  // The side is computed once, so it has to be a value that may be computed
  // where the multiply was: a read through an object is not one, because the
  // binding is built before the statement that read it, and a call with an
  // effect is not one either.
  if (!isSafeToCompute(other)) return null;
  let seed = other;
  if (other.k !== "local" && other.k !== "const") {
    const name = freshName(taken, "smallCountOperand");
    bindings.push({ k: "let", slot: slotFor(other, name), value: other, line });
    seed = { k: "local", type: valueType, name };
  }
  const addMod = (a: SemanticValue, b: SemanticValue): SemanticValue => {
    const addSignature: FunctionSignature = {
      name: "u256_add_mod",
      symbol: "u256_add_mod",
      params: fieldOf(signature, "params") as unknown as FunctionSignature["params"],
      returns: String(fieldOf(signature, "returns")),
    };
    const args: SemanticValue[] = [a, b, mod];
    return {
      k: "call",
      type: valueType,
      call: {
        callee: "u256_add_mod",
        through: fieldOf(call, "through") as SemanticValue | undefined,
        signature: addSignature,
        args,
        argTypes: fieldOf(call, "argTypes") as unknown as SemanticType[],
        returns: fieldOf(call, "returns") as SemanticType,
        effects: fieldOf(call, "effects") as unknown as Effect[],
        ownership: String(fieldOf(call, "ownership")) as Ownership,
        retain: fieldOf(call, "retain") === true,
        builtin: fieldOf(call, "builtin") === true,
      },
    };
  };
  const bind = (step: SemanticValue): SemanticValue => {
    const name = freshName(taken, "smallCountStep");
    bindings.push({ k: "let", slot: slotFor(step, name), value: step, line });
    return { k: "local", type: valueType, name };
  };
  let acc = seed;
  for (let bit = wholeLog2(count) - 1; bit >= 0; bit -= 1) {
    acc = bind(addMod(acc, acc));
    if (((count >> bit) & 1) !== 0) acc = bind(addMod(acc, seed));
  }
  return acc;
}

/** The outermost multiply by a small count in a value, or null. */
function smallProductIn(value: SemanticValue): (SemanticValue & { k: "call" }) | null {
  let found: (SemanticValue & { k: "call" }) | null = null;
  walkValues(value, (one) => {
    if (found !== null || one.k !== "call") return;
    const call = fieldOf(one, "call") as SemanticCall;
    if (String(fieldOf(call, "callee")) !== "u256_mul_mod" || !isWideType(fieldOf(one, "type") as SemanticType)) return;
    const args = fieldOf(call, "args") as readonly SemanticValue[];
    if (args.length !== 3) return;
    if (smallCountOf(args[0]) !== null) found = one;
    else if (smallCountOf(args[1]) !== null) found = one;
  });
  return found;
}

/**
 * Every small multiply in a body written as the chain of additions it is.
 *
 * One product is rewritten per statement per round, because the chain's own
 * bindings may hold another product, and the rounds of this pass reach it the
 * same way they reach a fold the previous one exposed.
 */
function chainSmallProductsWalk(block: SemanticBlock, taken: Set<string>): boolean {
  let changed = false;
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    for (const nested of statementBlocksOf(statement)) if (chainSmallProductsWalk(nested, taken)) changed = true;
  }
  if (chainOne(block, taken)) changed = true;
  return changed;
}

function chainSmallProducts(body: Body): boolean {
  const taken = new Set<string>();
  for (const param of fieldOf(body, "params") as readonly { name: string }[]) taken.add(String(fieldOf(param, "name")));
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    taken.add(String(fieldOf(block, "id")));
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") taken.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
  }
  return chainSmallProductsWalk(entry, taken);
}

function chainOne(block: SemanticBlock, taken: Set<string>): boolean {
  const statements: SemanticStatement[] = [];
  let changed = false;
  const original = fieldOf(block, "statements") as readonly SemanticStatement[];
  for (const statement of original) {
    const value = statement.k === "let" || statement.k === "set" ? fieldOf(statement, "value") as SemanticValue : null;
    const product = value === null ? null : smallProductIn(value);
    if (product !== null) {
      const bindings: SemanticStatement[] = [];
      const chained = chainOf(product, bindings, taken, Number(fieldOf(statement, "line")));
      if (chained !== null) {
        const replacements = new Map<string, SemanticValue>();
        replacements.set(valueKey(product), chained);
        for (const one of bindings) statements[statements.length] = one;
        statements[statements.length] = replaceValues(statement, replacements) as SemanticStatement;
        changed = true;
        continue;
      }
    }
    statements[statements.length] = statement;
  }
  const terminator = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  if (String(fieldOf(terminator, "k")) === "return" && fieldOf(terminator, "value") !== null) {
    const product = smallProductIn(fieldOf(terminator, "value") as SemanticValue);
    if (product !== null) {
      const bindings: SemanticStatement[] = [];
      const first = original[0];
      const chained = chainOf(product, bindings, taken, first === undefined ? 0 : Number(fieldOf(first, "line")));
      if (chained !== null) {
        const replacements = new Map<string, SemanticValue>();
        replacements.set(valueKey(product), chained);
        for (const one of bindings) statements[statements.length] = one;
        setFieldOn(block, "terminator", { k: "return", value: replaceValues(fieldOf(terminator, "value") as SemanticValue, replacements) });
        changed = true;
      }
    }
  }
  if (changed) setFieldOn(block, "statements", statements);
  return changed;
}

/**
 * The text of a value that is written out in full, or null when it is built
 * at run time.
 */
function literalTextOf(value: SemanticValue): string | null {
  if (value.k !== "text") return null;
  let text = "";
  for (const part of fieldOf(value, "parts") as readonly SemanticTextPart[]) {
    if (part.k !== "text") return null;
    text += part.text;
  }
  return text;
}

/**
 * A string added to a string, when both of them are written out.
 *
 * Two strings written out are one string written out, and the string is the
 * same string the program would have built by joining them at run time — it is
 * only built earlier, and a backend that writes a string out as a literal
 * writes nothing at all.
 */
function foldConcat(value: SemanticValue & { k: "arith" }): SemanticValue | null {
  const left = literalTextOf(fieldOf(value, "left") as SemanticValue);
  if (left === null) return null;
  const right = literalTextOf(fieldOf(value, "right") as SemanticValue);
  if (right === null) return null;
  // The two sides are texts at run time, but the function that reads them
  // states a nullable string, which the contract carries as a dynamic value.
  // A template interpolation converts each side through the runtime's text
  // reader; `left + right` over two dynamic values was lowered as the number
  // addition of two boxed strings, and every concatenation folded to "0".
  return { k: "text", type: TEXT, parts: [{ k: "text", text: `${left}${right}` }] };
}

/**
 * An array added to an array, when both of them are written out.
 *
 * Two arrays written out are one array written out, with the elements of the
 * right following those of the left, and the array is the same one the program
 * would have built by joining them at run time.
 */
function foldArrayConcat(value: SemanticValue & { k: "arith" }): SemanticValue | null {
  const left = fieldOf(value, "left") as SemanticValue;
  const right = fieldOf(value, "right") as SemanticValue;
  if (left.k !== "buffer" || right.k !== "buffer") return null;
  if (fieldOf(left, "count") !== null || fieldOf(left, "view") !== null) return null;
  if (fieldOf(right, "count") !== null || fieldOf(right, "view") !== null) return null;
  const element = fieldOf(left, "element") as SemanticType;
  if (!typeEquals(element, fieldOf(right, "element") as SemanticType)) return null;
  const leftValues = fieldOf(left, "values") as readonly SemanticValue[];
  const rightValues = fieldOf(right, "values") as readonly SemanticValue[];
  const leftLength = fieldOf(left, "length") as number | null;
  const rightLength = fieldOf(right, "length") as number | null;
  const values: SemanticValue[] = [];
  for (const one of leftValues) values[values.length] = one;
  for (const one of rightValues) values[values.length] = one;
  return {
    k: "buffer",
    type: fieldOf(value, "type") as SemanticType,
    element,
    length: (leftLength ?? leftValues.length) + (rightLength ?? rightValues.length),
    count: null,
    view: null,
    values,
  };
}

/**
 * The value one node folds to, or null when it stays as it is written.
 *
 * This is the whole of constant folding and the whole of the algebraic
 * identities in one place, because they are the same question asked of the same
 * node: is there a shorter way to write what this already says? A node over two
 * literals has an answer that is one literal. A node over one literal and an
 * identity has an answer that is the other side. A node over the same value
 * twice has an answer that is that value.
 */
function foldValue(value: SemanticValue): SemanticValue | null {
  switch (value.k) {
    case "arith": {
      // A string added to a string is the one operation with no number behind
      // it, so it is folded before the numbers are: two strings written out are
      // one string written out, and a string written out is not built at run
      // time at all.
      if (String(fieldOf(value, "op")) === "concat") return foldConcat(value);
      if (String(fieldOf(value, "op")) === "arrayConcat") return foldArrayConcat(value);
      const name = numberType(value);
      if (name === null) return null;
      const left = literalOf(fieldOf(value, "left") as SemanticValue);
      const right = literalOf(fieldOf(value, "right") as SemanticValue);
      if (left !== null && right !== null) {
        const folded = foldArithmetic(String(fieldOf(value, "op")), left, right, name);
        if (folded === null) return null;
        // A whole number the compiler writes back as text is read by a backend
        // as text, and text carries a number exactly only to 2^53. An answer
        // past that is written as the shortest thing that reads back as the
        // same double, which is a different number: `-7` divided by two at
        // `u64` is 18446744073709551609, and what it was written as was
        // 18446744073709552000. Such an answer is left as the arithmetic it
        // came from, which the backend computes at the width it wraps to.
        if (isInteger(fieldOf(value, "type") as SemanticType) && !Number.isSafeInteger(folded)) return null;
        return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(folded) };
      }
      // The identities, each of which holds at the type it is written at.
      //
      // They are all restricted to whole numbers, and the reason is signed
      // zero rather than rounding: `x + 0.0` is `-0.0` turned into `0.0`, and
      // `x * 1.0` is exact, so one float identity is not the same program as
      // the other and neither is written here. A whole number has no such
      // value, so all of them are the same program at a whole type.
      if ((fieldOf(value, "right") as SemanticValue).k === "const" && right !== null && FLOAT_TYPES[name] !== true) {
        if (String(fieldOf(value, "op")) === "add" && right === 0) return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "sub" && right === 0) return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "mul" && right === 1) return fieldOf(value, "left") as SemanticValue;
        // A product with a zero is a zero, and not the other side: `x * 0` is
        // zero however large `x` is, so folding it to the other side handed a
        // program that answered with the value it was asked to multiply rather
        // than with the product. The bitwise zero two lines below is written
        // the same way, and this one was the copy of it that answered with the
        // wrong side.
        if (String(fieldOf(value, "op")) === "mul" && right === 0 && isInteger(fieldOf(value, "type") as SemanticType)) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) };
        if (String(fieldOf(value, "op")) === "shl" && right === 0) return fieldOf(value, "left") as SemanticValue;
        // A right shift by nothing is the value, as a left shift by nothing
        // is. The three were written together and only the left one was
        // written down, so `x >> 0` and `x >>> 0` reached a backend as a
        // shift on every turn of whatever loop counted with them.
        //
        // The shift moves no bit, but it is a conversion as well as a shift
        // when the two are not the same width: `>>>` reads its sides as the
        // unsigned 32 bit numbers the language reads them as, so `x >>> 0` is
        // `x` as one of those and not `x` as it is. `-1 >>> 0` is 4294967295
        // and `2.5 >>> 0` is 2, and folding the shift away answered with the
        // value it was asked about rather than with the number the language
        // reads it as. The fold is taken where the conversion is nothing:
        // where the side is already at the width the answer is.
        if ((String(fieldOf(value, "op")) === "shr" || String(fieldOf(value, "op")) === "ushr") && right === 0 && typeEquals((fieldOf(value, "left") as SemanticValue).type, fieldOf(value, "type") as SemanticType)) {
          return fieldOf(value, "left") as SemanticValue;
        }
        // A whole number divided by one is itself and a whole number
        // remaindered by one is zero, and neither is a fault: one is never
        // zero, so the divide the backend would run is one it does not have to.
        if (String(fieldOf(value, "op")) === "div" && right === 1) return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "mod" && right === 1) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) };
        // The bitwise identities, at the width the type holds. An index is
        // masked and combined more often than anything else in a kernel, and
        // `x | 0` and `x ^ 0` are how a source spells a value it did not
        // change.
        const allOnes = allOnesAt(fieldOf(value, "type") as SemanticType, name);
        if (String(fieldOf(value, "op")) === "or" && right === 0) return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "xor" && right === 0) return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "and" && right === 0) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) };
        if (allOnes !== null) {
          if (String(fieldOf(value, "op")) === "and" && right === allOnes) return fieldOf(value, "left") as SemanticValue;
          if (String(fieldOf(value, "op")) === "or" && right === allOnes) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(allOnes) };
          // `x ^ allOnes` is the bitwise complement of x, which the IR spells
          // as a unary rather than as another binary over the same mask.
          if (String(fieldOf(value, "op")) === "xor" && right === allOnes) {
            return { k: "unary", type: fieldOf(value, "type") as SemanticType, op: "bitNot", operand: fieldOf(value, "left") as SemanticValue };
          }
        }
      }
      if ((fieldOf(value, "left") as SemanticValue).k === "const" && left !== null) {
        if (String(fieldOf(value, "op")) === "add" && left === 0) return fieldOf(value, "right") as SemanticValue;
        if (String(fieldOf(value, "op")) === "mul" && left === 1) return fieldOf(value, "right") as SemanticValue;
        // A product with a zero on the left is the same zero the same product
        // with the zero on the right is, so it is folded the same way.
        if (String(fieldOf(value, "op")) === "mul" && left === 0 && isInteger(fieldOf(value, "type") as SemanticType)) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) };
        // `0 - x` is the negation of x, and not x: this returned the right
        // side, so `0 - a.length` printed the length rather than its
        // negation. A whole number negates by the same wrap the subtraction
        // does, so it is the negation; a float does not, because `0.0 - 0.0`
        // is a positive zero and negating a zero is a negative one, so that
        // form is left as the subtraction it was written as.
        if (String(fieldOf(value, "op")) === "sub" && left === 0 && isInteger(fieldOf(value, "type") as SemanticType) &&
            isNumber((fieldOf(value, "right") as SemanticValue).type)) {
          return { k: "unary", type: fieldOf(value, "type") as SemanticType, op: "neg", operand: fieldOf(value, "right") as SemanticValue };
        }
        if (String(fieldOf(value, "op")) === "div" && left === 0 && right !== null && right !== 0) {
          return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) };
        }
      }
      // A value against itself is zero, one, or false — and only where the
      // value is a number, which is the whole of the condition. `0 / 0 - 0 / 0` is
      // 0 / 0 and `0 / 0 / 0 / 0` is 0 / 0, and `0 / 0` and `inf / inf` are both 0 / 0 as
      // well, so a float folded here is a program that computed a 0 / 0 and is
      // handed a zero or a one instead. The comparison folds further down are
      // guarded the same way, for the same reason and in the same words.
      //
      // So the fold is taken where the operand is written out — a literal is a
      // number the source can see, and a finite one is not a 0 / 0 — and over a
      // whole number, which has no 0 / 0 and no infinity to divide by.
      if (valueKey(fieldOf(value, "left") as SemanticValue) === valueKey(fieldOf(value, "right") as SemanticValue)) {
        // `literalOf` answers null for anything that is not written out, and
        // null is not zero: the test this replaces asked `!== 0` of it, so a
        // *variable* against itself satisfied it and every `x / x` the
        // compiler lowered was a one — including the `x / x` of a program that
        // had found a zero there and was asking for the 0 / 0.
        const literal = literalOf(fieldOf(value, "left") as SemanticValue);
        const written = literal !== null && Number.isFinite(literal);
        if (String(fieldOf(value, "op")) === "sub") {
          return written || isInteger(fieldOf(value, "type") as SemanticType) ? { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) } : null;
        }
        if (String(fieldOf(value, "op")) === "div") {
          if (written && literal !== 0) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(1) };
          if (!isInteger(fieldOf(value, "type") as SemanticType)) return null;
          if (numberType(fieldOf(value, "left") as SemanticValue) === null) return null;
        }
        if (String(fieldOf(value, "op")) === "min" || String(fieldOf(value, "op")) === "max") return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "and" || String(fieldOf(value, "op")) === "or") return fieldOf(value, "left") as SemanticValue;
        if (String(fieldOf(value, "op")) === "xor") return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(0) };
      }
      // A whole number divided and multiplied by a power of two is a shift,
      // which is the instruction the machine backend has and the division is
      // not. A signed division is left alone: truncation towards zero and a
      // shift disagree about a negative value, which is why
      // `reciprocal-multiply` is a floating point rule.
      //
      // The count is bounded by the width of the type, because that is the
      // width the count is taken at: a shift of 32 at `i32` wraps to a shift of
      // zero on the machine, where the multiplication it replaced has already
      // wrapped the value to nothing at all. `2^32 * x` is zero at `i32` and
      // `x << 32` is `x << 0`, which is `x`.
      if (isInteger(fieldOf(value, "type") as SemanticType) && (fieldOf(value, "right") as SemanticValue).k === "const" && right !== null && right > 0) {
        const exponent = Math.pow(2, wholeLog2(right)) === right ? wholeLog2(right) : null;
        if (exponent !== null && exponent >= 1 && exponent < WIDTH[name]) {
          // A value that cannot be negative divides and shifts alike, and one
          // that can does not: `-7 / 2` is `-3` and `-7 >> 1` is `-4`.
          const exact = isUnsigned(fieldOf(value, "type") as SemanticType) || (literalOf(fieldOf(value, "left") as SemanticValue) ?? -1) >= 0;
          const rightValue = fieldOf(value, "right") as SemanticValue;
          const rightType = fieldOf(rightValue, "type") as SemanticType;
          if (exact && String(fieldOf(value, "op")) === "div") {
            return { k: "arith", type: fieldOf(value, "type") as SemanticType, op: "shr", left: fieldOf(value, "left") as SemanticValue, right: { k: "const", type: rightType, text: String(exponent) } };
          }
          if (exact && String(fieldOf(value, "op")) === "mod") {
            return { k: "arith", type: fieldOf(value, "type") as SemanticType, op: "and", left: fieldOf(value, "left") as SemanticValue, right: { k: "const", type: rightType, text: String(right - 1) } };
          }
          if (String(fieldOf(value, "op")) === "mul") {
            return { k: "arith", type: fieldOf(value, "type") as SemanticType, op: "shl", left: fieldOf(value, "left") as SemanticValue, right: { k: "const", type: rightType, text: String(exponent) } };
          }
        }
      }
      return null;
    }
    case "call": {
      // A modular multiply by a number the compiler can read is the sum of
      // that many copies, and the modular addition is the cheap kernel. The
      // count is read from the side that is written out; the other side is the
      // value being counted, and it has to be the wide number the answer is,
      // because the additions are made at that width.
      const wideCall = fieldOf(value, "call") as SemanticCall;
      if (String(fieldOf(wideCall, "callee")) !== "u256_mul_mod" || !isWideType(fieldOf(value, "type") as SemanticType)) return null;
      const callArgs = fieldOf(wideCall, "args") as readonly SemanticValue[];
      const left = callArgs[0];
      const right = callArgs[1];
      const mod = callArgs[2];
      if (left === undefined || right === undefined || mod === undefined) return null;
      const writtenLeft = smallWideOf(left);
      const writtenRight = smallWideOf(right);
      if (writtenLeft !== null && isWideType(fieldOf(right, "type") as SemanticType)) {
        return modularMultiplyOf(value, writtenLeft, right, mod);
      }
      if (writtenRight !== null && isWideType(fieldOf(left, "type") as SemanticType)) {
        return modularMultiplyOf(value, writtenRight, left, mod);
      }
      return null;
    }
    case "compare": {
      const name = numberType(fieldOf(value, "left") as SemanticValue);
      if (name === null) return null;
      const left = literalOf(fieldOf(value, "left") as SemanticValue);
      const right = literalOf(fieldOf(value, "right") as SemanticValue);
      if (left === null || right === null) {
        // A whole number against itself is an answer whatever the operator is:
        // it equals itself, it is not above or below itself, and it is neither
        // strictly greater nor strictly less. That is what a loop guard and an
        // index bounds check compute, so `while (i <= i)` and `if (i > i)` fold
        // to the truth they already are and the branch goes with them.
        //
        // A float is left as it was written, and that is the one case where the
        // answer is not obvious: IEEE 754 has every 0 / 0 compare unequal to
        // itself, so `x == x` over a `f64` is a test for a 0 / 0 rather than a
        // truth. Folding it to `true` would turn a program that finds its NaNs
        // into one that does not, so only a whole number is folded here.
        //
        // The type the fold is decided by is the one the operands are compared
        // as, which is the type the backends compare them as: a value that is
        // not written out has no type of its own to read, so the type of the
        // comparison is the only thing that says whether the answer is obvious.
        if (numberType(fieldOf(value, "right") as SemanticValue) === null) return null;
        // A comparison carries `left` and `right`, not an `operand`: reading a
        // field the value does not have left the operand type undefined and the
        // whole-number fold never taken, so a loop guard stayed a comparison.
        if (!isInteger((fieldOf(value, "left") as SemanticValue).type)) return null;
        if (valueKey(fieldOf(value, "left") as SemanticValue) !== valueKey(fieldOf(value, "right") as SemanticValue)) return null;
        if (String(fieldOf(value, "op")) === "eq" || String(fieldOf(value, "op")) === "ge" || String(fieldOf(value, "op")) === "le") {
          return { k: "bool", type: BOOL, value: true };
        }
        if (String(fieldOf(value, "op")) === "ne" || String(fieldOf(value, "op")) === "lt" || String(fieldOf(value, "op")) === "gt") {
          return { k: "bool", type: BOOL, value: false };
        }
        return null;
      }
      if (FLOAT_TYPES[name] === true && (Number.isNaN(left) || Number.isNaN(right))) {
        // A comparison with a 0 / 0 is false whatever the operator is, except
        // `ne`, which is true. The backends answer it that way too.
        return { k: "bool", type: BOOL, value: String(fieldOf(value, "op")) === "ne" };
      }
      const answer = compare(String(fieldOf(value, "op")), left, right);
      if (answer === null) return null;
      return { k: "bool", type: BOOL, value: answer };
    }
    case "logical": {
      const logicalLeft = fieldOf(value, "left") as SemanticValue;
      const logicalRight = fieldOf(value, "right") as SemanticValue;
      if (logicalLeft.k === "bool" && logicalRight.k === "bool") {
        const leftTruth = fieldOf(logicalLeft, "value") === true;
        const rightTruth = fieldOf(logicalRight, "value") === true;
        return { k: "bool", type: BOOL, value: String(fieldOf(value, "op")) === "and" ? leftTruth && rightTruth : leftTruth || rightTruth };
      }
      // A short circuit whose left side is already a truth is its right side,
      // whichever way it decides. `false && x` is false and never runs x;
      // `true && x` is x and runs only x; `true || x` is true and never runs
      // x; `false || x` is x and runs only x. Each is the other side with the
      // branch the deciding truth already made taken out of it, which is what
      // a guard that is already a guard comes to after the fold.
      if (logicalLeft.k === "bool") {
        const leftTruth = fieldOf(logicalLeft, "value") === true;
        if (String(fieldOf(value, "op")) === "and") return leftTruth ? logicalRight : { k: "bool", type: BOOL, value: false };
        return leftTruth ? { k: "const", type: fieldOf(value, "type") as SemanticType, text: "1" } : logicalRight;
      }
      // A short circuit over the same value twice is that value. `x && x` is x
      // whether x is a truth or not: a falsy x answers the left side, and a
      // true one answers the right, and both are x. This is what a name read
      // twice through a short circuit comes to.
      if (valueKey(logicalLeft) === valueKey(logicalRight)) return logicalLeft;
      return null;
    }
    case "coalesce": {
      if ((fieldOf(value, "left") as SemanticValue).k === "nothing") return fieldOf(value, "right") as SemanticValue;
      return null;
    }
    case "select": {
      const condition = fieldOf(value, "condition") as SemanticValue;
      if (condition.k === "bool") {
        return fieldOf(condition, "value") === true ? fieldOf(value, "then") as SemanticValue : fieldOf(value, "otherwise") as SemanticValue;
      }
      return null;
    }
    case "unary": {
      const unaryOperand = fieldOf(value, "operand") as SemanticValue;
      const operand = literalOf(unaryOperand);
      const unaryType = fieldOf(unaryOperand, "type") as TypeExpr;
      if (String(fieldOf(value, "op")) === "pos" && !(unaryType.kind === "ref" && unaryType.of === null && unaryType.name === undefined)) return unaryOperand;
      if (String(fieldOf(value, "op")) === "neg" && operand !== null) {
        const name = numberType(value);
        if (name === null) return null;
        return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(FLOAT_TYPES[name] === true ? -operand : wrapWhole(-operand, name)) };
      }
      // The complement of a number written out is a number written out, which
      // is how `x ^ allOnes` above is answered and how a source that spells a
      // mask directly is folded. It is the mask minus the value at a whole
      // number, and the subtraction wraps exactly as the complement does.
      if (String(fieldOf(value, "op")) === "bitNot" && operand !== null) {
        const name = numberType(value);
        if (name !== null && FLOAT_TYPES[name] !== true) {
          const mask = allOnesAt(fieldOf(value, "type") as SemanticType, name);
          if (mask !== null) return { k: "const", type: fieldOf(value, "type") as SemanticType, text: asText(wrapWhole(mask - operand, name)) };
        }
      }
      if (unaryOperand.k === "bool") {
        if (String(fieldOf(value, "op")) === "not") return { k: "bool", type: BOOL, value: fieldOf(unaryOperand, "value") !== true };
        return unaryOperand;
      }
      return null;
    }
    case "isNull": {
      if ((fieldOf(value, "operand") as SemanticValue).k === "nothing") return { k: "bool", type: BOOL, value: fieldOf(value, "negate") === true };
      return null;
    }
    case "text": {
      // A string of nothing but literals is a literal.
      if ((fieldOf(value, "parts") as readonly SemanticTextPart[]).every((part) => part.k === "text")) {
        return { k: "text", type: TEXT, parts: fieldOf(value, "parts") as unknown as SemanticTextPart[] };
      }
      return null;
    }
    default:
      return null;
  }
}

/** What one comparison of two numbers answers, or null when it does not. */
function compare(op: string, left: number, right: number): boolean | null {
  switch (op) {
    case "eq": return left === right;
    case "ne": return left !== right;
    case "lt": return left < right;
    case "le": return left <= right;
    case "gt": return left > right;
    case "ge": return left >= right;
    default: return null;
  }
}
/**
 * Folds a value and everything inside it, outermost first, so an inner fold
 * exposes the outer one. A node that folds is not looked at again.
 */
export function foldSemanticValue(value: SemanticValue): SemanticValue {
  const folded = foldValue(value);
  if (folded !== null) return folded;
  const before = valueChildren(value);
  const children = before.map((child) => foldSemanticValue(child));
  if (children.every((child, index) => child === before[index])) {
    return joinTextParts(value);
  }
  return joinTextParts(withChildren(value, children));
}

/**
 * A string the program builds, with the pieces of it that are written out
 * joined together.
 *
 * Two pieces of text written next to each other are one piece of text, and a
 * string built out of three written pieces and a value is built out of two
 * pieces and a value once the three written ones are joined. A piece that is
 * itself a string written out in full is that string written out, and it is a
 * piece of text like any other.
 *
 * A backend writes a string out by concatenating its parts one at a time, so
 * joining them here is the difference between one concatenation and four.
 *
 * The parts are the same string either way: the text is the text, and the
 * pieces it is written out of are how it was written rather than what it is.
 */
function joinTextParts(value: SemanticValue): SemanticValue {
  if (value.k !== "text") return value;
  let changed = false;
  const parts: SemanticTextPart[] = [];
  for (const part of fieldOf(value, "parts") as readonly SemanticTextPart[]) {
    if (part.k === "text") {
      const text = part.text;
      const last = parts[parts.length - 1];
      if (last !== undefined && last.k === "text") {
        parts[parts.length - 1] = { k: "text", text: last.text + text };
        changed = true;
      } else {
        parts[parts.length] = { k: "text", text };
      }
      continue;
    }
    const inner = fieldOf(part, "of") as SemanticValue;
    const innerParts = inner.k === "text" ? fieldOf(inner, "parts") as readonly SemanticTextPart[] : [];
    if (inner.k === "text" && innerParts.every((one) => one.k === "text")) {
      changed = true;
      for (const one of innerParts) {
        const text = one.text;
        const last = parts[parts.length - 1];
        if (last !== undefined && last.k === "text") {
          parts[parts.length - 1] = { k: "text", text: last.text + text };
          changed = true;
        } else {
          parts[parts.length] = { k: "text", text };
        }
      }
      continue;
    }
    parts[parts.length] = part;
  }
  if (!changed) return value;
  return { k: "text", type: fieldOf(value, "type") as TextType, parts };
}

/* -------------------------------------------------------------------------- */
/* Over a function                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Every value a statement computes, in the order it computes them.
 *
 * A call is one value whose own children are its arguments, which is how
 * `rootsOf` already reads a block, so a name read as an argument is read here
 * too. A walk that stopped at the call would count a name that is read in one
 * as a name nothing reads, and a pass that drops unread bindings would then drop
 * one a call still reads.
 */

/** Every value a block computes, and every one inside those values. */
function valuesOf(block: SemanticBlock, visit: (value: SemanticValue) => void): void {
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    for (const value of statementValues(statement)) walkSemanticValue(value, visit);
    // A loop walks a buffer it names as a bare string rather than a value, so a
    // walk of the values above does not reach it. It is a read all the same: a
    // binding read only by the loop is one the passes that ask this question
    // would otherwise drop, leaving the loop naming a name the function does
    // not have. `for (const line of lines)` is the shape that earned this.
    if (statement.k === "loop") {
      const loop = fieldOf(statement, "loop") as SemanticLoop;
      if (loop.kind === "each") visit({ k: "local", type: { kind: "ref", of: null }, name: String(fieldOf(loop, "of")) });
    }
  }
  const terminator = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  if (String(fieldOf(terminator, "k")) === "return" && fieldOf(terminator, "value") !== null) {
    walkSemanticValue(fieldOf(terminator, "value") as SemanticValue, visit);
  }
}

/**
 * The names the body shares with the scope around it: the strings a function
 * is given to write through, which are held in a cell the caller holds too.
 *
 * A write to one of them is a write the caller sees, so a rewrite that drops a
 * write nothing reads may not drop it: what reads it is in another body.
 */
function sharedNames(body: Body): Set<string> {
  const names = new Set<string>();
  for (const param of fieldOf(body, "params") as readonly { kind: string; name: string }[]) {
    if (String(fieldOf(param, "kind")) !== "text") continue;
    if (fieldOf(param, "boxed") !== true) continue;
    names.add(String(fieldOf(param, "name")));
  }
  return names;
}

/**
 * The names a function reference of the body captures: the names the program
 * reads of the scope around it and hands to the function it names.
 *
 * A capture is a name written down as text and not as a value, so a rewrite
 * that replaces a read of a name with a value does not reach it: the function
 * is still handed the name, and the name has to be there. A name that is
 * captured is therefore a name no rewrite may write out of the body.
 */
function capturedNames(body: Body): Set<string> {
  const names = new Set<string>();
  for (const block of nestedSemanticBlocks(fieldOf(body, "entry") as SemanticBlock)) {
    valuesOf(block, (value) => {
      walkSemanticValue(value, (one) => {
        if (one.k !== "functionRef") return;
        for (const capture of fieldOf(one, "captures") as readonly { name: string }[]) names.add(String(fieldOf(capture, "name")));
      });
    });
  }
  return names;
}

/**
 * The names one node of a value reads: the name itself, and the names it hands
 * to a function it names.
 *
 * A capture is a name written down as text rather than as a value, so a walk
 * that reads the values alone does not see it: the function reference hands the
 * nested function the binding's value by name, and the name is read where the
 * reference is written. Every pass that asks what a body reads has to ask it
 * this way, or it concludes that a name nothing reads is one nothing reads —
 * and drops the write that gave the name its value.
 */
function namesOfNode(one: SemanticValue): readonly string[] {
  if (one.k === "local") return [String(fieldOf(one, "name"))];
  if (one.k === "functionRef") {
    const names: string[] = [];
    for (const capture of fieldOf(one, "captures") as readonly { name: string }[]) names[names.length] = String(fieldOf(capture, "name"));
    return names;
  }
  return [];
}

/** A block with every value in it folded, and with its nested blocks folded. */
function foldBlock(block: SemanticBlock): boolean {
  let changed = false;
  const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
  const foldedStatements: SemanticStatement[] = [];
  for (const statement of statements) {
    const folded = foldStatement(statement);
    if (folded !== statement) changed = true;
    foldedStatements[foldedStatements.length] = folded;
  }
  setFieldOn(block, "statements", foldedStatements);
  for (const statement of foldedStatements) {
    for (const nested of statementBlocksOf(statement)) {
      if (foldBlock(nested)) changed = true;
    }
  }
  const terminator = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  if (String(fieldOf(terminator, "k")) === "return" && fieldOf(terminator, "value") !== null) {
    const oldValue = fieldOf(terminator, "value") as SemanticValue;
    const folded = foldSemanticValue(oldValue);
    if (folded !== oldValue) {
      setFieldOn(block, "terminator", { k: "return", value: folded });
      changed = true;
    }
  }
  return changed;
}

/**
 * A statement with its value folded, or the statement itself when nothing in it
 * folded.
 *
 * The identity of the returned object is what says whether anything changed:
 * `foldBlock` compares the folded statement against the one it was given, so a
 * rewrite that rebuilds the statement unconditionally reports a change on every
 * round and the fixed point above never ends. Rebuilding only when a value came
 * back a different object makes the report mean what it is written to mean —
 * `foldSemanticValue` returns the very value it was handed when nothing folded,
 * so an unchanged value is the signal that this statement is already folded.
 */
function foldStatement(statement: SemanticStatement): SemanticStatement {
  switch (statement.k) {
    case "step":
      return statement;
    case "setElement": {
      const oldIndex = fieldOf(statement, "index") as SemanticValue;
      const oldValue = fieldOf(statement, "value") as SemanticValue;
      const index = foldSemanticValue(oldIndex);
      const value = foldSemanticValue(oldValue);
      return index === oldIndex && value === oldValue ? statement : {
        k: "setElement",
        buffer: String(fieldOf(statement, "buffer")),
        index,
        op: String(fieldOf(statement, "op")) as AssignOperator,
        value,
        line: Number(fieldOf(statement, "line")),
      };
    }
    case "fill": {
      const oldValue = fieldOf(statement, "value") as SemanticValue;
      const value = foldSemanticValue(oldValue);
      return value === oldValue ? statement : {
        k: "fill",
        buffer: String(fieldOf(statement, "buffer")),
        index: String(fieldOf(statement, "index")),
        value,
        type: fieldOf(statement, "type") as SemanticType,
        line: Number(fieldOf(statement, "line")),
      };
    }
    case "let":
    case "set":
    case "printText":
    case "printNumber":
    case "retain":
    case "storeField": {
      const oldValue = fieldOf(statement, "value") as SemanticValue;
      const value = foldSemanticValue(oldValue);
      if (value === oldValue) return statement;
      if (statement.k === "let") return { k: "let", slot: fieldOf(statement, "slot") as SemanticSlot, value, line: Number(fieldOf(statement, "line")) };
      if (statement.k === "set") return { k: "set", name: String(fieldOf(statement, "name")), op: String(fieldOf(statement, "op")) as AssignOperator, value, line: Number(fieldOf(statement, "line")) };
      if (statement.k === "printText") return { k: "printText", value, line: Number(fieldOf(statement, "line")) };
      if (statement.k === "printNumber") return { k: "printNumber", value, line: Number(fieldOf(statement, "line")), bigint: fieldOf(statement, "bigint") === true };
      if (statement.k === "retain") return { k: "retain", value, line: Number(fieldOf(statement, "line")) };
      return {
        k: "storeField",
        object: fieldOf(statement, "object") as SemanticValue,
        layout: String(fieldOf(statement, "layout")),
        field: String(fieldOf(statement, "field")),
        value,
        line: Number(fieldOf(statement, "line")),
      };
    }
    case "if": {
      const oldCondition = fieldOf(statement, "condition") as SemanticValue;
      const condition = foldSemanticValue(oldCondition);
      return condition === oldCondition ? statement : {
        k: "if",
        condition,
        then: fieldOf(statement, "then") as SemanticBlock,
        otherwise: fieldOf(statement, "otherwise") as SemanticBlock | null,
        line: Number(fieldOf(statement, "line")),
      };
    }
    case "raise": {
      const oldMessage = fieldOf(statement, "message") as SemanticValue;
      const message = foldSemanticValue(oldMessage);
      return message === oldMessage ? statement : { k: "raise", message, line: Number(fieldOf(statement, "line")) };
    }
    case "loop": {
      const oldLoop = fieldOf(statement, "loop") as SemanticLoop;
      const loop = foldLoop(oldLoop);
      return loop === oldLoop ? statement : { k: "loop", loop, line: Number(fieldOf(statement, "line")) };
    }
    default: return statement;
  }
}

function foldLoop(loop: SemanticLoop): SemanticLoop {
  if (loop.kind === "counted") {
    const oldFrom = fieldOf(loop, "from") as SemanticValue;
    const oldTo = fieldOf(loop, "to") as SemanticValue;
    const oldStep = fieldOf(loop, "step") as SemanticValue | null;
    const from = foldSemanticValue(oldFrom);
    const to = foldSemanticValue(oldTo);
    const step = oldStep === null ? null : foldSemanticValue(oldStep);
    if (from === oldFrom && to === oldTo && step === oldStep) return loop;
    return {
      kind: "counted",
      variable: String(fieldOf(loop, "variable")),
      type: fieldOf(loop, "type") as SemanticType,
      from,
      to,
      inclusive: fieldOf(loop, "inclusive") === true,
      down: fieldOf(loop, "down") === true,
      step,
      header: String(fieldOf(loop, "header")),
      exit: String(fieldOf(loop, "exit")),
      body: fieldOf(loop, "body") as SemanticBlock,
      parallel: fieldOf(loop, "parallel") as true | undefined,
      region: fieldOf(loop, "region") as true | undefined,
      reductions: fieldOf(loop, "reductions") as SemanticReduction[] | undefined,
    };
  }
  if (loop.kind === "each") {
    const oldLength = fieldOf(loop, "length") as SemanticValue;
    const length = foldSemanticValue(oldLength);
    return length === oldLength ? loop : {
      kind: "each",
      index: String(fieldOf(loop, "index")),
      element: String(fieldOf(loop, "element")),
      elementType: fieldOf(loop, "elementType") as SemanticType,
      of: String(fieldOf(loop, "of")),
      length,
      header: String(fieldOf(loop, "header")),
      exit: String(fieldOf(loop, "exit")),
      body: fieldOf(loop, "body") as SemanticBlock,
      parallel: fieldOf(loop, "parallel") as true | undefined,
      region: fieldOf(loop, "region") as true | undefined,
      reductions: fieldOf(loop, "reductions") as SemanticReduction[] | undefined,
    };
  }
  const oldCondition = fieldOf(loop, "condition") as SemanticValue;
  const condition = foldSemanticValue(oldCondition);
  // A do-while tests after its body runs; writing the folded condition under
  // the while kind ran the test before the first turn and skipped the body.
  return condition === oldCondition ? loop : { kind: loop.kind, condition, header: String(fieldOf(loop, "header")), exit: String(fieldOf(loop, "exit")), body: fieldOf(loop, "body") as SemanticBlock };
}

/* -------------------------------------------------------------------------- */
/* Dropping what nothing reads                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every name a function reads, counted.
 *
 * The count is what makes the removal safe rather than a guess: a `let` whose
 * name is read nowhere is a value nothing looks at, and a `set` of a name
 * that is overwritten before anything reads it is a value nothing ever saw.
 * Both are counted across the whole function, nested blocks included, because a
 * name declared in an arm is read in that arm and nowhere else.
 */
function readCounts(body: Body): Map<string, number> {
  const counts = new Map<string, number>();
  const count = (name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  const walk = (block: SemanticBlock): void => {
    valuesOf(block, (value) => {
      walkSemanticValue(value, (one) => {
        for (const name of namesOfNode(one)) count(name);
      });
    });
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      for (const nested of statementBlocksOf(statement)) walk(nested);
      // A loop's element and counter are read by the loop statement itself, so
      // they are counted as read whatever the body does with them.
      if (statement.k === "loop") {
        const loop = fieldOf(statement, "loop") as SemanticLoop;
        if (loop.kind === "each") {
          count(String(fieldOf(loop, "index")));
          count(String(fieldOf(loop, "element")));
        }
      }
      // The buffer an element is written into is named as a bare string, so no
      // walk of the values above reaches it. It is a read all the same: the
      // name holding the elements is read to find which element is written,
      // and a binding read only that way is one this would otherwise drop,
      // leaving the write naming a name the function never declared.
      if (statement.k === "setElement" || statement.k === "fill") count(String(fieldOf(statement, "buffer")));
      // The name a `step` writes is a bare string for the same reason, and the
      // write is the only thing in a body like `let i = 0; i++;` that keeps
      // the slot alive. Dropping the declaration there left the increment
      // naming a slot the block never declared, which the validator refuses by
      // name.
      if (statement.k === "step") count(String(fieldOf(statement, "name")));
      // A compound assignment reads the name it writes: `text += more` is a
      // read of the text and a write of it, and a binding that is read only
      // that way is one this would otherwise drop, leaving the write naming a
      // name the block never declared. A plain `set` — `let x; if (c) x = 1;`
      // — writes a name that is declared too, whether or not anything reads
      // it, so it keeps the declaration as well.
      if (statement.k === "set") count(String(fieldOf(statement, "name")));
    }
  };
  walk(fieldOf(body, "entry") as SemanticBlock);
  return counts;
}

/**
 * Drops the bindings nothing reads.
 *
 * This is what makes the other rules here able to run more than once. Every
 * rewrite that binds a value adds a `let`, and nothing removed them, so a
 * function that had been through a few rounds was carrying the names of them
 * all. A name nothing reads is a value nothing looks at, and the backends
 * still lower it: a `let` is an allocation and a store on every target.
 *
 * A name a `release` names is not dropped. The validator requires a block to
 * release what it allocated, in the order it allocated it, and a name that is
 * gone from the statements is still named by that list, so the two have to go
 * together or the validator is right to refuse the function.
 */
function dropUnreadBlock(block: SemanticBlock, counts: ReadonlyMap<string, number>): boolean {
  let changed = false;
  const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
  const releases = fieldOf(block, "releases") as readonly string[];
  const kept: SemanticStatement[] = [];
  for (const statement of statements) {
    if (statement.k === "let") {
      const slot = fieldOf(statement, "slot") as SemanticSlot;
      const name = String(fieldOf(slot, "name"));
      if (releases.includes(name) || (counts.get(name) ?? 0) > 0) {
        kept[kept.length] = statement;
        continue;
      }
      // A binding whose value is not a value — a call that has an effect, a
      // read of memory, a division that may fault — is not dropped: the
      // effect is what the statement is there for, and dropping the binding
      // takes it out of the program.
      if (!isSafeToCompute(fieldOf(statement, "value") as SemanticValue)) {
        kept[kept.length] = statement;
        continue;
      }
      changed = true;
      continue;
    }
    kept[kept.length] = statement;
  }
  setFieldOn(block, "statements", kept);
  for (const statement of kept) {
    for (const nested of statementBlocksOf(statement)) {
      if (dropUnreadBlock(nested, counts)) changed = true;
    }
  }
  if (changed) {
    const nextReleases: string[] = [];
    for (const name of releases) if (counts.has(name) || releases.includes(name)) nextReleases[nextReleases.length] = name;
    setFieldOn(block, "releases", nextReleases);
  }
  return changed;
}

function dropUnread(body: Body): boolean {
  return dropUnreadBlock(fieldOf(body, "entry") as SemanticBlock, readCounts(body));
}

/**
 * Hoists what a loop reads on every turn and never changes.
 *
 * The rule a review can propose hoists a value the loop computes MORE THAN
 * ONCE, which is the wrong end of it: the value that costs is the one computed
 * exactly once per turn and never at all outside — a bound that is a call, a
 * field read, or an expression over the loop's own parameter. That is what this
 * hoists, and it is hoisted for every loop rather than only for one a model
 * named.
 *
 * The value has to be the same on every turn, which is decided the same way the
 * proposed rule decides it: it may not read a name the loop writes (its
 * counter, its element, or anything the body assigns), and it may not read
 * memory, because the IR holds no length and no null test and a load hoisted
 * out of a turn that did not read it is a read the source never performed.
 */
function hoistLoopWalk(block: SemanticBlock, taken: Set<string>): boolean {
  let changed = false;
  const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
  for (let at = 0; at < statements.length; at += 1) {
    if (hoistOne(block, at, taken)) {
      changed = true;
      at += 1;
    }
  }
  for (const statement of statements) {
    for (const nested of statementBlocksOf(statement)) if (hoistLoopWalk(nested, taken)) changed = true;
  }
  return changed;
}

function hoistLoopInvariants(body: Body): boolean {
  // The names a binding is written under are taken from a set every binding in
  // the body is checked against, and not counted out of the statement the hoist
  // sat at: two loops at the same place in two different blocks — an outer loop
  // and one nested in it — both said `invariant2_0`, and the inner declaration
  // shadowed the outer one for the rest of the block. A body that hoisted `x * 2`
  // above its outer loop and `k + 1` above its inner one then read the *inner*
  // name where the source read the outer value, and answered 87 where it says
  // 78. One set for the whole body is what makes a name answer for one binding.
  const taken = new Set<string>();
  for (const param of fieldOf(body, "params") as readonly { name: string }[]) taken.add(String(fieldOf(param, "name")));
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") taken.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
  }
  return hoistLoopWalk(entry, taken);
}

/* -------------------------------------------------------------------------- */
/* Unrolling                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * How many turns of a counted loop are counted before the loop is left as the
 * source wrote it. Counting is what decides whether the loop can be unrolled,
 * and a loop that turns a hundred million times is worth more standing still
 * than is worth counting.
 */
const MAX_COUNTED_TURNS = 1024;

/** As many turns as are written out whole before a loop is left as it is. */
const MAX_UNROLLED_TURNS = 4;

/** As many statements as the turns of one body may add up to. */
const MAX_UNROLLED_STATEMENTS = 64;

/**
 * A number a loop counts in, as the compiler's own, or null when it is not one
 * this can count in.
 *
 * Both have to be whole, and for the same reason: a turn of an unrolled body
 * reads its own number off the counter by an addition, and an addition over a
 * number that is not whole — or that is whole but too large to be exact — is a
 * turn that ran on a number the source never wrote.
 */
function countedNumber(value: SemanticValue): number | null {
  if (value.k !== "const") return null;
  if (numberType(value) === null) return null;
  const number = asNumber(String(fieldOf(value, "text")));
  return number !== null && Number.isSafeInteger(number) ? number : null;
}

/** A whole number written out at a type, which is what a bound and a step become. */
function integerAt(type: SemanticType, value: number): SemanticValue {
  return { k: "const", type, text: asText(value) };
}

/* -------------------------------------------------------------------------- */
/* A scalar multiplication, a window at a time                                 */
/* -------------------------------------------------------------------------- */

/** The bits one window of a scalar multiplication holds. */
const WINDOW_BITS = 4;
/** The shift of the highest nibble of a 256 bit scalar. */
const WINDOW_TOP_SHIFT = 256 - WINDOW_BITS;
/** The nibbles one window walks. */
const WINDOW_DIGITS = 1 << WINDOW_BITS;

/** Whether a value is a zero the source wrote out, at any whole width. */
function isWrittenZero(value: SemanticValue): boolean {
  return value.k === "const" && /^[+]?0+$/.test(value.text.trim());
}

/** Whether a value is a whole number written out as this one. */
function isWrittenNumber(value: SemanticValue, wanted: number): boolean {
  if (value.k !== "const") return false;
  const written = asNumber(value.text);
  return written !== null && written === wanted;
}

/**
 * Whether a value is the identity of the points of a curve.
 *
 * The identity of Jacobian coordinates is the point whose `x` and `z` are both
 * zero, and `y` is whatever the source wrote. It arrives one of two ways: as an
 * object built from those fields, or as a constructor called with them, whose
 * parameters are named for the coordinates they become. A call of no arguments
 * is looked through once, because the zero point is a name a program declares
 * as `new Point(0, 1, 0)` inside a function of its own.
 */
function isPointIdentity(value: SemanticValue, callees: Callees, depth = 0): boolean {
  if (value.k === "newObject") {
    const fields = fieldOf(value, "fields") as readonly { name: string; value: SemanticValue }[];
    let x: SemanticValue | undefined;
    let z: SemanticValue | undefined;
    for (const field of fields) {
      const name = String(fieldOf(field, "name"));
      if (name === "x") x = fieldOf(field, "value") as SemanticValue;
      if (name === "z") z = fieldOf(field, "value") as SemanticValue;
    }
    return x !== undefined && z !== undefined && isWrittenZero(x) && isWrittenZero(z);
  }
  if (value.k !== "call") return false;
  const call = fieldOf(value, "call") as SemanticCall;
  const signature = fieldOf(call, "signature") as FunctionSignature;
  const params = fieldOf(signature, "params") as readonly { name: string }[];
  const callArgs = fieldOf(call, "args") as readonly SemanticValue[];
  if (params.length === 3 && String(fieldOf(params[0], "name")) === "x" && String(fieldOf(params[2], "name")) === "z") {
    const x = callArgs[0];
    const z = callArgs[2];
    return x !== undefined && z !== undefined && isWrittenZero(x) && isWrittenZero(z);
  }
  if (callArgs.length !== 0 || depth >= 2) return false;
  const callee = callees.get(String(fieldOf(call, "callee")));
  if (callee === undefined) return false;
  const calleeEntry = fieldOf(callee, "entry") as SemanticBlock;
  if ((fieldOf(calleeEntry, "statements") as readonly SemanticStatement[]).length > 0) return false;
  const end = fieldOf(calleeEntry, "terminator") as SemanticBlock["terminator"];
  return String(fieldOf(end, "k")) === "return" && fieldOf(end, "value") !== null && isPointIdentity(fieldOf(end, "value") as SemanticValue, callees, depth + 1);
}

/**
 * The double-and-add loop of one scalar multiplication, as a window at a time.
 *
 * The source of a curve's multiplication walks the scalar one bit at a time:
 * on every turn it doubles the point and adds it to the accumulator when the
 * bit is set. That is 256 doublings and, for a scalar of random bits, 128
 * additions — and an addition of Jacobian points is sixteen limb products
 * where a doubling is nine, so the additions are nearly half of what the
 * multiplication costs.
 *
 * A window is the same arithmetic with four bits decided at once. The
 * multiples `2P` through `15P` are built once, by doubling and adding the point
 * the loop already holds, and each turn of the loop then doubles the
 * accumulator four times and adds the one multiple the next nibble names. The
 * doublings are the same 256; the additions fall to the 64 turns, and one of
 * those adds nothing when the nibble is zero.
 *
 * The pattern the pass recognizes is the shape the source writes, not a name:
 * a `while` whose test is a scalar against zero, whose body adds a point to
 * the accumulator when the low bit of the scalar is set, doubles the point and
 * shifts the scalar down. The accumulator has to start at the identity,
 * because a windowed loop starts from the accumulator the source started from
 * and doubles it the same 256 times: a nonzero start would be multiplied by
 * two to the power of the width on the way.
 *
 * The answer is the same point, because a window is the distributive law over
 * the bits it holds: `4 * p + d` is the four doublings and the one addition,
 * and the nibbles of the scalar are the scalar.
 */
function windowWalk(block: SemanticBlock, taken: Set<string>, callees: Callees): boolean {
  let changed = false;
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    for (const nested of statementBlocksOf(statement)) if (windowWalk(nested, taken, callees)) changed = true;
  }
  if (windowOne(block, taken, callees)) changed = true;
  return changed;
}

function windowedScalarMultiplication(body: Body, callees: Callees): boolean {
  const taken = new Set<string>();
  for (const param of fieldOf(body, "params") as readonly { name: string }[]) taken.add(String(fieldOf(param, "name")));
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    taken.add(String(fieldOf(block, "id")));
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") taken.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
  }
  return windowWalk(entry, taken, callees);
}

function localValue(name: string, type: SemanticType): SemanticValue {
  return { k: "local", type, name };
}

function callWithArgs(call: SemanticCall, args: SemanticValue[]): SemanticValue {
  const argTypes: SemanticType[] = [];
  for (const argument of args) argTypes[argTypes.length] = fieldOf(argument, "type") as SemanticType;
  return {
    k: "call",
    type: fieldOf(call, "returns") as SemanticType,
    call: {
      callee: String(fieldOf(call, "callee")),
      through: fieldOf(call, "through") as SemanticValue | undefined,
      signature: fieldOf(call, "signature") as FunctionSignature,
      args,
      argTypes,
      returns: fieldOf(call, "returns") as SemanticType,
      effects: fieldOf(call, "effects") as unknown as Effect[],
      ownership: String(fieldOf(call, "ownership")) as Ownership,
      retain: fieldOf(call, "retain") === true,
      builtin: fieldOf(call, "builtin") === true,
    },
  };
}

function callAs(call: SemanticCall, callee: string, args: SemanticValue[]): SemanticValue {
  const signature = fieldOf(call, "signature") as FunctionSignature;
  const argTypes: SemanticType[] = [];
  for (const argument of args) argTypes[argTypes.length] = fieldOf(argument, "type") as SemanticType;
  return {
    k: "call",
    type: fieldOf(call, "returns") as SemanticType,
    call: {
      callee,
      through: fieldOf(call, "through") as SemanticValue | undefined,
      signature: {
        name: callee,
        symbol: callee,
        params: fieldOf(signature, "params") as unknown as FunctionSignature["params"],
        returns: String(fieldOf(signature, "returns")),
      },
      args,
      argTypes,
      returns: fieldOf(call, "returns") as SemanticType,
      effects: fieldOf(call, "effects") as unknown as Effect[],
      ownership: String(fieldOf(call, "ownership")) as Ownership,
      retain: fieldOf(call, "retain") === true,
      builtin: fieldOf(call, "builtin") === true,
    },
  };
}

/** One loop rewritten as a window, or false when the block holds no such loop. */
function windowOne(block: SemanticBlock, taken: Set<string>, callees: Callees): boolean {
  const blockStatements = fieldOf(block, "statements") as SemanticStatement[];
  const at = blockStatements.length - 1;
  const statement = blockStatements[at];
  if (statement === undefined || statement.k !== "loop") return false;
  const loop = fieldOf(statement, "loop") as SemanticLoop;
  if (loop.kind !== "while") return false;
  if (at < 3) return false;
  const blockEnd = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  if (String(fieldOf(blockEnd, "k")) !== "return" || fieldOf(blockEnd, "value") === null) return false;
  const returned = fieldOf(blockEnd, "value") as SemanticValue;
  if (returned.k !== "local") return false;
  const pName = String(fieldOf(returned, "name"));

  const declarations: SemanticStatement[] = [];
  for (let index = at - 3; index < at; index += 1) declarations[declarations.length] = blockStatements[index];
  for (const one of declarations) if (one.k !== "let") return false;
  const declared = new Map<string, SemanticStatement & { k: "let" }>();
  for (const one of declarations) {
    if (one.k === "let") declared.set(String(fieldOf(fieldOf(one, "slot"), "name")), one);
  }
  const pLet = declared.get(pName);
  if (pLet === undefined || !isPointIdentity(fieldOf(pLet, "value") as SemanticValue, callees, 0)) return false;

  const body = fieldOf(loop, "body") as SemanticBlock;
  const bodyStatements = fieldOf(body, "statements") as SemanticStatement[];
  const bodyEnd = fieldOf(body, "terminator") as SemanticBlock["terminator"];
  if ((fieldOf(body, "releases") as readonly string[]).length > 0 || String(fieldOf(bodyEnd, "k")) !== "next" || bodyStatements.length !== 3) return false;
  let condition: SemanticStatement | undefined;
  const writes: SemanticStatement[] = [];
  for (const one of bodyStatements) {
    if (one.k === "if") condition = one;
    if (one.k === "set") writes[writes.length] = one;
  }
  if (condition === undefined || condition.k !== "if" || writes.length !== 2) return false;

  let doubleSet: SemanticStatement | undefined;
  for (const one of writes) {
    if (one.k !== "set") continue;
    const oneValue = fieldOf(one, "value") as SemanticValue;
    if (oneValue.k !== "call") continue;
    const call = fieldOf(oneValue, "call") as SemanticCall;
    const args = fieldOf(call, "args") as readonly SemanticValue[];
    if (args.length !== 1) continue;
    const argument = args[0];
    if (argument !== undefined && argument.k === "local" && String(fieldOf(argument, "name")) === String(fieldOf(one, "name"))) doubleSet = one;
  }
  if (doubleSet === undefined) return false;
  const doubleValue = fieldOf(doubleSet, "value") as SemanticValue;
  if (doubleValue.k !== "call") return false;
  const dName = String(fieldOf(doubleSet, "name"));
  const dLet = declared.get(dName);
  const pSlot = fieldOf(pLet, "slot") as SemanticSlot;
  if (pSlot.kind !== "object" || dLet === undefined) return false;
  const dSlot = fieldOf(dLet, "slot") as SemanticSlot;
  if (dSlot.kind !== "object") return false;
  const pType = fieldOf(pSlot, "type") as TypeExpr;
  if (pType.kind !== "ref" || !typeEquals(fieldOf(dSlot, "type") as TypeExpr, pType)) return false;

  let shiftSet: SemanticStatement | undefined;
  for (const one of writes) {
    if (one.k === "set" && one !== doubleSet) shiftSet = one;
  }
  if (shiftSet === undefined) return false;
  const shiftValue = fieldOf(shiftSet, "value") as SemanticValue;
  if (shiftValue.k !== "arith" || String(fieldOf(shiftValue, "op")) !== "shr") return false;
  const shiftLeft = fieldOf(shiftValue, "left") as SemanticValue;
  if (shiftLeft.k !== "local" || String(fieldOf(shiftLeft, "name")) !== String(fieldOf(shiftSet, "name"))) return false;
  if (!isWrittenNumber(fieldOf(shiftValue, "right") as SemanticValue, 1)) return false;
  const nName = String(fieldOf(shiftSet, "name"));
  const nLet = declared.get(nName);
  if (nLet === undefined) return false;
  const nSlot = fieldOf(nLet, "slot") as SemanticSlot;
  if (nSlot.kind !== "value") return false;
  const nType = fieldOf(nSlot, "type") as TypeExpr;
  if (nType.kind !== "primitive" || String(fieldOf(nType, "name")) !== "u256") return false;

  if (!comparesZero(fieldOf(loop, "condition") as SemanticValue, nName, "gt")) return false;
  const conditionOtherwise = fieldOf(condition, "otherwise") as SemanticBlock | null;
  const conditionThen = fieldOf(condition, "then") as SemanticBlock;
  if (conditionOtherwise !== null) return false;
  if ((fieldOf(conditionThen, "releases") as readonly string[]).length > 0) return false;
  const thenEnd = fieldOf(conditionThen, "terminator") as SemanticBlock["terminator"];
  const thenStatements = fieldOf(conditionThen, "statements") as SemanticStatement[];
  if (String(fieldOf(thenEnd, "k")) !== "next" || thenStatements.length !== 1) return false;
  const addSet = thenStatements[0];
  if (addSet === undefined || addSet.k !== "set" || String(fieldOf(addSet, "name")) !== pName) return false;
  const addValue = fieldOf(addSet, "value") as SemanticValue;
  if (addValue.k !== "call") return false;
  const addCall = fieldOf(addValue, "call") as SemanticCall;
  const addArgs = fieldOf(addCall, "args") as readonly SemanticValue[];
  if (addArgs.length !== 2) return false;
  const left = addArgs[0];
  const right = addArgs[1];
  if (left === undefined || right === undefined || left.k !== "local" || right.k !== "local") return false;
  if (String(fieldOf(left, "name")) !== pName || String(fieldOf(right, "name")) !== dName) return false;
  if (!conditionalOnLowBit(fieldOf(condition, "condition") as SemanticValue, nName)) return false;
  if (!typeEquals(fieldOf(addValue, "type") as SemanticType, pType) || !typeEquals(fieldOf(doubleValue, "type") as SemanticType, pType)) return false;

  const doubleCall = fieldOf(doubleValue, "call") as SemanticCall;
  const line = Number(fieldOf(statement, "line"));
  const i64: SemanticType = { kind: "primitive", name: "i64" };

  // The multiples the window names. An even one is the double of half of it and
  // an odd one is the even one before it plus the point itself, so every
  // multiple is built from multiples already written down.
  const multiples: string[] = [];
  for (let index = 0; index < WINDOW_DIGITS; index += 1) multiples[index] = "";
  multiples[1] = dName;
  const tableLets: SemanticStatement[] = [];
  const tableNames: string[] = [];
  for (let digit = 2; digit < WINDOW_DIGITS; digit += 1) {
    const name = freshName(taken, "windowMultiple");
    const value = digit % 2 === 0
      ? callWithArgs(doubleCall, [localValue(multiples[digit / 2] as string, pType)])
      : callWithArgs(addCall, [localValue(multiples[digit - 1] as string, pType), localValue(dName, pType)]);
    multiples[digit] = name;
    tableNames[tableNames.length] = name;
    tableLets[tableLets.length] = { k: "let", slot: { kind: "object", name, mutable: false, type: pType }, value, line };
  }

  const shiftName = freshName(taken, "windowShift");
  const shiftLet: SemanticStatement = {
    k: "let",
    slot: { kind: "value", name: shiftName, mutable: true, type: i64 },
    value: { k: "const", type: i64, text: asText(WINDOW_TOP_SHIFT) },
    line,
  };
  const shift = localValue(shiftName, i64);
  const digitName = freshName(taken, "windowDigit");
  const digit = localValue(digitName, nType);

  const statements: SemanticStatement[] = [];
  for (let doubling = 0; doubling < WINDOW_BITS; doubling += 1) {
    statements[statements.length] = { k: "set", name: pName, op: "=", value: callWithArgs(doubleCall, [localValue(pName, pType)]), line };
  }
  statements[statements.length] = {
    k: "let",
    slot: { kind: "value", name: digitName, mutable: false, type: nType },
    value: {
      k: "arith",
      type: nType,
      op: "and",
      left: { k: "arith", type: nType, op: "shr", left: localValue(nName, nType), right: shift },
      right: { k: "const", type: i64, text: asText(WINDOW_DIGITS - 1) },
    },
    line,
  };
  for (let value = 1; value < WINDOW_DIGITS; value += 1) {
    statements[statements.length] = {
      k: "if",
      condition: {
        k: "compare",
        type: BOOL,
        op: "eq",
        operand: nType,
        left: digit,
        right: { k: "const", type: i64, text: asText(value) },
      },
      then: {
        id: freshName(taken, "windowBlock"),
        releases: [],
        statements: [{
          k: "set",
          name: pName,
          op: "=",
          value: callWithArgs(addCall, [localValue(pName, pType), localValue(multiples[value] as string, pType)]),
          line,
        }],
        terminator: { k: "next" },
      },
      otherwise: null,
      line,
    };
  }
  statements[statements.length] = {
    k: "set",
    name: shiftName,
    op: "=",
    value: { k: "arith", type: i64, op: "sub", left: shift, right: { k: "const", type: i64, text: asText(WINDOW_BITS) } },
    line,
  };

  setFieldOn(body, "statements", statements);
  setFieldOn(body, "releases", []);
  setFieldOn(body, "terminator", { k: "next" });
  setFieldOn(loop, "condition", {
    k: "compare",
    type: BOOL,
    op: "ge",
    operand: i64,
    left: shift,
    right: { k: "const", type: i64, text: "0" },
  });

  // The multiples are the block's own allocations and the loop is the last
  // thing it holds, so they are freed on the way out, innermost declared first.
  const releases: string[] = [];
  for (let index = tableNames.length - 1; index >= 0; index -= 1) releases[releases.length] = tableNames[index];
  for (const one of fieldOf(block, "releases") as readonly string[]) releases[releases.length] = one;
  setFieldOn(block, "releases", releases);
  const nextStatements: SemanticStatement[] = [];
  for (let index = 0; index < at; index += 1) nextStatements[nextStatements.length] = blockStatements[index];
  for (const one of tableLets) nextStatements[nextStatements.length] = one;
  nextStatements[nextStatements.length] = shiftLet;
  for (let index = at; index < blockStatements.length; index += 1) nextStatements[nextStatements.length] = blockStatements[index];
  setFieldOn(block, "statements", nextStatements);
  return true;
}

/** Whether a condition is a name compared with zero, in one direction. */
function comparesZero(value: SemanticValue, name: string, op: "gt" | "ne"): boolean {
  if (value.k !== "compare" || String(fieldOf(value, "op")) !== String(op)) return false;
  const left = fieldOf(value, "left") as SemanticValue;
  const right = fieldOf(value, "right") as SemanticValue;
  if (left.k === "local" && String(fieldOf(left, "name")) === name) return isWrittenZero(right);
  if (right.k === "local" && String(fieldOf(right, "name")) === name) return isWrittenZero(left);
  return false;
}

/** Whether a value is the low bit of a name. */
function isLowBit(one: SemanticValue, name: string): boolean {
  if (one.k !== "arith" || String(fieldOf(one, "op")) !== "and") return false;
  const left = fieldOf(one, "left") as SemanticValue;
  if (left.k !== "local" || String(fieldOf(left, "name")) !== name) return false;
  return isWrittenNumber(fieldOf(one, "right") as SemanticValue, 1);
}

/** Whether a condition is the low bit of a name being set. */
function conditionalOnLowBit(value: SemanticValue, name: string): boolean {
  if (value.k !== "compare" || (String(fieldOf(value, "op")) !== "ne" && String(fieldOf(value, "op")) !== "gt")) return false;
  const left = fieldOf(value, "left") as SemanticValue;
  const right = fieldOf(value, "right") as SemanticValue;
  return (isLowBit(left, name) && isWrittenZero(right)) || (isLowBit(right, name) && isWrittenZero(left));
}

/**
 * Unrolls the loops whose turn is already settled, and drops the ones that never
 * turn.
 *
 * The rules a review proposes here are `hoist-invariant` and nothing else: this
 * is not a rule of the catalogue but a property of the IR, decided the same way
 * every time and asked about no model. A loop whose ends are all written out
 * runs a number of turns the compiler can work out for itself, and a number of
 * turns it knows is a number of turns it does not have to ask about: the count
 * and the compare go, and what is left is the body, several times over.
 *
 * The counter is what makes it safe. A turn that leaves the loop, or that moves
 * the counter itself, is a turn this cannot write twice, and a body either has
 * those or has not — which is the whole of what is decided before anything is
 * rewritten.
 */
function unrollWalk(block: SemanticBlock, taken: Set<string>): boolean {
  let changed = false;
  const next: SemanticStatement[] = [];
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    if (statement.k !== "loop") {
      next[next.length] = statement;
      continue;
    }
    const rewritten = unrollOne(statement, taken);
    if (rewritten === null) {
      next[next.length] = statement;
      continue;
    }
    changed = true;
    for (const one of rewritten) next[next.length] = one;
  }
  setFieldOn(block, "statements", next);
  for (const statement of next) {
    for (const nested of statementBlocksOf(statement)) if (unrollWalk(nested, taken)) changed = true;
  }
  return changed;
}

function unrollCountedLoops(body: Body): boolean {
  // A copy of a body brings names and block ids with it, and neither may be one
  // the function already has, so what they are taken from grows as the walk
  // goes and a later loop cannot mint what an earlier one took.
  const taken = new Set<string>();
  for (const param of fieldOf(body, "params") as readonly { name: string }[]) taken.add(String(fieldOf(param, "name")));
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    taken.add(String(fieldOf(block, "id")));
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") taken.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
  }
  return unrollWalk(entry, taken);
}

/**
 * What a counted loop turns into, or null when it is left as it was written.
 *
 * Nothing here is asked of the loop's body beyond what a turn may and may not
 * do: it may not leave the loop, and it may not move the counter. Everything
 * else — the counter's type, whether it wraps, whether the turns divide evenly
 * — is arithmetic, and it is done in the loop's own type because that is where
 * the counter lives.
 */
function unrollOne(
  statement: Extract<SemanticStatement, { k: "loop" }>,
  taken: Set<string>,
): SemanticStatement[] | null {
  const loop = fieldOf(statement, "loop") as SemanticLoop;
  if (loop.kind !== "counted") return null;
  const loopType = fieldOf(loop, "type") as TypeExpr;
  if (loopType.kind !== "primitive") return null;
  const typeName = String(fieldOf(loopType, "name"));
  if (WIDTH[typeName] === undefined && FLOAT_TYPES[typeName] !== true) return null;
  const name = typeName as NumericName;
  // A whole number of a whole-number type counts in that type's range, because
  // that is where the counter lives: a `u8` counting to ten runs two hundred
  // and eighty-one times, wrapping round, and a count done in the compiler's own
  // numbers would call that one turn. A float counts as a double, which is what
  // the machine adds with.
  const whole = WIDTH[typeName] !== undefined;

  const from = countedNumber(fieldOf(loop, "from") as SemanticValue);
  const to = countedNumber(fieldOf(loop, "to") as SemanticValue);
  const stepValue = fieldOf(loop, "step") as SemanticValue | null;
  const step = stepValue === null ? (fieldOf(loop, "down") === true ? -1 : 1) : countedNumber(stepValue);
  if (from === null || to === null || step === null || step === 0) return null;
  // A counter that does not move toward the bound it counts to is a loop the
  // source wrote, and this pass does not second-guess one.
  if (fieldOf(loop, "down") === true ? step > 0 : step < 0) return null;

  // A turn that leaves the loop cannot be written twice: a `continue` would
  // restart the unrolled loop rather than skip the copy beside it, and a
  // `break` — of this loop or of one inside it — would leave the whole of it.
  for (const block of nestedSemanticBlocks(fieldOf(loop, "body") as SemanticBlock)) {
    if (String(fieldOf(fieldOf(block, "terminator"), "k")) === "jump") return null;
  }
  // A turn that moves the counter cannot be told from the turn beside it, since
  // which number it is on is what the copy is written against.
  if (namesWrittenIn(fieldOf(loop, "body") as SemanticBlock).has(String(fieldOf(loop, "variable")))) return null;


  let turns = 0;
  let counter = from;
  while (fieldOf(loop, "inclusive") === true
    ? (fieldOf(loop, "down") === true ? counter >= to : counter <= to)
    : (fieldOf(loop, "down") === true ? counter > to : counter < to)) {
    counter = whole ? wrapWhole(counter + step, name) : counter + step;
    if (!Number.isSafeInteger(counter)) return null;
    turns += 1;
    if (turns > MAX_COUNTED_TURNS) return null;
  }

  // A loop that never turns is a loop that is not there.
  if (turns === 0) return [];
  // A loop of a few turns is written out whole, and that is the whole of what
  // this does. Writing out every turn takes the counter away altogether: the
  // number a turn is on is a number written out, so the arithmetic over it
  // folds, and what is left is the body with no step, no compare and no branch
  // around it. A loop of three turns over four statements measured eight percent
  // faster that way and the same function with sixty-four turns measured four
  // percent SLOWER when it was unrolled by copies instead, because a copy after
  // the first has to work out its own number off a counter that is still
  // moving. So the count is taken when it is small enough to write down and the
  // loop is left alone when it is not.
  const unrolledBody = fieldOf(loop, "body") as SemanticBlock;
  if (turns > MAX_UNROLLED_TURNS || turns * (fieldOf(unrolledBody, "statements") as readonly SemanticStatement[]).length > MAX_UNROLLED_STATEMENTS) return null;
  return Array.from({ length: turns }, (_one, turn) => ({
    k: "block" as const,
    body: copyOfBody(loop, taken, integerAt(loopType, wrapWhole(from + turn * step, name))),
    line: Number(fieldOf(statement, "line")),
  }));
}

/**
 * One turn of a counted loop, written out.
 *
 * The turn is a block of its own, which is where the names it declares are kept
 * apart: two turns that both declare `sum` are two turns writing the same slot,
 * so every name a turn declares is renamed beside the one it had, and its blocks
 * are renamed for the same reason.
 *
 * `counter` is the number this turn is on. It is not a name read: the turn
 * leaves the loop, and the counter was declared in it, so the one number it
 * held is written into the turn in full.
 */
function copyOfBody(
  loop: Extract<SemanticLoop, { kind: "counted" }>,
  taken: Set<string>,
  counter: SemanticValue,
): SemanticBlock {
  const writes = new Map<string, string>();
  for (const block of nestedSemanticBlocks(loop.body)) {
    for (const name of declaredNames(block)) writes.set(name, freshName(taken, "unrolled"));
  }
  const blocks = new Map<string, string>();
  for (const block of nestedSemanticBlocks(loop.body)) {
    blocks.set(block.id, freshName(taken, "unrolledBlock"));
  }
  const bindings = new Map<string, SemanticValue>([[loop.variable, counter]]);
  return replaceBlockIds(substituteLocals(loop.body, bindings, writes), blocks) as SemanticBlock;
}

/**
 * The values a loop statement carries that do not change between turns.
 *
 * A counted loop's bound and step, a for-of's length, a while's condition: the
 * positions the loop reads on every turn and the body never writes. A counter
 * is not among them — the loop writes it — and neither is anything the body
 * assigns.
 */
function loopInvariants(loop: SemanticLoop): SemanticValue[] {
  const values: SemanticValue[] = [];
  if (loop.kind === "counted") {
    values[values.length] = fieldOf(loop, "to") as SemanticValue;
    const step = fieldOf(loop, "step") as SemanticValue | null;
    if (step !== null) values[values.length] = step;
    return values;
  }
  if (loop.kind === "each") {
    values[values.length] = fieldOf(loop, "length") as SemanticValue;
    return values;
  }
  values[values.length] = fieldOf(loop, "condition") as SemanticValue;
  return values;
}

/** Every name a loop and the blocks inside it write, which an invariant may not read. */
function namesWrittenBy(loop: SemanticLoop): Set<string> {
  const written = namesWrittenIn(fieldOf(loop, "body") as SemanticBlock);
  if (loop.kind === "counted") written.add(String(fieldOf(loop, "variable")));
  else if (loop.kind === "each") {
    written.add(String(fieldOf(loop, "index")));
    written.add(String(fieldOf(loop, "element")));
  }
  return written;
}

/** Every name the statements of a block and the blocks inside it write. */
function collectWritten(block: SemanticBlock, written: Set<string>): void {
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    switch (statement.k) {
      case "set":
      case "step": written.add(String(fieldOf(statement, "name"))); break;
      case "setElement": written.add(String(fieldOf(statement, "buffer"))); break;
      case "fill": written.add(String(fieldOf(statement, "buffer"))); break;
      case "let": written.add(String(fieldOf(fieldOf(statement, "slot"), "name"))); break;
      // A loop written inside the block writes its own counter, and a value
      // that reads one is not the same value on every turn of the loop
      // around it. Without this the counter was invisible to the loop
      // enclosing the one that declared it: hoisting `j === 1` out of an
      // inner loop looked impossible (the inner loop writes `j`) but it was
      // hoisted out of the *outer* one instead, into a block where `j` was
      // never declared.
      case "loop": {
        const inner = fieldOf(statement, "loop") as SemanticLoop;
        if (inner.kind === "counted") written.add(String(fieldOf(inner, "variable")));
        else if (inner.kind === "each") {
          written.add(String(fieldOf(inner, "index")));
          written.add(String(fieldOf(inner, "element")));
        }
        break;
      }
      default: break;
    }
    for (const nested of statementBlocksOf(statement)) collectWritten(nested, written);
  }
}

function namesWrittenIn(block: SemanticBlock): Set<string> {
  const written = new Set<string>();
  collectWritten(block, written);
  return written;
}

/** A value a hoist may not move: one that reads memory or a name that changes. */
function readsMemoryOrChanges(value: SemanticValue, written: ReadonlySet<string>): boolean {
  let unsafe = false;
  walkSemanticValue(value, (one) => {
    if (one.k === "element" || one.k === "loadField" || one.k === "length") unsafe = true;
    if (one.k === "local" && written.has(String(fieldOf(one, "name")))) unsafe = true;
    // A call may read state through a name it is handed, through a module
    // cell, or through memory, and nothing in the IR says it did not: a
    // function with no declared effects still reads the object it is called
    // for. `this.at(",")` in a parser loop is one such call, and lifting it
    // out of the loop read the delimiter once before the first turn and made
    // every comma look like the one that stayed. No call is hoisted.
    if (one.k === "call") unsafe = true;
  });
  return unsafe;
}

/**
 * Binds every value of a loop that is worth a name, and rewrites the loop to
 * read them.
 *
 * A value that is already a bare name is not given another: it is what the
 * loop reads today, and a name for it would cost a slot and save nothing. A
 * value that reads memory, or that reads a name the loop or its body writes, is
 * left alone for the reason `hoist-invariant` leaves it alone — it is not the
 * same value on every turn, or computing it on a turn that did not read it is a
 * read the source never performed.
 *
 * The bindings go immediately above the loop, in the block it is written in, so
 * each name is in scope for the loop and for whatever follows it that read the
 * value the loop read.
 */
function hoistOne(owner: SemanticBlock, at: number, taken: Set<string>): boolean {
  const ownerStatements = fieldOf(owner, "statements") as SemanticStatement[];
  const statement = ownerStatements[at];
  if (statement === undefined || statement.k !== "loop") return false;
  const loop = fieldOf(statement, "loop") as SemanticLoop;
  const written = namesWrittenBy(loop);
  const bindings: SemanticStatement[] = [];
  const reads = new Map<string, SemanticValue>();
  const bind = (value: SemanticValue): void => {
    const key = valueKey(value);
    if (reads.has(key)) return;
    // A name the whole body is asked about, so two bindings written in two
    // different blocks cannot answer to one spelling — which is what made an
    // outer loop's hoisted value read back as the inner loop's.
    const name = freshName(taken, "invariant");
    reads.set(key, { k: "local", type: fieldOf(value, "type") as SemanticType, name });
    bindings[bindings.length] = { k: "let", slot: slotFor(value, name), value, line: Number(fieldOf(statement, "line")) };
  };
  for (const value of loopInvariants(loop)) {
    if (value.k === "local" || value.k === "const") continue;
    if (readsMemoryOrChanges(value, written)) continue;
    bind(value);
  }
  // The body is where the value that costs is. A loop's own bound is read once
  // per turn and is usually a number or a name the loop reads from the frame;
  // what a body computes every turn is an expression over names nothing in the
  // loop writes, and that one is hoisted here rather than waiting for a model
  // to propose it at a site.
  //
  // Once per turn is enough, and is the case the rule a review proposes cannot
  // reach: `hoist-invariant` binds a value computed MORE THAN ONCE, which is
  // the wrong end of it. A body that computes `n * 2` on every turn of a
  // hundred-turn loop computes it ninety-nine times more than it needs to.
  for (const value of hoistableIn(fieldOf(loop, "body") as SemanticBlock, written)) bind(value);
  if (bindings.length === 0) return false;
  const next: SemanticStatement[] = [];
  for (let index = 0; index < at; index += 1) next[next.length] = ownerStatements[index];
  for (const one of bindings) next[next.length] = one;
  next[next.length] = { k: "loop", loop: replaceValues(loop, reads) as SemanticLoop, line: Number(fieldOf(statement, "line")) };
  for (let index = at + 1; index < ownerStatements.length; index += 1) next[next.length] = ownerStatements[index];
  setFieldOn(owner, "statements", next);
  return true;
}

/**
 * Every value a block computes that is worth computing once above it, once for
 * however many turns run.
 *
 * Every block of it is read, itself included, and a value is in the answer once
 * for anywhere it appears: a body that computes the same value twice is the
 * case the rule a review proposes is for, and one that computes it once is the
 * case the rule cannot reach and costs the most.
 */
function hoistableIn(block: SemanticBlock, written: ReadonlySet<string>): SemanticValue[] {
  const roots: SemanticValue[] = [];
  for (const nested of nestedSemanticBlocks(block)) roots.push(...rootsOf(nested));
  const seen = new Set<string>();
  const hoistable: SemanticValue[] = [];
  for (const value of candidates(roots, written)) {
    const key = valueKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    hoistable.push(value);
  }
  // A read of an element of a buffer the loop never writes, at an index the
  // loop never changes, is the same value on every turn: hoisting it reads the
  // buffer once above the loop instead of once per turn. `candidates` refuses
  // every element read because `isSafeToCompute` holds all memory reads too
  // conservative to bind in general, but a loop-invariant element read is sound
  // to hoist here — neither the buffer nor the index is written by the loop, so
  // every turn would read the very same element.
  for (const root of roots) {
    walkSemanticValue(root, (value) => {
      if (value.k !== "element") return;
      if (!isElementReadLoopInvariant(value, written)) return;
      const key = valueKey(value);
      if (seen.has(key)) return;
      seen.add(key);
      hoistable.push(value);
    });
  }
  return hoistable;
}

/**
 * Whether one element read names the same value on every turn of a loop: the
 * buffer it reads is one the loop never writes, and the index it reads at is
 * one the loop never changes.
 */
function isElementReadLoopInvariant(
  value: SemanticValue & { k: "element" },
  written: ReadonlySet<string>,
): boolean {
  if (value.of.k !== "local" || written.has(value.of.name)) return false;
  let dependent = false;
  walkSemanticValue(value.index, (one) => {
    if (one.k === "local" && written.has(one.name)) dependent = true;
  });
  return !dependent;
}

function repeatedAmong(roots: readonly SemanticValue[], written: ReadonlySet<string>): SemanticValue[] {
  const counts = new Map<string, number>();
  for (const value of candidates(roots, written)) {
    counts.set(valueKey(value), (counts.get(valueKey(value)) ?? 0) + 1);
  }
  const all = candidates(roots, written);
  return all.filter((value) => (counts.get(valueKey(value)) ?? 0) > 1);
}

/**
 * Every value a set of roots computes that could be bound to a name: one that
 * is computed rather than read, none of it calls, none of it reads a name the
 * region writes, and it can be computed wherever it is moved to.
 *
 * The three tests are the ones `hoist-invariant` and `common-subexpression`
 * hold a proposal to, so a value this binds and a value a rule binds are the
 * same value. A name and a number are excluded because binding one is a slot
 * and a store where reading it was already one instruction.
 */
function candidates(roots: readonly SemanticValue[], written: ReadonlySet<string>): SemanticValue[] {
  const found: SemanticValue[] = [];
  for (const root of roots) {
    walkSemanticValue(root, (value) => {
      if (value.k === "local" || value.k === "const") return;
      if (!isBindable(value) || hasCall(value) || !isSafeToCompute(value)) return;
      let readsWritten = false;
      walkSemanticValue(value, (one) => {
        if (one.k === "local" && written.has(one.name)) readsWritten = true;
      });
      if (readsWritten) return;
      found.push(value);
    });
  }
  return found;
}

/** Every value a block computes in its own right, without its nested blocks. */
function rootsOf(block: SemanticBlock): SemanticValue[] {
  const roots: SemanticValue[] = [];
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    switch (statement.k) {
      case "let":
      case "set":
      case "printText":
      case "printNumber":
      case "retain":
      case "storeField":
        roots[roots.length] = fieldOf(statement, "value") as SemanticValue;
        break;
      case "setElement":
        roots[roots.length] = fieldOf(statement, "index") as SemanticValue;
        roots[roots.length] = fieldOf(statement, "value") as SemanticValue;
        break;
      case "fill":
        roots[roots.length] = fieldOf(statement, "value") as SemanticValue;
        break;
      case "if":
        roots[roots.length] = fieldOf(statement, "condition") as SemanticValue;
        break;
      case "raise":
        roots[roots.length] = fieldOf(statement, "message") as SemanticValue;
        break;
      case "call": {
        const call = fieldOf(statement, "call") as SemanticCall;
        roots[roots.length] = { k: "call", type: fieldOf(call, "returns") as SemanticType, call };
        break;
      }
      case "loop": {
        const loop = fieldOf(statement, "loop") as SemanticLoop;
        if (loop.kind === "counted") {
          roots[roots.length] = fieldOf(loop, "from") as SemanticValue;
          roots[roots.length] = fieldOf(loop, "to") as SemanticValue;
          const step = fieldOf(loop, "step") as SemanticValue | null;
          if (step !== null) roots[roots.length] = step;
        } else if (loop.kind === "each") roots[roots.length] = fieldOf(loop, "length") as SemanticValue;
        else roots[roots.length] = fieldOf(loop, "condition") as SemanticValue;
        break;
      }
      default: break;
    }
  }
  const end = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  if (String(fieldOf(end, "k")) === "return" && fieldOf(end, "value") !== null) roots[roots.length] = fieldOf(end, "value") as SemanticValue;
  return roots;
}

/**
 * Commoning every value a block computes more than once, at the top of that
 * block.
 *
 * This is the rewrite a review can only propose at a site it names, so it
 * happens only when a model happens to name the right block. The values are the
 * ones `common-subexpression` holds a proposal to, so what this binds and what
 * that binds are the same values: computed rather than read, nothing in them
 * calls, and computable wherever they are moved to — which is what makes
 * computing one on a turn that did not read it the same program.
 *
 * The bindings go at the top of the block, which is above every statement that
 * reads one of them and below every statement that writes a name one of them
 * reads, so each is computed once and is the same value everywhere it is used.
 */
function commonWalk(block: SemanticBlock, taken: Set<string>): boolean {
  let changed = false;
  if (commonOne(block, taken)) changed = true;
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    for (const nested of statementBlocksOf(statement)) if (commonWalk(nested, taken)) changed = true;
  }
  return changed;
}

function commonWithin(body: Body): boolean {
  // The same rule the hoister is held to: a name the whole body is asked about,
  // so two bindings written in two rounds — or in two different blocks — cannot
  // answer to one spelling. Counting out of the block and the order gave a body
  // two bindings both called `commonentry_1`, one for `x * 2` and one for `x / 2`,
  // and every read after the second was the first's value with the second's
  // name on it.
  const taken = new Set<string>();
  for (const param of fieldOf(body, "params") as readonly { name: string }[]) taken.add(String(fieldOf(param, "name")));
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") taken.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
  }
  return commonWalk(entry, taken);
}

function commonOne(block: SemanticBlock, taken: Set<string>): boolean {
  const repeated = repeatedAmong(rootsOf(block), namesWrittenHere(block));
  if (repeated.length === 0) return false;
  const statements = fieldOf(block, "statements") as SemanticStatement[];
  const first = statements[0];
  const line = first === undefined ? 0 : Number(fieldOf(first, "line"));
  const reads = new Map<string, SemanticValue>();
  const bindings: SemanticStatement[] = [];
  for (const value of repeated) {
    const name = freshName(taken, "common");
    reads.set(valueKey(value), { k: "local", type: fieldOf(value, "type") as SemanticType, name });
    bindings[bindings.length] = { k: "let", slot: slotFor(value, name), value, line };
  }
  const replaced: SemanticStatement[] = [];
  for (const statement of statements) replaced[replaced.length] = replaceValues(statement, reads) as SemanticStatement;
  const end = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  if (String(fieldOf(end, "k")) === "return" && fieldOf(end, "value") !== null) {
    setFieldOn(block, "terminator", { k: "return", value: replaceValues(fieldOf(end, "value") as SemanticValue, reads) });
  }
  const next: SemanticStatement[] = [];
  for (const one of bindings) next[next.length] = one;
  for (const one of replaced) next[next.length] = one;
  setFieldOn(block, "statements", next);
  return true;
}

/**
 * Every name a block's statements write, nested blocks included.
 *
 * The bindings go at the top of the block and the reads they replace are
 * rewritten inside the nested blocks as well, so a name a nested block writes is
 * a name a binding above it may not read: a value computed once above a nested
 * block and once below it is two numbers if the block writes something the
 * value reads, and binding it at the top makes the lower one the upper one.
 */
function namesWrittenHere(block: SemanticBlock): Set<string> {
  const written = new Set<string>();
  for (const nested of nestedSemanticBlocks(block)) {
    for (const statement of fieldOf(nested, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "set" || statement.k === "step") written.add(String(fieldOf(statement, "name")));
      if (statement.k === "setElement" || statement.k === "fill") written.add(String(fieldOf(statement, "buffer")));
      if (statement.k === "storeField") {
        walkSemanticValue(fieldOf(statement, "object") as SemanticValue, (part) => {
          if (part.k === "local") written.add(String(fieldOf(part, "name")));
        });
      }
      if (statement.k === "let") written.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
  }
  return written;
}
/**
 * Replaces every read of a name whose value is another name with a read of
 * that one, and drops the binding.
 *
 * A copy of a name is a slot, a store and a load on every read, for a name the
 * program already has. It is the same program only where nothing writes the
 * name it copies between the binding and the reads: a program that counts a
 * name down and reads the copy afterwards is reading the number it started
 * with, not the one the counter holds now. Nothing writing that name anywhere
 * in the function is the test that says so without having to place every read
 * against every write.
 *
 * A name reached through a buffer is not one of those reads either way. An
 * element is written into a buffer the statement names as a bare string, so a
 * substitution over values cannot reach it: propagating a copy of a name that
 * is written or read that way would drop the binding and leave the element
 * write naming a name the function does not have. Such a name is therefore
 * both written and unreachable here, and the copy is left alone.
 */
type CopyCandidate = { name: string; source: string; type: SemanticType; block: string };
/** A copy that is in scope, and the value a read of its name becomes. */
type CopyBinding = { type: SemanticType; replacement: SemanticValue };

function propagateCopies(body: Body): boolean {
  const writes = new Set<string>();
  const buffers = new Set<string>();
  const captured = capturedNames(body);
  const candidates: CopyCandidate[] = [];
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "set" || statement.k === "step") writes.add(String(fieldOf(statement, "name")));
      if (statement.k === "setElement" || statement.k === "fill") {
        writes.add(String(fieldOf(statement, "buffer")));
        buffers.add(String(fieldOf(statement, "buffer")));
      }
      if (statement.k === "let") {
        const value = fieldOf(statement, "value") as SemanticValue;
        if (value.k === "local") {
          const copyType = slotType(fieldOf(statement, "slot") as SemanticSlot);
          const sourceType = localTypeOf(body, String(fieldOf(value, "name")));
          // A copy whose slot changes the value's type can carry a conversion:
          // a shaped reference read as ref<any> becomes a runtime handle, not
          // the source pointer under a new name. Keep that binding so the
          // backend writes the conversion at the declaration the IR states.
          if (!typeEquals(copyType, sourceType)) continue;
          candidates[candidates.length] = { name: String(fieldOf(fieldOf(statement, "slot"), "name")), source: String(fieldOf(value, "name")), type: copyType, block: String(fieldOf(block, "id")) };
        }
      }
    }
  }
  const copied: CopyCandidate[] = [];
  for (const copy of candidates) {
    if (writes.has(copy.source) || writes.has(copy.name)) continue;
    if (buffers.has(copy.source) || buffers.has(copy.name)) continue;
    // A name a function reference captures is handed to that function by
    // name, and the copy would leave the name the function is given with
    // nothing behind it.
    if (captured.has(copy.name)) continue;
    copied[copied.length] = copy;
  }
  if (copied.length === 0) return false;
  // The binding a name is read as is decided by the block it is declared in:
  // two branches may each declare `let held = ...` over a different value, and
  // a name is neither the other branch's binding nor an enclosing block's. The
  // walk carries the bindings in scope, copies them into each nested block, and
  // adds one as it passes the declaration it drops, so a read above the
  // declaration still names what the source said and a sibling block starts
  // from what its parent had.
  //
  // A declaration is found by the block it was written in and the name it
  // binds, not by the statement object: rewriting the statement that holds the
  // block builds a new one, so the object a declaration was collected as is
  // not the object the walk is handed.
  const dropped = new Map<string, CopyCandidate>();
  const declarationKey = (block: string, name: string): string => `${block}\u0000${name}`;
  for (const copy of copied) dropped.set(declarationKey(copy.block, copy.name), copy);
  const walk = (block: SemanticBlock, inheritedReads: Map<string, SemanticValue>, inheritedCopies: Map<string, CopyBinding>): void => {
    const blockId = String(fieldOf(block, "id"));
    // Keyed by the read of the copy rather than by the read it becomes, because
    // that is the node `replaceValues` finds. A copy of a copy — `let b = a;
    // let c = b` — is a chain, and the read of `c` becomes a read of `b`, which
    // is a name this pass is dropping. A value that has already been replaced is
    // not looked at again, so the read of `b` inside the value `c` was replaced
    // by would survive it and be left naming nothing. Each copy is therefore
    // resolved against the copies in scope before it, which is every name its
    // value can read: a value reads what is declared above it, and every copy
    // above it has been resolved already.
    const reads = new Map(inheritedReads);
    const copies = new Map(inheritedCopies);
    const next: SemanticStatement[] = [];
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      const copy = statement.k === "let" ? dropped.get(declarationKey(blockId, String(fieldOf(fieldOf(statement, "slot"), "name")))) : undefined;
      if (copy !== undefined) {
        const source = { k: "local", type: copy.type, name: copy.source } as SemanticValue;
        const replacement = replaceValues(source, reads) as SemanticValue;
        reads.set(valueKey({ k: "local", type: copy.type, name: copy.name }), replacement);
        copies.set(copy.name, { type: copy.type, replacement });
        continue;
      }
      // A name this block declares is this block's own: a copy an enclosing
      // block declared under the same spelling is a different binding, and its
      // replacement is not what a read here names.
      if (statement.k === "let") {
        const name = String(fieldOf(fieldOf(statement, "slot"), "name"));
        const shadowed = copies.get(name);
        if (shadowed !== undefined) {
          copies.delete(name);
          reads.delete(valueKey({ k: "local", type: shadowed.type, name }));
        }
      }
      const replaced = replaceValues(statement, reads) as SemanticStatement;
      // A name a loop walks is written as a bare string rather than as a value,
      // so replacing the values of the statement does not reach it: the buffer
      // is named from the bindings in scope here.
      if (replaced.k === "loop") {
        const loop = fieldOf(replaced, "loop") as SemanticLoop;
        if (loop.kind === "each") {
          const binding = copies.get(String(fieldOf(loop, "of")));
          const replacement = binding === undefined ? undefined : binding.replacement;
          if (replacement !== undefined && String(fieldOf(replacement, "k")) === "local") {
            setFieldOn(loop, "of", String(fieldOf(replacement, "name")));
          }
        }
      }
      next[next.length] = replaced;
      // A nested block starts from the bindings this statement was read with,
      // not from the ones a later statement of this block declares.
      for (const nested of statementBlocksOf(replaced)) walk(nested, reads, copies);
    }
    setFieldOn(block, "statements", next);
    const end = fieldOf(block, "terminator") as SemanticBlock["terminator"];
    if (String(fieldOf(end, "k")) === "return" && fieldOf(end, "value") !== null) {
      setFieldOn(block, "terminator", { k: "return", value: replaceValues(fieldOf(end, "value") as SemanticValue, reads) });
    }
    const releases: string[] = [];
    for (const name of fieldOf(block, "releases") as readonly string[]) if (!copies.has(name)) releases[releases.length] = name;
    setFieldOn(block, "releases", releases);
  };
  walk(entry, new Map(), new Map());
  return true;
}

/** The type a name is read as, which is the type its own binding declares. */
function localTypeOf(body: Body, name: string): SemanticType {
  for (const parameter of fieldOf(body, "params") as readonly SemanticSlot[]) {
    if (String(fieldOf(parameter, "name")) === name) return slotType(parameter);
  }
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") {
        const slot = fieldOf(statement, "slot") as SemanticSlot;
        if (String(fieldOf(slot, "name")) === name) return slotType(slot);
      }
      if (statement.k === "loop") {
        const loop = fieldOf(statement, "loop") as SemanticLoop;
        if (loop.kind === "counted" && String(fieldOf(loop, "variable")) === name) return fieldOf(loop, "type") as SemanticType;
        if (loop.kind === "each" && String(fieldOf(loop, "element")) === name) return fieldOf(loop, "elementType") as SemanticType;
      }
    }
  }
  return { kind: "primitive", name: "bool" };
}

/**
 * Puts the value of a binding into the one place that reads it, and drops the
 * binding.
 *
 * A name read once is a slot, a store and a load wrapped around a value that
 * had somewhere to go all along. The machine pools those, so what goes is the
 * store and the load rather than the slot, which is one instruction each — and
 * in a loop body that is one each on every turn. It is the shape
 * `let tree = createTree(depth)` followed by one use of `tree` is, which is
 * what a program written as `sum += checksum(createTree(depth))` becomes by the
 * time it reaches here.
 *
 * Three things bound where the read may be, and all three are about it being
 * this turn's read rather than another:
 *
 * - It is in the same block. A read inside an arm or a loop is a read on a turn
 *   the binding may not run on, or more than once, and moving the value there
 *   computes it on turns the source never did.
 * - Nothing between writes a name the value reads. A program that computes a
 *   value, counts its own input down and then reads the value is reading the
 *   number the value was made from.
 * - The value is safe to compute wherever it is moved to, so no statement in
 *   between can fault and the move cannot put a fault where the program had
 *   none. That is `isSafeToCompute`, the same test `hoist-invariant` and
 *   `common-subexpression` hold a proposal to.
 *
 * A name that is written again is not a binding at all and is left to
 * `propagateCopies`, which reads the copies out rather than the values.
 */
function inlineSingleUses(body: Body): boolean {
  const reads = new Map<string, number>();
  const captured = capturedNames(body);
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    valuesOf(block, (one) => {
      for (const name of namesOfNode(one)) reads.set(name, (reads.get(name) ?? 0) + 1);
    });
    // A name a buffer write names is read by that write, and a binding dropped
    // while the write stands leaves the write naming a name the block does not
    // have. The buffer is a bare string, so no walk of the values reaches it.
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "setElement" || statement.k === "fill") {
        const buffer = String(fieldOf(statement, "buffer"));
        reads.set(buffer, (reads.get(buffer) ?? 0) + 1);
      }
    }
  }
  let changed = false;
  for (const block of nestedSemanticBlocks(entry)) {
    const keep: SemanticStatement[] = [];
    const replacements = new Map<string, SemanticValue>();
    const blockStatements = fieldOf(block, "statements") as readonly SemanticStatement[];
    for (let at = 0; at < blockStatements.length; at += 1) {
      const statement = blockStatements[at];
      const name =
        statement !== undefined && statement.k === "let"
          ? singleUseBinding(statement, at, block, reads, captured)
          : null;
      if (statement === undefined || name === null || statement.k !== "let") {
        if (statement !== undefined) keep[keep.length] = statement;
        continue;
      }
      // The same chain as `propagateCopies` meets here: `let v1 = v0 + 1` in a
      // block of them has each value read the name the binding before it
      // replaces. A replaced value is not looked at again, so that read would
      // outlive the binding it names. Resolving the value against the bindings
      // recorded before it closes the chain before anything is replaced, and a
      // value only reads what is declared above it, so those are all of them.
      const slot = fieldOf(statement, "slot") as SemanticSlot;
      replacements.set(
        valueKey({ k: "local", type: slotType(slot), name }),
        replaceValues(fieldOf(statement, "value") as SemanticValue, replacements),
      );
      changed = true;
    }
    if (replacements.size === 0) continue;
    const replaced: SemanticStatement[] = [];
    for (const statement of keep) replaced[replaced.length] = replaceValues(statement, replacements) as SemanticStatement;
    setFieldOn(block, "statements", replaced);
    const end = fieldOf(block, "terminator") as SemanticBlock["terminator"];
    if (String(fieldOf(end, "k")) === "return" && fieldOf(end, "value") !== null) {
      setFieldOn(block, "terminator", { k: "return", value: replaceValues(fieldOf(end, "value") as SemanticValue, replacements) });
    }
  }
  return changed;
}

/**
 * Whether a statement binds a name that is read exactly once, that nothing
 * writes between the binding and that read, and whose value is safe to compute
 * where the read is.
 *
 * The test walks forward from the statement rather than counting reads alone:
 * one read says the name is read once, and walking says the read is on this
 * turn and nothing has changed under it.
 */
function singleUseBinding(
  statement: SemanticStatement,
  at: number,
  block: SemanticBlock,
  reads: ReadonlyMap<string, number>,
  captured: ReadonlySet<string>,
): string | null {
  if (statement.k !== "let") return null;
  const boundValue = fieldOf(statement, "value") as SemanticValue;
  if (boundValue.k === "local") return null;
  const slot = fieldOf(statement, "slot") as SemanticSlot;
  const name = String(fieldOf(slot, "name"));
  // A name a function reference captures is handed to that function by name,
  // and the function is handed the name and not the value: writing the value
  // out of the body leaves the function with a name nothing holds.
  if (captured.has(name)) return null;
  if (reads.get(name) !== 1) return null;
  if ((fieldOf(block, "releases") as readonly string[]).includes(name)) return null;
  if (!isSafeToCompute(boundValue)) return null;
  // The read is of the binding's own type. A slot declared at one width and
  // bound to a value of another is a conversion the source asked for, and
  // putting the value where the name was would drop it.
  if (typeLabel(fieldOf(boundValue, "type") as SemanticType) !== typeLabel(slotType(slot))) return null;
  // Two sets of names, and both have to be clear of everything in between: the
  // ones the value is made of, which a write would change under it, and the name
  // the binding itself, which `set s += 1` writes while reading nothing. A
  // compound assignment is the one that catches the second — the value it
  // carries is the right-hand side, and the name on the left is nowhere in it.
  const clobbered = new Set<string>();
  walkSemanticValue(boundValue, (one) => {
    if (one.k === "local") clobbered.add(String(fieldOf(one, "name")));
  });
  clobbered.add(name);
  // Every statement after the binding is scanned for the one read, and the scan
  // stops at anything that leaves the block: a loop, an arm or a raise is a turn
  // this statement's value may not survive to.
  const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
  for (let after = at + 1; after < statements.length; after += 1) {
    const next = statements[after];
    if (next === undefined) return null;
    if (next.k === "loop" || next.k === "if" || next.k === "block" || next.k === "raise") return null;
    if (writesAnyOf(next, clobbered)) return null;
    if (readsNameInStatement(next, name)) return movableInto(next, name);
    continue;
  }
  const end = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  const returned = String(fieldOf(end, "k")) === "return" ? fieldOf(end, "value") as SemanticValue | null : null;
  if (returned === null || !readsName(returned, name)) return null;
  let underTest = false;
  walkSemanticValue(returned, (one) => {
    if (one.k !== "logical" && one.k !== "coalesce") return;
    if (readsName(fieldOf(one, "left") as SemanticValue, name)) underTest = true;
  });
  return underTest ? null : name;
}

/**
 * The name, when the values it is read in are written down once each.
 *
 * The arm a `&&`, a `||` or a `??` decides on is written as the test and again
 * as the value that answers when the test says so, so a value moved into it is
 * computed twice — which `evaluatedOnceProblems` refuses, and which the
 * resolver hoists a call out of for exactly that reason. Every other position
 * is written once, so everywhere else the move is the same program.
 */
function movableInto(statement: SemanticStatement, name: string): string | null {
  for (const value of statementValues(statement)) {
    let underTest = false;
    walkSemanticValue(value, (one) => {
      if (one.k !== "logical" && one.k !== "coalesce") return;
      if (readsName(fieldOf(one, "left") as SemanticValue, name)) underTest = true;
    });
    if (underTest) return null;
  }
  return name;
}

/** Whether a statement assigns any of a set of names. */
function writesAnyOf(statement: SemanticStatement, names: ReadonlySet<string>): boolean {
  let writes = false;
  if ((statement.k === "set" || statement.k === "step") && names.has(String(fieldOf(statement, "name")))) writes = true;
  if (statement.k === "setElement" && names.has(String(fieldOf(statement, "buffer")))) writes = true;
  if (statement.k === "let" && names.has(String(fieldOf(fieldOf(statement, "slot"), "name")))) writes = true;
  // A field write changes the field of the object it names, so every value that
  // reads a field of that object — or the object itself — is stale afterwards.
  // The object may be a name or a chain of fields read from one, and every local
  // the chain reaches is one the write changes.
  if (statement.k === "storeField") {
    walkSemanticValue(fieldOf(statement, "object") as SemanticValue, (one) => {
      if (one.k === "local" && names.has(String(fieldOf(one, "name")))) writes = true;
    });
  }
  return writes;
}

/** Whether a statement reads a name, anywhere in the values it computes. */
function readsNameInStatement(statement: SemanticStatement, name: string): boolean {
  for (const value of statementValues(statement)) if (readsName(value, name)) return true;
  return false;
}

/** Whether a value reads a name. */
function readsName(value: SemanticValue, name: string): boolean {
  let found = false;
  walkSemanticValue(value, (one) => {
    if (one.k === "local" && String(fieldOf(one, "name")) === name) found = true;
  });
  return found;
}

/**
 * Drops a write nothing reads afterwards.
 *
 * A `set` of a name no other statement of the function reads is a value nothing
 * ever saw, and on every target it is a slot, a store and the arithmetic that
 * produced it. One that writes something a call makes is left alone: running
 * the call is what the statement is for when nothing reads what it wrote.
 */
function dropDeadWrites(body: Body): boolean {
  const reads = new Map<string, number>();
  const shared = sharedNames(body);
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    valuesOf(block, (value) => {
      walkSemanticValue(value, (one) => {
        for (const name of namesOfNode(one)) reads.set(name, (reads.get(name) ?? 0) + 1);
      });
    });
  }
  let changed = false;
  for (const block of nestedSemanticBlocks(entry)) {
    const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
    const releases = fieldOf(block, "releases") as readonly string[];
    const keep: SemanticStatement[] = [];
    for (const statement of statements) {
      if (statement.k !== "set" || String(fieldOf(statement, "op")) !== "=") {
        keep[keep.length] = statement;
        continue;
      }
      const name = String(fieldOf(statement, "name"));
      if (releases.includes(name)) {
        keep[keep.length] = statement;
        continue;
      }
      // A write to a string the caller holds is a write the caller sees, and
      // what reads it is in the caller's body and not in this one.
      if (shared.has(name)) {
        keep[keep.length] = statement;
        continue;
      }
      if ((reads.get(name) ?? 0) > 0) {
        keep[keep.length] = statement;
        continue;
      }
      let calls = false;
      walkSemanticValue(fieldOf(statement, "value") as SemanticValue, (one) => {
        if (one.k === "call") calls = true;
      });
      if (calls) keep[keep.length] = statement;
    }
    if (keep.length !== statements.length) {
      setFieldOn(block, "statements", keep);
      changed = true;
    }
  }
  return changed;
}

/**
 * Drops a write to a name that is written again before anything reads it.
 *
 * `dropDeadWrites` above takes a write nothing reads anywhere. This takes the
 * other half: a write that something does read, but not between this write and
 * the next one. `set s = 1; set s = 2;` leaves `s` holding 2 either way, and the
 * first store is a slot, a value and a store on every target for nothing.
 *
 * The walk is backwards within one block, because that is the only place the
 * question can be answered. A block has its own scope, so within it a name's
 * only writers are the statements of that block and its only readers are the
 * values of those statements and the block's terminator.
 *
 * A block is not an island, though, and that is what this walk has to carry: a
 * block that ends by falling through continues into the block around it, so
 * the names that are live after the statement the block sits inside are live
 * inside it too, and whatever it leaves live is live after that statement. A
 * loop body counted on its own starts from nothing and concludes that a store
 * at the end of it is one nothing ever saw, which deletes the store and every
 * binding the store read.
 *
 * A write whose value calls something is kept whatever the census says, because
 * the statement is then also the reason the call runs.
 */

/**
 * Every name a block reads, the blocks inside it included.
 *
 * This is what a loop body needs and a plain block does not. A body that ends
 * by writing a name it read at the top has not ended that name's life: the
 * turn after this one reads it again, so the name is live where the body ends.
 * Counted on its own the body says otherwise, and a walk that believes it
 * deletes a store the next turn was going to read — which is how a program that
 * shifts a number down a limb at a time came to shift the number it started
 * with once, and then stop.
 */
function namesReadWalk(one: SemanticBlock, read: Set<string>): void {
  valuesOf(one, (value) => {
    walkSemanticValue(value, (part) => {
      for (const name of namesOfNode(part)) read.add(name);
    });
  });
  for (const statement of fieldOf(one, "statements") as readonly SemanticStatement[]) {
    for (const nested of statementBlocksOf(statement)) namesReadWalk(nested, read);
  }
}

function namesReadIn(block: SemanticBlock): Set<string> {
  const read = new Set<string>();
  namesReadWalk(block, read);
  return read;
}

/** Whether a value reads the name it is being asked about. */
function readsLocal(value: SemanticValue, name: string): boolean {
  let found = false;
  walkSemanticValue(value, (one) => {
    if (one.k === "local" && one.name === name) found = true;
  });
  return found;
}
function noteReadNames(after: Set<string>, value: SemanticValue | null): void {
  if (value === null) return;
  walkSemanticValue(value, (one) => {
    for (const name of namesOfNode(one)) after.add(name);
  });
}

interface OverwriteState {
  changed: boolean;
  shared: ReadonlySet<string>;
  walked: Set<SemanticBlock>;
}

function overwriteWalk(block: SemanticBlock, liveAfter: ReadonlySet<string>, state: OverwriteState): Set<string> {
  const after = new Set(liveAfter);
  const blockEnd = fieldOf(block, "terminator") as SemanticBlock["terminator"];
  noteReadNames(after, String(fieldOf(blockEnd, "k")) === "return" ? fieldOf(blockEnd, "value") as SemanticValue | null : null);
  const kept: SemanticStatement[] = [];
  const blockStatements = fieldOf(block, "statements") as readonly SemanticStatement[];
  for (let at = blockStatements.length - 1; at >= 0; at -= 1) {
    const statement = blockStatements[at];
    if (statement === undefined) continue;
    // The census has to see inside a statement as well as at its own value: a
    // name an `if` arm reads is read on a turn this statement may not run on,
    // and a name a loop body assigns is not assigned on this path either.
    // The block is walked as well as counted, because what it leaves live
    // flows out of it when the block ends by falling through.
    for (const nested of blocksInside(statement)) {
      if (state.walked.has(nested)) continue;
      state.walked.add(nested);
      // What the loop reads on every turn is read inside the body as well,
      // so the names that read walks over are live there: a body that writes
      // the loop's own bound has written something the next turn reads, and
      // a walk that does not know that concludes the write was one nothing
      // ever saw.
      const seeded = new Set(after);
      if (statement.k === "loop") {
        const loop = fieldOf(statement, "loop") as SemanticLoop;
        for (const value of loopInvariants(loop)) noteReadNames(seeded, value);
        // The body is read again on the next turn, so what it reads is live
        // where it ends: a name a turn reads at the top and writes at the
        // bottom is carried, not left behind.
        for (const name of namesReadIn(nested)) seeded.add(name);
      }
      const leaving = overwriteWalk(nested, seeded, state);
      // A block that ends by falling through continues into what follows the
      // statement it sits inside, so whatever it leaves live is live there.
      const nestedEnd = fieldOf(nested, "terminator") as SemanticBlock["terminator"];
      if (String(fieldOf(nestedEnd, "k")) === "next") {
        for (const name of leaving) after.add(name);
      }
    }
    // Every name this statement reads is read here, so it is live for
    // whatever comes before it: `s = s + x` reads the very name it writes,
    // and a name only a later print reads is read by that print.
    for (const value of statementValues(statement)) noteReadNames(after, value);
    // Only an assignment that reads nothing is a candidate. A compound one
    // reads the name it writes — `s += x` is `s = s + x` — so the name is live
    // whatever the census says, and so is one whose value names it.
    const writesItself =
      statement.k === "set" && readsLocal(fieldOf(statement, "value") as SemanticValue, String(fieldOf(statement, "name")));
    const name = String(fieldOf(statement, "name"));
    const releases = fieldOf(block, "releases") as readonly string[];
    if (
      statement.k === "set" &&
      String(fieldOf(statement, "op")) === "=" &&
      !writesItself &&
      !after.has(name) &&
      !releases.includes(name) &&
      // A write to a string the caller holds is a write the caller sees, and
      // the caller reads it after this body has ended.
      !state.shared.has(name) &&
      !carriesAValue(statement)
    ) {
      setFieldOn(state, "changed", true);
      continue;
    }
    // An assignment that reads nothing ends the life of whatever the name held
    // before it, so the name leaves the census rather than joining it: what
    // comes earlier is holding a value nothing can reach any more. One that
    // reads the name, a compound one and a step all read what they write, so
    // those leave it live for whatever comes before.
    if (statement.k === "set") {
      if (String(fieldOf(statement, "op")) === "=" && !writesItself) after.delete(name);
      else after.add(name);
    } else if (statement.k === "step") {
      after.add(name);
    } else if (statement.k === "setElement") {
      after.add(String(fieldOf(statement, "buffer")));
    } else if (statement.k === "let") {
      after.add(String(fieldOf(fieldOf(statement, "slot"), "name")));
    }
    kept[kept.length] = statement;
  }
  const reversed: SemanticStatement[] = [];
  for (let at = kept.length - 1; at >= 0; at -= 1) reversed[reversed.length] = kept[at];
  setFieldOn(block, "statements", reversed);
  // A block that ends by returning or by jumping for another one hands back
  // nothing: whatever was live where it left is the other block's business.
  return String(fieldOf(blockEnd, "k")) === "next" ? after : new Set<string>();
}

function dropOverwrittenStores(body: Body): boolean {
  const state: OverwriteState = { changed: false, shared: sharedNames(body), walked: new Set() };
  overwriteWalk(fieldOf(body, "entry") as SemanticBlock, new Set<string>(), state);
  return state.changed;
}

/**
 * Every block a statement has a body of, which is where it reads and writes
 * besides in its own values. Both arms of an `if` are returned: a name one of
 * them reads is read on a turn the statement may not take, and a name one of
 * them writes is not written on the path that skipped it.
 */
function blocksInside(statement: SemanticStatement): SemanticBlock[] {
  if (statement.k === "loop" || statement.k === "block") return [statementBlocksOf(statement)[0] as SemanticBlock];
  if (statement.k === "if") {
    const thenBlock = fieldOf(statement, "then") as SemanticBlock;
    const otherwise = fieldOf(statement, "otherwise") as SemanticBlock | null;
    return otherwise === null ? [thenBlock] : [thenBlock, otherwise];
  }
  return [];
}

/** Whether a statement's value is a call, which is the reason the statement is there at all. */
function carriesAValue(statement: SemanticStatement & { value: SemanticValue }): boolean {
  let calls = false;
  walkSemanticValue(fieldOf(statement, "value") as SemanticValue, (one) => {
    if (one.k === "call") calls = true;
  });
  return calls;
}

/**
 * Drops a name written as itself.
 *
 * `set s = s` is what every compound assignment that changes nothing becomes:
 * `set s += 0` folds to `s + 0`, which folds to `s`, and what is left is a
 * load and a store of a name into itself. The source language's own `s = s` is
 * the same statement.
 *
 * The one case where the write is not the identity is a conversion: a slot
 * declared at one width and written a value of another is a narrowing the
 * source asked for, and dropping it would drop the narrowing. That is the same
 * test `inlineSingleUses` runs before it moves a value past its binding.
 */
function dropSelfAssignments(body: Body): boolean {
  const types = new Map<string, SemanticType>();
  for (const parameter of fieldOf(body, "params") as readonly SemanticSlot[]) types.set(String(fieldOf(parameter, "name")), slotType(parameter));
  const entry = fieldOf(body, "entry") as SemanticBlock;
  for (const block of nestedSemanticBlocks(entry)) {
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "let") {
        const slot = fieldOf(statement, "slot") as SemanticSlot;
        types.set(String(fieldOf(slot, "name")), slotType(slot));
      }
      if (statement.k === "loop") {
        const loop = fieldOf(statement, "loop") as SemanticLoop;
        if (loop.kind === "counted") types.set(String(fieldOf(loop, "variable")), fieldOf(loop, "type") as SemanticType);
        if (loop.kind === "each") types.set(String(fieldOf(loop, "element")), fieldOf(loop, "elementType") as SemanticType);
      }
    }
  }
  let changed = false;
  for (const block of nestedSemanticBlocks(entry)) {
    const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
    const releases = fieldOf(block, "releases") as readonly string[];
    const keep: SemanticStatement[] = [];
    for (const statement of statements) {
      if (statement.k !== "set" || String(fieldOf(statement, "op")) !== "=") {
        keep[keep.length] = statement;
        continue;
      }
      const value = fieldOf(statement, "value") as SemanticValue;
      const name = String(fieldOf(statement, "name"));
      if (value.k !== "local" || String(fieldOf(value, "name")) !== name) {
        keep[keep.length] = statement;
        continue;
      }
      if (releases.includes(name)) {
        keep[keep.length] = statement;
        continue;
      }
      const held = types.get(name);
      if (held !== undefined && typeLabel(fieldOf(value, "type") as SemanticType) !== typeLabel(held)) {
        keep[keep.length] = statement;
        continue;
      }
      changed = true;
    }
    setFieldOn(block, "statements", keep);
  }
  return changed;
}

/**
 * Takes the arm an `if` whose condition folded to a truth selects, where that
 * can be done without merging two scopes into one.
 *
 * The arms are blocks of their own, so a name one of them declares belongs to
 * it; splicing it into the block the `if` is written in would put that name in
 * a scope it was not declared in, which is left alone rather than renamed.
 */
function pruneKnownBranches(block: SemanticBlock): boolean {
  let changed = false;
  const next: SemanticStatement[] = [];
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    if (statement.k !== "if") {
      next[next.length] = statement;
      continue;
    }
    const condition = fieldOf(statement, "condition") as SemanticValue;
    if (condition.k !== "bool") {
      next[next.length] = statement;
      continue;
    }
    const thenBlock = fieldOf(statement, "then") as SemanticBlock;
    const otherwise = fieldOf(statement, "otherwise") as SemanticBlock | null;
    const taken = fieldOf(condition, "value") === true ? thenBlock : otherwise;
    if (taken === null) {
      changed = true;
      continue;
    }
    if ((fieldOf(taken, "statements") as readonly SemanticStatement[]).some(claimsAName)) {
      next[next.length] = statement;
      continue;
    }
    // An arm that ends in something other than falling out of the end of it
    // carries that ending in its terminator, and a terminator belongs to the
    // block it was written in: the block around an `if` always has a way
    // through that does not leave, which is what makes the return inside the
    // arm an early one. Splicing the arm's statements into that block and
    // dropping the terminator would turn `if (2 > 1) { return 1 } return 2`
    // into a function that returns 2.
    const takenEnd = fieldOf(taken, "terminator") as SemanticBlock["terminator"];
    if (String(fieldOf(takenEnd, "k")) !== "next" || (fieldOf(taken, "releases") as readonly string[]).length > 0) {
      next[next.length] = statement;
      continue;
    }
    changed = true;
    for (const one of fieldOf(taken, "statements") as readonly SemanticStatement[]) next[next.length] = one;
  }
  setFieldOn(block, "statements", next);
  return changed;
}

/**
 * Drops the statements no execution path reaches.
 *
 * A block is a list of statements and a terminator, and a terminator is where
 * the block ends. Two of the statements a block can hold end it themselves: a
 * `raise` ends the program, and an `if` whose two arms both leave ends it
 * whichever way the condition went. Everything written below such a statement
 * is a statement no processor runs and every backend still emits —
 * `raise("bad"); sum += a[i]` emits the raise, the load, the add and the store
 * for the sum of an array nobody ever reaches.
 *
 * What makes this exact rather than a guess is that the transfer is inside one
 * block: a block is entered only at its first statement and its terminator is
 * the only way out of it, so nothing after a statement that leaves can be
 * reached from anywhere else. The list is cut at that statement and the
 * terminator stays, which is what the block ended with either way.
 *
 * The releases survive, and have to. A block's releases name what it owns and
 * are checked against the order it allocated in, so a binding the dropped
 * statements made is still named there; what allocated them is not among those
 * dropped, because an allocation is written before the transfer that ends the
 * block.
 */
function dropUnreachableWalk(block: SemanticBlock): boolean {
  let changed = false;
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    for (const nested of statementBlocksOf(statement)) if (dropUnreachableWalk(nested)) changed = true;
    if (statement.k === "loop") {
      if (dropUnreachableWalk(fieldOf(fieldOf(statement, "loop"), "body") as SemanticBlock)) changed = true;
    }
  }
  // The list is cut at the first statement that leaves, so what follows it is
  // dropped and what precedes it is kept in order. A block with no such
  // statement is left exactly as it was and reports no change, which is what
  // stops the fixed point from running on a rewrite that did nothing.
  const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
  let leaving = -1;
  for (let index = 0; index < statements.length; index += 1) {
    if (leaving < 0 && leavesHere(statements[index])) leaving = index;
  }
  if (leaving < 0) return changed;
  const kept: SemanticStatement[] = [];
  for (let index = 0; index <= leaving; index += 1) kept[kept.length] = statements[index];
  if (kept.length === statements.length) return changed;
  setFieldOn(block, "statements", kept);
  return true;
}

function dropUnreachable(body: Body): boolean {
  return dropUnreachableWalk(fieldOf(body, "entry") as SemanticBlock);
}

/**
 * Whether control cannot reach the statement after this one.
 *
 * A `raise` is the plain case: the IR says nothing after it runs. An `if` is
 * the other, and only when both of its arms leave, because that is the shape
 * where taking neither branch is not a path at all.
 *
 * A loop is never one of them, and this is worth spelling out because the
 * naive reading of it is wrong. A loop body ends by jumping back to the loop's
 * header, so its terminator is a jump rather than a `next` — which looks like
 * it leaves and is in fact the loop working. A loop is left only through a
 * `break` or a `return` inside it, and the IR writes those as the terminator of
 * a block nested inside the body rather than as an ending of the loop
 * statement, so the loop itself always falls through to what follows it.
 */
function leavesHere(statement: SemanticStatement): boolean {
  if (statement.k === "raise") return true;
  if (statement.k !== "if") return false;
  const thenBlock = fieldOf(statement, "then") as SemanticBlock;
  const otherwise = fieldOf(statement, "otherwise") as SemanticBlock | null;
  if (otherwise === null) return false;
  const thenEnd = fieldOf(thenBlock, "terminator") as SemanticBlock["terminator"];
  const otherwiseEnd = fieldOf(otherwise, "terminator") as SemanticBlock["terminator"];
  return String(fieldOf(thenEnd, "k")) !== "next" && String(fieldOf(otherwiseEnd, "k")) !== "next";
}

/** Whether a statement declares a name, which is what stops an arm splicing. */
function claimsAName(statement: SemanticStatement): boolean {
  if (statement.k === "let") return true;
  if (statement.k === "loop") {
    const kind = String(fieldOf(fieldOf(statement, "loop"), "kind"));
    return kind !== "while" && kind !== "doWhile";
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* A loop whose body has nothing left to do                                     */
/* -------------------------------------------------------------------------- */

/**
 * A loop whose body does nothing once the name its guard tests has settled,
 * left at the turn that settles it.
 *
 * A guard at the end of a loop body that tests a name the body itself writes —
 * `if (answer === 0) { answer = a[i] > b[i] ? 1 : -1 }` — is a loop that does
 * its work on the turns before the name settles and nothing on the turns after.
 * The IR already says that: the body is one statement, and it is the guarded
 * one. Writing the loop as one that leaves when the guard is not met is the
 * same program with the turns that do nothing taken out of it.
 *
 * What is skipped is what makes it exact rather than a guess. Every turn the
 * rewrite removes contained exactly three things: the counter's step, the
 * loop's own test, and the guard's evaluation. The body's statements are the
 * guard, so they still run on exactly the turns they ran on; a turn that no
 * longer runs takes no read with it that the original performed, because the
 * guard was false on it and the body was not entered. Four things have to hold,
 * and each is checked before anything is rewritten:
 *
 * - Nothing outside the guarded arm writes the name, so the guard is what
 *   decides whether the body works and not an assignment somewhere else. A
 *   `let` of the same spelling inside the loop is a different binding and is
 *   refused as a write of it.
 * - The loop's own counter — and the index and element of a walk — is not read
 *   after the loop, because a loop that leaves early leaves the counter
 *   somewhere the original left it not.
 * - Every value the loop's own header evaluates on each turn holds no element,
 *   field or length read, so a turn that no longer runs does not drop a read
 *   that could fault. `isSafeToCompute` is the one answer to that, the same one
 *   `hoist-invariant` and `common-subexpression` are held to.
 * - The body falls out of its own end, so the guard really is the last thing a
 *   turn does and leaving skips nothing the body did after it.
 *
 * A loop this rewrites is one `parallel.ts` refuses afterwards — a turn that
 * decides whether the next one runs is not a turn that may run beside another —
 * and it is refused there rather than here, because the mark is a claim about
 * the body as it stands and this said nothing about turns.
 */
interface SettledWalkState {
  ids: Set<string>;
  body: Body;
  minted: number;
  changed: boolean;
}

function settledWalk(block: SemanticBlock, state: SettledWalkState): void {
  for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
    if (statement.k !== "loop") {
      for (const nested of statementBlocksOf(statement)) settledWalk(nested, state);
      continue;
    }
    const loop = fieldOf(statement, "loop") as SemanticLoop;
    const minted = Number(fieldOf(state, "minted")) + 1;
    setFieldOn(state, "minted", minted);
    if (settled(loop, fieldOf(state, "body") as Body, fieldOf(state, "ids") as Set<string>, `blaze_leave_${minted}`)) {
      setFieldOn(state, "changed", true);
    }
    settledWalk(fieldOf(loop, "body") as SemanticBlock, state);
  }
}

function leaveSettledLoopsEarly(body: Body): boolean {
  const ids = new Set<string>();
  for (const block of nestedSemanticBlocks(fieldOf(body, "entry") as SemanticBlock)) ids.add(String(fieldOf(block, "id")));
  const state: SettledWalkState = { ids, body, minted: 0, changed: false };
  settledWalk(fieldOf(body, "entry") as SemanticBlock, state);
  return fieldOf(state, "changed") === true;
}

/** The name a guard tests for the value the body settles it at, or null. */
function settledName(condition: SemanticValue): string | null {
  if (condition.k !== "compare" || String(fieldOf(condition, "op")) !== "eq") return null;
  // A text is compared by the runtime rather than by an instruction, and the
  // answer is the same either way, but a name holding one is a reference and
  // the guard is about a number the body works towards.
  if (isTextType(fieldOf(condition, "operand") as SemanticType)) return null;
  const left = fieldOf(condition, "left") as SemanticValue;
  const right = fieldOf(condition, "right") as SemanticValue;
  if (left.k === "local") return String(fieldOf(left, "name"));
  if (right.k === "local") return String(fieldOf(right, "name"));
  return null;
}

/** Whether a loop's body has nothing left to do once a name settles. */
function settled(loop: SemanticLoop, body: Body, ids: Set<string>, fresh: string): boolean {
  // A loop a team may run, or one that owns a region, is read by the rule that
  // marks it rather than by this one. Neither is marked when this runs, so the
  // question is asked of the marks a body can already carry.
  if (fieldOf(loop, "parallel") !== undefined || fieldOf(loop, "region") === true) return false;
  // Every value the loop's own turn evaluates: what a counted loop stops at and
  // steps by are re-read at the header when the body writes them, and a walk
  // reads its length and a `while` its condition on every turn.
  const perTurn: SemanticValue[] = [];
  if (loop.kind === "counted") {
    perTurn[perTurn.length] = fieldOf(loop, "to") as SemanticValue;
    const step = fieldOf(loop, "step") as SemanticValue | null;
    if (step !== null) perTurn[perTurn.length] = step;
  } else if (loop.kind === "each") perTurn[perTurn.length] = fieldOf(loop, "length") as SemanticValue;
  else perTurn[perTurn.length] = fieldOf(loop, "condition") as SemanticValue;
  for (const value of perTurn) if (!isSafeToCompute(value)) return false;
  // The names the loop itself moves, which a `break` leaves somewhere else and
  // which the guard cannot be about.
  const own = new Set<string>();
  if (loop.kind === "counted") own.add(String(fieldOf(loop, "variable")));
  if (loop.kind === "each") {
    own.add(String(fieldOf(loop, "index")));
    own.add(String(fieldOf(loop, "element")));
  }
  // The guard is the last statement of the body and the body falls out of its
  // own end, so nothing follows it and leaving skips nothing. A body that ends
  // by going round again falls out of its own end too, which is what a trailing
  // `continue` is.
  const loopBody = fieldOf(loop, "body") as SemanticBlock;
  const statements = fieldOf(loopBody, "statements") as SemanticStatement[];
  const back = fieldOf(loopBody, "terminator") as SemanticBlock["terminator"];
  const fallsOut = String(fieldOf(back, "k")) === "next" || (String(fieldOf(back, "k")) === "jump" && String(fieldOf(back, "target")) === String(fieldOf(loop, "header")));
  if (!fallsOut || statements.length === 0) return false;
  const guard = statements[statements.length - 1];
  if (guard.k !== "if" || fieldOf(guard, "otherwise") !== null) return false;
  const name = settledName(fieldOf(guard, "condition") as SemanticValue);
  if (name === null || own.has(name)) return false;
  const guardThen = fieldOf(guard, "then") as SemanticBlock;
  if (writes(loopBody, name, guardThen)) return false;
  // The counter is what a `break` leaves somewhere else, so a loop that is read
  // after itself is one this may not rewrite.
  if (readsOutside(loop, body, own)) return false;
  const releases: string[] = [];
  for (const one of fieldOf(loopBody, "releases") as readonly string[]) releases[releases.length] = one;
  const leaving: SemanticBlock = {
    id: fresh,
    statements: [],
    releases: [],
    // A `break` frees what the blocks it leaves own, the block it is written in
    // first and the loop's own body after it: the resolver's `jump` writes the
    // same list for a `break` the source spelled out.
    terminator: { k: "jump", target: String(fieldOf(loop, "exit")), releases },
  };
  ids.add(fresh);
  // The guard is asked the other way round: the arm under it is the work a turn
  // does while the name is still at the value the body settles, and the way
  // through is the loop's last turn.
  const condition = fieldOf(guard, "condition") as SemanticValue;
  if (condition.k === "compare") setFieldOn(condition, "op", String(fieldOf(condition, "op")) === "eq" ? "ne" : "eq");
  statements[statements.length - 1] = {
    k: "if",
    condition,
    then: leaving,
    otherwise: guardThen,
    line: Number(fieldOf(guard, "line")),
  };
  return true;
}

/**
 * Whether anything in a loop writes a name, the guarded arm left out.
 *
 * The arm is what the guard lets through, so a write in it is the write the
 * guard is about. A `let` counts as a write: a second binding of one spelling
 * is a different name to the resolver, and the guard would be asked about the
 * new one on the turns after it.
 */
function writes(loop: SemanticBlock, name: string, guarded: SemanticBlock): boolean {
  const walk = (block: SemanticBlock): boolean => {
    for (const statement of fieldOf(block, "statements") as readonly SemanticStatement[]) {
      if (statement.k === "set" || statement.k === "step") {
        if (String(fieldOf(statement, "name")) === name) return true;
      } else if (statement.k === "let") {
        if (String(fieldOf(fieldOf(statement, "slot"), "name")) === name) return true;
      } else if (statement.k === "loop") {
        const inner = fieldOf(statement, "loop") as SemanticLoop;
        if (inner.kind === "counted" && String(fieldOf(inner, "variable")) === name) return true;
        if (inner.kind === "each" && (String(fieldOf(inner, "index")) === name || String(fieldOf(inner, "element")) === name)) return true;
        if (walk(fieldOf(inner, "body") as SemanticBlock)) return true;
        continue;
      }
      for (const nested of statementBlocksOf(statement)) {
        // The guarded arm is the write the guard is about; it is left out here
        // and read as part of the guard below.
        if (nested === guarded) continue;
        if (walk(nested)) return true;
      }
    }
    return false;
  };
  return walk(loop);
}

/**
 * Whether a name is read anywhere the loop is not.
 *
 * The counter's last value is the one a loop written out leaves behind, and
 * leaving early leaves a different one: a loop that counts down from ten and
 * stops at its first turn leaves the counter at nine rather than at minus one.
 * The loop's own ends are read in the block the loop is written in, so they are
 * outside it for the purposes of this question.
 */
function readsOutside(loop: SemanticLoop, body: Body, names: ReadonlySet<string>): boolean {
  let found = false;
  const ask = (value: SemanticValue | null): void => {
    if (found || value === null) return;
    walkValues(value, (one) => {
      if (one.k === "local" && names.has(String(fieldOf(one, "name")))) found = true;
    });
  };
  const outside = (block: SemanticBlock): void => {
    const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
    for (const statement of statements) {
      if (statement.k !== "loop") {
        for (const nested of statementBlocksOf(statement)) outside(nested);
        continue;
      }
      const inner = fieldOf(statement, "loop") as SemanticLoop;
      if (inner !== loop) {
        outside(fieldOf(inner, "body") as SemanticBlock);
        continue;
      }
      if (inner.kind === "counted") {
        ask(fieldOf(inner, "from") as SemanticValue);
        ask(fieldOf(inner, "to") as SemanticValue);
        ask(fieldOf(inner, "step") as SemanticValue | null);
      } else if (inner.kind === "each") ask(fieldOf(inner, "length") as SemanticValue);
      else ask(fieldOf(inner, "condition") as SemanticValue);
    }
    // What the block hands back is read after the loop just as a statement after
    // it is.
    const end = fieldOf(block, "terminator") as SemanticBlock["terminator"];
    ask(String(fieldOf(end, "k")) === "return" ? fieldOf(end, "value") as SemanticValue | null : null);
    for (const statement of statements) {
      if (statement.k === "raise") ask(fieldOf(statement, "message") as SemanticValue);
    }
  };
  outside(fieldOf(body, "entry") as SemanticBlock);
  return found;
}

/* -------------------------------------------------------------------------- */
/* A residue, as a mask                                                         */
/* -------------------------------------------------------------------------- */

/**
 * The widest mask that is still one number a double holds exactly, which is
 * what a literal is printed as. A residue of a wider value than that has no
 * mask this pass could write down, and the arithmetic it was written with is
 * left as it was.
 */
const MASK_PLACES = 53;

/**
 * A limb's residue, taken as a mask rather than as a shift down, a shift back up
 * and a difference.
 *
 * A field value is limbs, and an addition carries from one to the next. What a
 * limb keeps and what the rest of it carries are one value read two ways, and
 * the way the pass that reasons about limb arithmetic (`whole-elements.ts`)
 * writes it is a shift down for the carry and a shift back up for the residue:
 * `whole = sum >> 24; o[i] = sum - (whole << 24)`. On the machine that is a
 * shift, a shift, a round trip through the frame for the shifted value and a
 * difference, because the difference needs the value in a register the
 * accumulator is not.
 *
 * `x - ((x >> k) << k)` is `x` with its low `k` bits, for every whole number and
 * every `k`: the shift down drops them, the shift back up puts back the ones it
 * kept and nothing of the ones it dropped, and the difference is the difference.
 * The machine has a single instruction for that with the number inside it, and a
 * carry chain is one long run of exactly this shape.
 *
 * The source writes the shift back up as a product by a power of two as often
 * as not — `sum - whole * 16777216` — so a product is read as the move it is.
 * Both are the same number, and the mask is the same shift.
 */
function maskLimbResidues(body: Body): boolean {
  let changed = false;
  for (const block of nestedSemanticBlocks(fieldOf(body, "entry") as SemanticBlock)) {
    // The names a statement of this block writes, which are not the ones its
    // bindings hold: what such a name holds after the write is not what it was
    // bound to, and a substitution against the binding would read the first
    // value where the second is the one that is there.
    const written = new Set<string>();
    const statements = fieldOf(block, "statements") as readonly SemanticStatement[];
    for (const statement of statements) {
      if (statement.k === "set" || statement.k === "step") written.add(String(fieldOf(statement, "name")));
    }
    // Every residue found, keyed as the value it was found as. The search walks
    // the block in order, because a residue is only a residue against a binding
    // that is already in effect: the `let` that binds the carry comes before the
    // statement that takes the residue off it.
    const found = new Map<string, SemanticValue>();
    const bound = new Map<string, SemanticValue>();
    for (const statement of statements) {
      for (const value of statementValues(statement)) {
        walkSemanticValue(value, (inner) => {
          const mask = maskedOf(inner, bound);
          if (mask !== null) found.set(valueKey(inner), mask);
        });
      }
      if (statement.k === "let" && !written.has(String(fieldOf(fieldOf(statement, "slot"), "name")))) {
        bound.set(String(fieldOf(fieldOf(statement, "slot"), "name")), fieldOf(statement, "value") as SemanticValue);
      }
    }
    if (found.size === 0) continue;
    const replaced: SemanticStatement[] = [];
    for (const statement of statements) replaced[replaced.length] = replaceValues(statement, found) as SemanticStatement;
    setFieldOn(block, "statements", replaced);
    changed = true;
  }
  return changed;
}

/** The mask a residue written as a shift back up is, or null when it is not one. */
function maskedOf(value: SemanticValue, bound: ReadonlyMap<string, SemanticValue>): SemanticValue | null {
  if (value.k !== "arith" || String(fieldOf(value, "op")) !== "sub") return null;
  // A mask is over the bits of a whole number, and the residue has to be one.
  const valueType = fieldOf(value, "type") as SemanticType;
  if (valueType.kind !== "primitive" || !isInteger(valueType)) return null;
  const left = fieldOf(value, "left") as SemanticValue;
  const back = maskPlaces(fieldOf(value, "right") as SemanticValue, bound);
  if (back === null) return null;
  // The residue is taken of the very value the carry was shifted down from, so
  // the two halves are one value read two ways.
  if (valueKey(left) !== String(fieldOf(back, "down"))) return null;
  return {
    k: "arith", type: valueType, op: "and",
    left,
    right: { k: "const", type: valueType, text: String(fieldOf(back, "bits")) },
  };
}

/**
 * The value a residue was shifted down from and the mask that is the same
 * number, read off the shift back up that takes the difference.
 *
 * The shift back up is over the carry, and the carry is either a name the block
 * bound to the shift down — which is the way `whole-elements` writes it, because
 * the carry is read a second time by the statement that hands it on — or the
 * shift down itself, which is the way an expression a program wrote out has it.
 * Both are the same number, and the mask is the same shift.
 */
function maskPlaces(value: SemanticValue, bound: ReadonlyMap<string, SemanticValue>): { down: string; bits: number } | null {
  if (value.k !== "arith") return null;
  const op = String(fieldOf(value, "op"));
  if (op !== "shl" && op !== "mul") return null;
  const valueLeft = fieldOf(value, "left") as SemanticValue;
  if (valueLeft.k !== "local") return null;
  const moved = literalOf(fieldOf(value, "right") as SemanticValue);
  if (moved === null) return null;
  // A shift moves the name by a number of places; a product moves it by a power
  // of two, which is the same move and the way the source writes it.
  const places = op === "shl" ? moved : powerOfTwo(moved);
  if (places === null || places < 1 || places > MASK_PLACES) return null;
  const carried = bound.get(String(fieldOf(valueLeft, "name")));
  const down = carried === undefined ? valueLeft : carried;
  if (down.k !== "arith" || String(fieldOf(down, "op")) !== "shr") return null;
  if (literalOf(fieldOf(down, "right") as SemanticValue) !== places) return null;
  return { down: valueKey(fieldOf(down, "left") as SemanticValue), bits: Math.pow(2, places) - 1 };
}

/** The power of two a number is, or null when it is not one. */
function powerOfTwo(value: number): number | null {
  if (value < 1 || !Number.isSafeInteger(value)) return null;
  const places = wholeLog2(value);
  return Number.isInteger(places) && Math.pow(2, places) === value ? places : null;
}

/**
 * What the rewrites read of a function: the body they walk and the names that
 * are already bound in it. A program has the same body and no parameters of its
 * own, which is why this is one shape rather than two entry points over two.
 */
interface Body {
  readonly params: readonly SemanticSlot[];
  readonly entry: SemanticBlock;
}

/**
 * Applies the deterministic rewrites to a function, to a fixed point.
 *
 * The point is bounded rather than open-ended: each round folds what the last
 * one exposed, and a round that changes nothing ends it. A fold that makes two
 * computations the same one is what lets the next round find them, so stopping
 * after one pass would leave most of what there is to find unfound.
 *
 * The round is written the way the rewrites are: each one says whether it
 * changed anything, and a round that none of them did is the round after which
 * nothing more would be. Comparing the tree against a copy of itself by
 * writing both out as text is the same answer for far more work.
 */
/**
 * The whole number of times a value is halved before it is below two, which is
 * the base-two logarithm of a power of two and the floor of every other one.
 */
function wholeLog2(value: number): number {
  let count = 0;
  let held = value;
  while (held >= 2) {
    held = held / 2;
    count += 1;
  }
  return count;
}

export function optimizeSemanticFunction(
  fn: SemanticFunction,
  callees: Callees = new Map(),
  model: CostModel = DEFAULT_COST_MODEL,
): SemanticFunction {
  // A cycle of bodies is answered before a body's own recursion is, because a
  // body in a cycle may also call itself: the merged loop carries a call of
  // itself as a turn of the loop the same way it carries a call of any other
  // body of the cycle, while the pass below answers a body that calls only
  // itself and would take that call out of reach of this one.
  eliminateMutualRecursion(fn, callees);
  // Recursion is answered with a loop before the rounds run, because the loop
  // it writes is the loop the rounds read: hoisting an invariant out of a
  // recursion, commoning two values in it and counting its turns are three
  // things none of them can do while the frames are still there.
  eliminateRecursion(fn);
  optimizeBody(fn, callees, model);
  // A call boundary the local rewrites cannot cross is the one thing left that
  // can cost more than it saves, so it is asked after the rounds have settled.
  // The rounds run again over what the fusion exposed, because a body written
  // into another is a body the folds and the commoner have not read yet.
  const restructured = restructureHotFunction(fn, callees, { costModel: model });
  if (fieldOf(restructured, "refused") !== undefined) return fn;
  const applied = fieldOf(restructured, "applied") as SemanticFunction;
  optimizeBody(applied, callees, model);
  return applied;
}

/**
 * The same rewrites over a program's entry, which is a body with no parameters
 * of its own.
 *
 * A program's statements are the same shape a function's are and reach the
 * same backends, so they are held to the same rewrites: a top-level loop of a
 * program is a loop like any other, and the value its body computes on every
 * turn is computed once above it here as it is in a function.
 */
export function optimizeSemanticEntry(
  entry: SemanticBlock,
  callees: Callees = new Map(),
  params: readonly SemanticSlot[] = [],
  model: CostModel = DEFAULT_COST_MODEL,
): SemanticBlock {
  optimizeBody({ params, entry }, callees, model);
  return entry;
}

/**
 * The same rewrites over a whole program, which is a body under the functions it
 * calls: the statements of the program itself, with nothing bound in it but what
 * those statements declare.
 */
export function optimizeSemanticProgram(program: SemanticProgram): SemanticProgram {
  const callees = new Map<string, SemanticFunction>();
  for (const fn of fieldOf(program, "bodies") as readonly SemanticFunction[]) callees.set(String(fieldOf(fn, "name")), fn);
  return optimizeProgram(program, callees);
}

export function optimizeProgram(
  program: SemanticProgram,
  known: Callees,
  model: CostModel = DEFAULT_COST_MODEL,
): SemanticProgram {
  // The callees are read before any body is marked: whether a loop may run its
  // turns at once is a question about what the functions it calls write, and a
  // program that runs nothing of its own holds no bodies of its own — its
  // functions are resolved and compiled one at a time, and the caller is the one
  // holding them.
  const defaultCallees = new Map<string, SemanticFunction>();
  const bodiesList = fieldOf(program, "bodies") as SemanticFunction[];
  for (const fn of bodiesList) defaultCallees.set(String(fieldOf(fn, "name")), fn);
  const callees: Callees = known === undefined ? defaultCallees : known;
  optimizeSemanticEntry(fieldOf(program, "entry") as SemanticBlock, callees, [], model);
  // A function the program declares is a body of its own, and the rewrites that
  // run over a program run over it: a loop invariant hoisted out of a function
  // is worth as much there as it is in the block the program starts in. What a
  // body of its own recursion becomes is a loop, and it becomes one first, so
  // that the rounds below are rounds over a loop rather than over frames.
  // A cycle of bodies is one loop of several bodies and is answered before any
  // one of them is answered on its own, and every body of it is answered from
  // the same copy of every body, so which of them was answered first does not
  // decide what the others are answered with.
  eliminateMutualRecursionInProgram(bodiesList);
  for (const fn of bodiesList) eliminateRecursion(fn);
  // The bodies are held in one map that is read and written as the pass goes,
  // because which bodies a program may write out is a question about the
  // program rather than about one body, and a body fused into another is the
  // body the next one reads. A map built once over `program.bodies` would
  // answer about the tree as it was before this pass touched it.
  const bodies = new Map<string, SemanticFunction>();
  for (const fn of bodiesList) bodies.set(String(fieldOf(fn, "name")), fn);
  // The whole-number arm of a body is built before the calls are written out,
  // because the arm is what a fusion wants to copy: a call written out of a
  // body that has no callers left would be answered by the arm-less body, and
  // the whole-number path the arm carries would be gone with the call. The arm
  // of a body this has already rewritten is refused on its own — its entry
  // holds the arm's own test — so the second read below adds nothing twice.
  wholeNumberArithmetic(program);
  for (let index = 0; index < bodiesList.length; index += 1) {
    const fn = bodiesList[index];
    optimizeSemanticEntry(fieldOf(fn, "entry") as SemanticBlock, bodies, fieldOf(fn, "params") as readonly SemanticSlot[], model);
    // The same call-boundary rewrite a single function gets, run here over a
    // body the program declares. A body of the program has no outline to mark
    // its calls with, so this one decides: a hot call of a callee that is free
    // of effects and reaches neither itself nor this body is written out. A
    // callee whose body is more than a call is worth is still refused, so the
    // functions a body calls one after another stay calls.
    // Whole-number arithmetic runs after this, so a body it has fused is one
    // the whole-number pass reads.
    const restructured = restructureHotFunction(fn, bodies, { decideUnmarked: true, costModel: model });
    if (fieldOf(restructured, "refused") !== undefined) continue;
    const applied = fieldOf(restructured, "applied") as SemanticFunction;
    bodiesList[index] = applied;
    bodies.set(String(fieldOf(fn, "name")), applied);
    optimizeSemanticEntry(fieldOf(applied, "entry") as SemanticBlock, bodies, fieldOf(applied, "params") as readonly SemanticSlot[], model);
  }
  // Whole-number arithmetic is the one rewrite here that is a question about a
  // whole program rather than about one body: what it needs to know is what
  // the callers of a function hand it, which is settled once every body has
  // settled. It runs last and it runs once, because a function it has rewritten
  // already holds whole-number parameters and would be rewritten again.
  wholeNumberArithmetic(program);
  return program;
}

function optimizeBody(body: Body, callees: Callees, model: CostModel = DEFAULT_COST_MODEL): void {
  for (let round = 0; round < 8; round += 1) {
    let changed = false;
    if (foldAll(body)) changed = true;
    // A residue written as a shift down and a shift back up is a mask, which is
    // one instruction rather than four — and the fold can only see it once the
    // binding that carries the shift down is one it can read.
    if (maskLimbResidues(body)) changed = true;
    // A multiply by a small count is the chain of additions it is, with a
    // binding between the steps so the side is computed once. It reads the
    // fold's answer: a side that is free to write twice is already an addition
    // by the time the fold is done, and what is left is the side that is not.
    if (chainSmallProducts(body)) changed = true;
    if (pruneAll(body)) changed = true;
    // A scalar multiplication written a bit at a time is the one loop here
    // whose rewrite is a different algorithm rather than a cheaper spelling of
    // the same one, so it goes before the passes that move the loop's own
    // statements around and after the fold that gives its ends their values.
    if (windowedScalarMultiplication(body, callees)) changed = true;
    if (hoistLoopInvariants(body)) changed = true;
    // A loop whose body has nothing left to do once a name settles is left at
    // that turn before the loops are counted and written out: unrolling one
    // first would write its guard out as many times as it turns.
    if (leaveSettledLoopsEarly(body)) changed = true;
    // Unrolling reads the loop's ends, so it goes after the fold has made them
    // written out and before the round decides the IR has stopped changing.
    if (unrollCountedLoops(body)) changed = true;
    if (commonWithin(body)) changed = true;
    if (propagateCopies(body)) changed = true;
    if (inlineSingleUses(body)) changed = true;
    // Unreachable code goes before the dead stores: a `raise` is what makes the
    // statements after it unreachable, and a store nothing reaches is not one
    // the passes below would have counted in the first place.
    if (dropUnreachable(body)) changed = true;
    // The self-assignment goes before the dead stores, because folding is what
    // turns a compound assignment that changes nothing into one, and the dead
    // stores below are the ones the self-assignment can then leave behind.
    if (dropSelfAssignments(body)) changed = true;
    if (dropDeadWrites(body)) changed = true;
    if (dropOverwrittenStores(body)) changed = true;
    if (dropUnread(body)) changed = true;
    if (!changed) break;
  }
  // Independence is marked last, on the body the rounds have settled. A verdict
  // is a claim about a body as it stands, so a pass that ran before them would
  // be claiming something about a body that has since been rewritten — a loop
  // the rounds split in two, or unrolled away entirely, is not the loop the
  // answer was about.
  markParallelLoops(body.entry, callees, model);
  markRegionLoops(body.entry, callees);
}

/** Folds every block of the function, nested ones included. */
function foldAll(body: Body): boolean {
  let changed = false;
  for (const block of nestedSemanticBlocks(body.entry)) {
    if (foldBlock(block)) changed = true;
  }
  return changed;
}

/** Takes the arm of every `if` whose condition is already a truth. */
function pruneAll(body: Body): boolean {
  let changed = false;
  for (const block of nestedSemanticBlocks(body.entry)) {
    if (pruneKnownBranches(block)) changed = true;
  }
  return changed;
}
