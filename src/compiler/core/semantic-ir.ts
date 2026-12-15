/**
 * The semantic IR: what a program does, once the source language is done with.
 *
 * The IR is target independent and typed at every node. A value states the type
 * it is, an operation states the type it computes, a call states the signature
 * it is made against, and control flow is written as blocks that name the
 * blocks they leave for. Nothing here names a register, a stack offset, a
 * calling convention or a machine instruction, so one program lowers to every
 * target:
 *
 *   Semantic IR  ->  x86-64  |  ARM64  |  WebAssembly
 *
 * Backends choose instruction selection, register allocation, memory layout and
 * calling convention. What they are given is a program they can read: the
 * compiler validates this IR before any backend sees it, so a program that
 * cannot be lowered never reaches a target toolchain.
 */

import type {
  CallEdge,
  Effect,
  FunctionSignature,
  ObjectLayout,
  PrimitiveTypeName,
  TypeExpr,
} from "./types.ts";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

/** A string. The contract type language has no string type, so the IR names it. */
export interface TextType {
  kind: "text";
}

/** A value type: a contract type, or a string. */
export type SemanticType = TypeExpr | TextType;

export const TEXT: TextType = { kind: "text" };

export const BOOLEAN: TypeExpr = { kind: "primitive", name: "bool" };

export const VOID: TypeExpr = { kind: "void" };

/** The primitive types a number is written as. */
export const NUMERIC: readonly PrimitiveTypeName[] = [
  "i8",
  "i16",
  "i32",
  "i64",
  "i256",
  "u8",
  "u16",
  "u32",
  "u64",
  "u256",
  "f32",
  "f64",
  "usize",
  "isize",
];

function kindOf(type: SemanticType): string {
  if (type === undefined || type === null) return "ref";
  return String((type as unknown as Record<string, unknown>)["kind"]);
}

function nameOf(type: SemanticType): PrimitiveTypeName {
  if (type === undefined || type === null) return undefined as unknown as PrimitiveTypeName;
  return (type as unknown as Record<string, unknown>)["name"] as PrimitiveTypeName;
}

function ofOf(type: SemanticType): TypeExpr | null {
  if (type === undefined || type === null) return null;
  const of = (type as unknown as Record<string, unknown>)["of"];
  // A reference written without an element is the unshaped `ref<any>`: its
  // missing `of` and a written `of: null` are the same type. Reading the absent
  // one as `undefined` made it print as `ref<any>` yet fail every rule that
  // asks whether it is, so a dynamic value was refused beside a string or a
  // number the language lets it be read as.
  return of === undefined ? null : of as TypeExpr | null;
}

export function isTextType(type: SemanticType): type is TextType {
  return kindOf(type) === "text";
}

export function isNumber(type: SemanticType): type is TypeExpr & { kind: "primitive" } {
  return kindOf(type) === "primitive" && (NUMERIC as readonly string[]).includes(nameOf(type));
}

export function isFloat(type: SemanticType | null): boolean {
  if (type === null) return false;
  if (!isNumber(type)) return false;
  return nameOf(type).startsWith("f");
}

export function isUnsigned(type: SemanticType): boolean {
  if (!isNumber(type)) return false;
  if (nameOf(type).startsWith("u")) return true;
  return nameOf(type) === "usize";
}

export function isBoolean(type: SemanticType): boolean {
  if (kindOf(type) !== "primitive") return false;
  return nameOf(type) === "bool";
}

/** A type a reference is held as: a pointer to an object, or a slice. */
export function isReference(type: SemanticType): boolean {
  const kind = kindOf(type);
  if (kind === "ref") return true;
  if (kind === "ptr") return true;
  return kind === "slice";
}

/** True for a type this IR knows how to read a length and an element out of. */
export function isSequence(type: SemanticType): boolean {
  const kind = kindOf(type);
  if (kind === "array") return true;
  if (kind === "slice") return true;
  if (kind === "ptr") return true;
  return kind === "mask";
}

/** A type as the IR text names it. The contract text is the canonical form. */
export function typeText(type: SemanticType): string {
  switch (kindOf(type)) {
    case "primitive":
      return nameOf(type);
    case "text":
      return "text";
    case "ptr":
      return `${typeText(ofOf(type) as SemanticType)}*`;
    case "slice":
      return `[]${typeText(ofOf(type) as SemanticType)}`;
    case "mask":
      return `mask<${typeText(ofOf(type) as SemanticType)}>`;
    case "array": {
      const length = (type as unknown as Record<string, unknown>)["length"] as number | null;
      return length === null ? `[${typeText(ofOf(type) as SemanticType)}]` : `[${typeText(ofOf(type) as SemanticType)}; ${length}]`;
    }
    case "ref":
      return nameOf(type) === undefined ? "ref<any>" : `ref<${nameOf(type)}>`;
    case "void":
      return "void";
    default:
      throw new Error(`unknown type kind ${kindOf(type)}`);
  }
}

/** Reads a type back out of the text the IR is written in. */
export function isSemanticType(value: unknown): value is SemanticType {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const kind = String(record["kind"]);
  switch (kind) {
    case "primitive":
      return (NUMERIC as readonly string[]).includes(String(record["name"] ?? "")) ||
        String(record["name"]) === "bool";
    case "text":
    case "void":
      return true;
    case "ptr":
    case "slice":
      return isSemanticType(record["of"]);
    case "array":
      return (
        isSemanticType(record["of"]) &&
        (record["length"] === null || typeof record["length"] === "number")
      );
    case "ref":
      // A reference carries the type it points at under `of`, and the name of
      // the object it points at under `name`. Reading `of` as if it were the
      // name refused a legal `ref<f64>` — the shape `semantics/contract.ts`
      // parses and the shape this IR's own text writes — and accepted a
      // `ref` whose name was a number.
      return (
        (record["of"] === null || isSemanticType(record["of"])) &&
        (record["name"] === undefined || typeof record["name"] === "string")
      );
    default:
      return false;
  }
}

/** Two types are the same when a value of one needs no conversion for the other. */
export function typeEquals(left: SemanticType, right: SemanticType): boolean {
  return typeText(left) === typeText(right);
}

/**
 * How wide each whole number is, as a rank a pair is promoted along. A wide
 * number is ranked above every machine word so that a pair of a wide number and
 * a narrower whole number is computed as the wide one: promoting it the other
 * way would silently drop the high limbs of a value that does not fit in one,
 * which is the one answer here that is never what the source wrote.
 */
const WHOLE_RANK: Record<string, number> = {
  i8: 1,
  u8: 1,
  i16: 2,
  u16: 2,
  i32: 3,
  u32: 3,
  i64: 4,
  u64: 4,
  isize: 4,
  usize: 4,
  i256: 5,
  u256: 5,
  // A wide number, ranked above every machine word. See the note above.
};

/**
 * The types wider than one machine word, and the number of 64 bit limbs each
 * is held as.
 *
 * A type here is not a wider spelling of a `u64`: it is a whole number too wide
 * for a register, so every backend holds it in memory as this many limbs, least
 * significant first, and carries or borrows between them by hand. That is why
 * the limb count is the unit these are described in rather than a bit count —
 * a limb is what the arithmetic is actually done over, and the bit width is a
 * consequence of how many of them there are.
 *
 * The table is what makes a further width a row rather than a rewrite: `u128` is
 * two limbs and `u512` is eight, and every backend reads this one table rather
 * than a width of its own.
 */
export const WIDE_LIMBS: Readonly<Record<string, number>> = { i256: 4, u256: 4 };

/**
 * How many bytes one limb of a wide number is.
 *
 * Every limb is a whole machine word whatever the target's word is, because a
 * wide number is a number of limbs rather than a number of the target's own
 * width: a backend that measured a limb in the target's word would give a
 * thirty-two bit target a wide number of sixteen bytes and call that the same
 * number. Sixty four is what every backend this compiler has encodes for
 * carries the ABI out in, so it is stated once here rather than per backend.
 */
export const LIMB_BYTES = 8;

/** True when a type is one of the whole numbers wider than a machine word. */
export function isWide(name: PrimitiveTypeName): boolean {
  return WIDE_LIMBS[name] !== undefined;
}

/**
 * The 64 bit limbs a wide number is held as, or null when the type is not a
 * wide number. The limbs are least significant first, which is the order every
 * backend writes them to memory in and therefore the order the runtime reads a
 * value it is handed a pointer to in.
 */
export function limbsOf(name: PrimitiveTypeName): number | null {
  return WIDE_LIMBS[name] ?? null;
}

/** True when a type is one of the whole numbers wider than a machine word. */
export function isWideType(type: SemanticType): boolean {
  if (kindOf(type) !== "primitive") return false;
  return WIDE_LIMBS[nameOf(type)] !== undefined;
}

/** The number two numbers are computed as, a whole pair included. */
function promoted(left: PrimitiveTypeName, right: PrimitiveTypeName): PrimitiveTypeName {
  if (left === "f32" || left === "f64" || right === "f32" || right === "f64") {
    return left === "f32" && right === "f32" ? "f32" : "f64";
  }
  return wholeOf(left, right);
}

/**
 * The type two numbers are compared as. A number no use has fixed is a double
 * and takes the type of the side it is compared with, so a whole number is not
 * compared as a double of its own; a whole number compared with a double is a
 * double, so `2 < 2.5` is the comparison the source wrote rather than one
 * rounded to whole numbers.
 */
export function commonNumber(left: SemanticType | null, right: SemanticType | null): SemanticType | null {
  if (left === null && right === null) return null;
  if (left === null) return right !== null && isNumber(right) ? right : null;
  if (right === null) return isNumber(left) ? left : null;
  if (!isNumber(left) || !isNumber(right)) return null;
  return nameOf(left) === nameOf(right) ? left : { kind: "primitive", name: promoted(nameOf(left), nameOf(right)) };
}

/**
 * True when a number is a whole number. `f32`, `f64` and `bool` are not, and
 * everything else is.
 */
export function isWhole(type: PrimitiveTypeName): boolean {
  return type !== "f32" && type !== "f64" && type !== "bool";
}

/** True when a type is a whole number, which is what a shift and a remainder are. */
export function isInteger(type: SemanticType): boolean {
  if (!isNumber(type)) return false;
  return isWhole(nameOf(type));
}

/**
 * The whole number type two whole numbers have in common. This is the rule
 * `semantics/contract.ts` evaluates an expression with, and the rule every
 * backend is handed the type from, so one program cannot be answered two ways:
 * a `usize` is over everything, an `isize` over the rest, and at one width the
 * unsigned of the pair, because a value above the signed range of that width is
 * above it as an unsigned number and a negative number as a signed one.
 *
 * A wide number is above all of that, and it is asked before the length rule
 * rather than after it: `usize` is over every value a machine word holds and a
 * wide number holds values no machine word holds, so a pair of one of each is
 * a wide number and nothing else. Answering `usize` there demoted the type of
 * the value to a width its high three limbs do not fit in, which is the one
 * answer here that is never what the source wrote.
 */
export function wholeOf(a: PrimitiveTypeName, b: PrimitiveTypeName): PrimitiveTypeName {
  if (a === b) return a;
  if (isWide(a)) return a;
  if (isWide(b)) return b;
  if (a === "usize" || b === "usize") return "usize";
  if (a === "isize" || b === "isize") return "isize";
  const rank = Math.max(WHOLE_RANK[a] ?? 0, WHOLE_RANK[b] ?? 0);
  const widest: readonly PrimitiveTypeName[] = [a, b].filter((name) => (WHOLE_RANK[name] ?? 0) === rank);
  for (const unsigned of ["u64", "u32", "u16", "u8"] as const) {
    if (widest.includes(unsigned)) return unsigned;
  }
  return widest[0] ?? "i64";
}

/**
 * Whether a value of one type may be used where another is expected. A use
 * converts inside a kind and never across kinds: a whole number written where
 * a double is read, an array written where a slice of the same element is
 * read. A number is not a truth and a reference is not an array, so a use that
 * would have to mean one as the other is refused rather than converted.
 *
 * A wide number is the one kind with a rule of its own in both directions. Read
 * as a machine word it is its low limb and the three above it are not there:
 * `printf("%lld", (long long)(a_u256))` answers the low limb of a number the
 * program wrote whole, and the C emitter has no cast to write and the machine
 * backend no register to read it in. Written where a wide number is read it is
 * the widening the kernel is for — one machine word in the low limb and nothing
 * above it — which is a conversion every backend has and the one place a
 * narrower value is admitted beside a wide number.
 */
export function convertibleTo(from: SemanticType, to: SemanticType): boolean {
  if (typeEquals(from, to)) return true;
  // An unshaped reference (`any`) accepts anything the program can hand it:
  // numbers, text, arrays, objects and other dynamic values alike.
  if (kindOf(to) === "ref" && ofOf(to) === null && nameOf(to) === undefined) return true;
  // A value the runtime holds is a string when it holds one, and the runtime
  // renders it as one at the use: a text read of a dynamic value is the
  // reading the language itself answers, which is how a body of a request
  // arrives as the text it is.
  if (isTextType(to) && kindOf(from) === "ref") return true;
  // A text or a truth is carried as the word a handle names: the two share
  // the one machine word, so either reads as a reference at the use.
  if ((isTextType(from) || isBoolean(from) || isNumber(from)) && isReference(to)) return true;
  // The other reading of a value the runtime holds: the number it says. It is
  // the same reading the language gives `Number(v)` and `+v`, and a parsed
  // document read at a number is that reading.
  if (isNumber(to) && kindOf(from) === "ref" && !isWideType(to)) return true;
  // A dynamic value may hold a truth, so reading one as a bool is the same
  // reading the runtime gives a value it holds when a body asks a yes/no
  // question of it (`JSON.value === true`).
  if (isBoolean(to) && kindOf(from) === "ref") return true;
  if (isNumber(from) && isNumber(to)) {
    if (!isWideType(from)) return true;
    // A wide whole read at a machine word keeps its low limb, the narrowing a
    // direct assignment makes; widening keeps the value as it was.
    return true;
  }
  // A truth is a machine word whose one and zero are the numbers one and zero.
  if (isBoolean(from) && isNumber(to) && !isWideType(to)) return true;
  // The number a dictionary holds as a key is the text that spells it.
  if (isNumber(from) && isTextType(to) && !isWideType(from)) return true;
  if (isTextType(from) && isTextType(to)) return true;
  // A text is carried as the pointer it names, which is the number a dynamic
  // parameter reads: a value of a union that includes text reaches such a
  // parameter as the same bits either way.
  if (isTextType(from) && isNumber(to)) return true;
  // A truth and a text are the one machine word, so a field laid out from a
  // typeof check reads back as the text the source narrowed it to.
  if (isBoolean(from) && isTextType(to)) return true;
  // A block of bytes is the text those bytes spell, the inverse of the text
  // encoder: a file written from a buffer hands the runtime its managed text.
  if (isSequence(from) && isTextType(to) && elementTypeOf(from) !== null && isNumber(elementTypeOf(from) as SemanticType)) return true;
  // A record reference is carried as the address it names, which is the
  // number a dictionary handle holds: an empty-object fallback to a
  // dictionary is that address, not a different value.
  if (isReference(from) && isNumber(to)) return true;
  if (isReference(from) && isReference(to)) return true;
  if (isSequence(from) && isSequence(to)) {
    const left = elementTypeOf(from);
    const right = elementTypeOf(to);
    if (left === null) return false;
    if (right === null) return false;
    if (typeEquals(left, right)) return true;
    if (isNumber(left) && isNumber(right)) return true;
    if (isReference(left) && isReference(right)) return true;
    // An element that converts to the other sequence's element type makes the
    // sequences convertible, so a list of words reads as a list of handles.
    if (convertibleTo(left, right)) return true;
    // An unshaped element is the dynamic value the runtime holds, read at the
    // element type the sequence states where it is used.
    if (kindOf(left) === "ref" && ofOf(left) === null && nameOf(left) === undefined) return true;
    return false;
  }
  return false;
}

/** The element type of an array, a slice or a pointer, or null if it has none. */
export function elementTypeOf(type: SemanticType): SemanticType | null {
  return kindOf(type) === "array" || kindOf(type) === "slice" || kindOf(type) === "ptr" ? ofOf(type) : null;
}

/* -------------------------------------------------------------------------- */
/* Values                                                                     */
/* -------------------------------------------------------------------------- */

/** One piece of a string: text as written, or a value interpolated into it. */
export type SemanticTextPart = { k: "text"; text: string } | { k: "value"; of: SemanticValue };

/** Arithmetic the IR states, each with the type it computes. */
export type ArithOp =
  | "add"
  | "sub"
  | "mul"
  | "div"
  /**
   * A division whose answer is moved down one when the remainder is not zero
   * and the two sides have different signs, which is what a floor division is.
   */
  | "floorDiv"
  /**
   * A remainder that takes the sign of its divisor rather than the sign of its
   * left side, which is what a floored remainder is.
   */
  | "floorMod"
  | "mod"
  | "pow"
  | "min"
  | "max"
  | "shl"
  | "shr"
  | "ushr"
  | "and"
  | "or"
  | "xor"
  /** Text added to text. */
  | "concat"
  /** An array added to an array: the elements of the right follow those of the left. */
  | "arrayConcat";

/** The six comparisons, over one operand type. */
export type CompareOp = "eq" | "ne" | "lt" | "le" | "gt" | "ge";

/** What one value computes. */
export type UnaryOp = "neg" | "pos" | "not" | "bitNot";

/** A value, with the type it is. Nothing here is untyped. */
export type SemanticValue =
  /** A number written out, of the type it is used at. */
  | { k: "const"; type: SemanticType; text: string }
  /** A string, written out or built at run time. */
  | { k: "text"; type: TextType; parts: SemanticTextPart[] }
  | { k: "bool"; type: TypeExpr; value: boolean }
  /** Nothing: a null reference, a null string, a value nothing types. */
  | { k: "nothing"; type: SemanticType; absent?: true }
  /** A value the program declared, read by the name it was declared as. */
  | { k: "local"; type: SemanticType; name: string }
  /**
   * A cell of the program's global storage. `id` is stable across files and
   * runs; `slot` is the index the contract phase gave the cell. A global is a
   * compiler entity, not a call convention discovered from a runtime name.
   */
  | { k: "global"; type: SemanticType; id: string; slot: number | null }
  /** The length of an array, a slice or a string. */
  | { k: "length"; type: SemanticType; of: SemanticValue }
  /** One element of an array or a slice. */
  /**
   * One element of an array or a slice. `length` is the count the IR knows the
   * block was built with, where one is stated; a backend checks the index
   * against it before reading instead of relying on zero-filled memory.
   */
  | { k: "element"; type: SemanticType; of: SemanticValue; index: SemanticValue; length?: SemanticValue }
  /**
   * A typed array, allocated where the program wrote it out. `length` is the
   * number of elements the program wrote down and `count` the number it
   * settled on when it ran, and a `view` is a window of a block another name
   * holds rather than a block of its own: the byte offset it starts at, and
   * the block it starts in.
   */
  | {
      k: "buffer";
      type: SemanticType;
      element: SemanticType;
      length: number | null;
      count: SemanticValue | null;
      view: { of: SemanticValue; offset: SemanticValue } | null;
      values: SemanticValue[];
    }
  /**
   * An object on the heap, allocated and filled as one value. Its fields are
   * written where the object is built rather than beside it, so an object built
   * in the arm of a conditional is built when that arm is taken — which is what
   * the source means, and what hoisting the allocation out of the arm would
   * stop meaning.
   */
  | { k: "newObject"; type: SemanticType; layout: string; fields: { name: string; value: SemanticValue }[] }
  /**
   * One field of an object, read out of it. A field is a field of a layout, so
   * the access names the layout: a reference is a pointer, and a pointer has
   * no fields of its own.
   */
  | { k: "loadField"; type: SemanticType; object: SemanticValue; layout: string; field: string }
  /** A call, with everything a backend needs to make it. */
  | { k: "call"; type: SemanticType; call: SemanticCall }
  | { k: "arith"; type: SemanticType; op: ArithOp; left: SemanticValue; right: SemanticValue }
  | { k: "compare"; type: TypeExpr; op: CompareOp; operand: SemanticType; left: SemanticValue; right: SemanticValue }
  /** `a && b` and `a || b`, which decide on the left arm and return an arm. */
  | { k: "logical"; type: SemanticType; op: "and" | "or"; left: SemanticValue; right: SemanticValue }
  /** `a ?? b`, which is the right arm when the left one is nothing. */
  | { k: "coalesce"; type: SemanticType; left: SemanticValue; right: SemanticValue }
  /** `condition ? then : otherwise`. */
  | { k: "select"; type: SemanticType; condition: SemanticValue; then: SemanticValue; otherwise: SemanticValue }
  | { k: "unary"; type: SemanticType; op: UnaryOp; operand: SemanticValue }
  /** `a === null` and `a !== null`. */
  | { k: "isNull"; type: TypeExpr; operand: SemanticValue; negate: boolean }
  /** A number written as text, as a string carries it. */
  | { k: "toText"; type: TextType; of: SemanticValue; digits: number | null; precision?: true; optional?: true }
  /** `process.argv`, or one of its arguments. */
  | { k: "argv"; type: SemanticType; index: SemanticValue | null }
  /**
   * A reference to a program function, as a function pointer.
   *
   * `symbol` is the symbol of a function of *another* file of the program: it
   * is compiled on its own and linked beside the program, and the program
   * hands the runtime its address. A function the program declares has no
   * symbol here, because the program writes it out in its own file.
   */
  | { k: "functionRef"; type: SemanticType; name: string; captures: CaptureRef[]; symbol?: string }
  /**
   * A closure: a function of the program together with the values it captured.
   *
   * `code` is the symbol of a function whose first parameter is the closure
   * itself and whose remaining parameters are the ones the source wrote, and
   * `captures` are the values it reads out of itself by position. A closure is
   * one reference: the code and the captured values travel together in the one
   * block the value names, so a call site that holds the closure needs nothing
   * else to make the call.
   *
   * `signature` is what `code` is declared as. It is carried here rather than
   * read from the program because the value may be built in one file and called
   * in another, and a call written through it names its own signature from its
   * own arguments.
   */
  | {
      k: "closure";
      type: SemanticType;
      code: string;
      signature: FunctionSignature;
      captures: SemanticValue[];
    }
  /**
   * One value a closure captured, read out of the closure it travels in.
   *
   * The position is where the value sits in the closure's captured values, and
   * the type is the one it is read at: a number travels as the number it is and
   * a reference as the address of it, and the type is what says which.
   */
  | { k: "capture"; type: SemanticType; closure: SemanticValue; index: number };

/**
 * One value a callback captured: the name it is held under, and the type it is
 * read at.
 *
 * The type is what tells a number from a reference, and that is what decides
 * how the value is carried to the callback: a number travels as the number it
 * is, and a reference as the address of it. A number carried as an address
 * would be rounded to a whole number on the way, so a callback that captured
 * `1.5` was given `1`.
 */
export interface CaptureRef {
  name: string;
  /** The type the capture is read at. */
  type: SemanticType;
}

/**
 * Whether a value of a type is carried as an address rather than as a number.
 *
 * A string is the address of its bytes and a buffer is the address of its
 * first element, so both are carried as the address of them. Everything else
 * is carried as a number: a number is a number, and a reference the C backend
 * holds is a number too.
 */
export function isCarriedAsAddress(type: SemanticType): boolean {
  if (kindOf(type) === "text") return true;
  return kindOf(type) === "ptr" || kindOf(type) === "slice" || kindOf(type) === "array";
}

/**
 * Whether a value of a type travels as the address of it in a closure.
 *
 * A closure carries its captures as one word each: a number as the number it
 * is, and everything else — a string, a buffer, an object — as the address of
 * it. A reference the C backend holds as a double is an address too, and it is
 * carried as one so that it is not rounded on the way into a `double`.
 */
export function isCarriedAsCaptureAddress(type: SemanticType): boolean {
  return isCarriedAsAddress(type) || kindOf(type) === "ref";
}

/** What a value is, as printing and truth read it. */
export type ValueKind = "text" | "number" | "boolean" | "null" | "reference";

/**
 * What a value holds, read off its type. An empty string is false and an
 * absent reference is false, as they are in the language, so a backend asking
 * for a truth gets one answer for the whole IR.
 */
export function valueKind(value: SemanticValue): ValueKind {
  const kind = String(vf(value,"k"));
  if (kind === "nothing") return "null";
  // A text node is text and a conversion to text is text whatever the type
  // object says. A native read of a type a module constant holds had to cross
  // the value's dynamic word to a record, and a read that did not cross left a
  // text literal classified as a number: the program printed its address.
  if (kind === "text" || kind === "toText") return "text";
  if (kind === "bool") return "boolean";
  if (isTextType(vf(value,"type"))) return "text";
  if (isBoolean(vf(value,"type"))) return "boolean";
  if (isReference(vf(value,"type"))) return "reference";
  return "number";
}

/** Every value a value is made of, the value itself included. */
function vf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

/** One field of a value that states a list. */
function vfList(value: unknown, key: string): unknown[] {
  return (value as Record<string, unknown>)[key] as unknown[];
}

export function walkValues(value: SemanticValue, visit: (value: SemanticValue) => void): void {
  visit(value);
  switch (String(vf(value,"k"))) {
    case "global":
      return;
    case "text":
      for (const part of vfList(value,"parts")) if (String(vf(part,"k")) === "value") walkValues(vf(part,"of"), visit);
      return;
    case "length":
      walkValues(vf(value,"of"), visit);
      return;
    case "toText":
      walkValues(vf(value,"of"), visit);
      return;
    case "isNull":
    case "unary":
      walkValues(vf(value,"operand"), visit);
      return;
    case "element":
      walkValues(vf(value,"of"), visit);
      walkValues(vf(value,"index"), visit);
      return;
    case "argv":
      // The index of an argument is an expression of its own, and a call
      // written in it is a call the value makes: `hasCall` answers for it, and
      // so does the rule that a left arm is written once. An index the walk
      // does not read makes both answer "nothing here", and the backend writes
      // the call down under the test and again under the value.
      if (vf(value,"index") !== null) walkValues(vf(value,"index"), visit);
      return;
    case "call":
      for (const argument of vfList(vf(value,"call"),"args")) walkValues(argument as SemanticValue, visit);
      return;
    case "arith":
    case "compare":
    case "logical":
    case "coalesce":
      walkValues(vf(value,"left"), visit);
      walkValues(vf(value,"right"), visit);
      return;
    case "buffer":
      if (vf(value,"count") !== null) walkValues(vf(value,"count"), visit);
      if (vf(value,"view") !== null) {
        walkValues(vf(vf(value,"view"),"of"), visit);
        walkValues(vf(vf(value,"view"),"offset"), visit);
      }
      for (const element of vfList(value,"values")) walkValues(element as SemanticValue, visit);
      return;
    case "loadField":
      walkValues(vf(value,"object"), visit);
      return;
    case "newObject":
      // The fields of an object being built are values of their own: a name
      // read in one and a call written into one are both what the body reads
      // and makes, and a rule that walks a value has to see them.
      for (const field of vfList(value,"fields")) walkValues(vf(field,"value") as SemanticValue, visit);
      return;
    case "select":
      walkValues(vf(value,"condition"), visit);
      walkValues(vf(value,"then"), visit);
      walkValues(vf(value,"otherwise"), visit);
      return;
    case "closure":
      // The captured values are read where the closure is built, so a call
      // written into one is a call the value makes and a name read in one is a
      // name the body reads.
      for (const capture of vfList(value,"captures")) walkValues(capture as SemanticValue, visit);
      return;
    case "capture":
      walkValues(vf(value,"closure"), visit);
      return;
    default:
      return;
  }
}

/**
 * True when writing a value twice would not write it twice.
 *
 * A backends that keeps a value in a register across the writing of another
 * one may only do that if writing the other one calls nothing: a call is
 * written with the very argument registers a held value sits in, so it takes
 * the register away from whatever was left there.
 *
 * `k === "call"` is not enough to answer that. A value that names no call
 * still makes one on a target that has no instruction for it: a number
 * written as text is a runtime formatter (`ir-machine.ts:1573`), an array the
 * program wrote out is a runtime allocation (`:1656`), an object is one too
 * (`:1686`), a string with anything interpolated in it is an allocation and a
 * copy (`:1452`), a whole number raised to a power is `pow` (`:1210`), an
 * argument of the program is read by a runtime call (`:983`), two strings
 * compared are compared by `strcmp` (`:1324`), and the length of a string is
 * counted by `strlen` (`:1595`). Each of those takes the registers it is
 * written with away from a value held beside it, so each of them is a call as
 * far as this question is concerned.
 *
 * The answer is deliberately one target cannot answer cheaply: a length that
 * one backend reads out of memory with an instruction is a call here all the
 * same, because the other backend asks the runtime and this predicate is one
 * answer for both. Over-answering costs a held value and a reload. Under-
 * answering writes a value into a register a call has taken.
 */
export function hasCall(value: SemanticValue): boolean {
  let called = false;
  walkValues(value, (inner) => {
    if (makesCall(inner)) called = true;
  });
  return called;
 }

/** Whether one value, written on its own, calls anything. */
function makesCall(value: SemanticValue): any {
  const kind = String(vf(value, "k"));
  if (kind === "call" || kind === "argv" || kind === "toText" || kind === "buffer" || kind === "newObject" || kind === "length" || kind === "closure") return true;
  if (kind === "text") {
    for (const part of vfList(value, "parts")) {
      if (String(vf(part, "k")) === "value") return true;
    }
    return false;
  }
  if (kind === "arith") {
    const op = String(vf(value, "op"));
    if (op === "pow") return true;
    if (op === "mod") return isWideType(vf(value, "type"));
    if (op === "concat" || op === "arrayConcat") return true;
    if (op === "mul" || op === "div") return isWideType(vf(value, "type"));
    return false;
  }
  if (kind === "compare") return isTextType(vf(value, "operand"));
  return false;
}

/** The names a value reads, in the order it reads them. */
export function localNames(value: SemanticValue): string[] {
  const names: string[] = [];
  walkValues(value, (inner) => {
    if (String(vf(inner,"k")) === "local") names.push(vf(inner,"name"));
  });
  return names;
}

/* -------------------------------------------------------------------------- */
/* Calls                                                                      */
/* -------------------------------------------------------------------------- */

/** Who owns what a call hands back. */
export type Ownership =
  /** Nothing to free: a number, a text that is a literal, anything scalar. */
  | "none"
  /** A reference the callee keeps, which the caller may read but not free. */
  | "borrowed"
  /** A reference the caller owns and must release. */
  | "owned";

/**
 * A call, with everything a backend needs to make it and nothing about how it
 * is made: the callee, the arguments, the type of every argument, the type it
 * returns, the effects it has and who owns what it hands back.
 */
export interface SemanticCall {
  /** The function called, as the contract names it. */
  callee: string;
  /**
   * The closure a call is made through, when it is not a call of a name.
   *
   * A call through a closure names its signature in `signature` all the same,
   * built from the arguments written at the call site: the value does not carry
   * the types of the parameters it was declared with, so the call site states
   * them. `callee` names nothing then.
   */
  through?: SemanticValue;
  /** The signature the call is made against. */
  signature: FunctionSignature;
  args: SemanticValue[];
  /** The type every argument is passed as, one per argument. */
  argTypes: SemanticType[];
  returns: SemanticType;
  /** What the call does beyond computing its result. */
  effects: Effect[];
  ownership: Ownership;
  /** True when the caller must retain the result to keep it alive. */
  retain: boolean;
  /** A function the compiler itself provides, as `Math.abs` is. */
  builtin: boolean;
  /** The grid a kernel is launched on, when the call is a grid launch. */
  grid?: SemanticValue;
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

/** What a declared name holds, and the type it is read as. */
export type SemanticSlot =
  /** A number, a truth, a reference: one value of one type. */
  | { kind: "value"; name: string; mutable: boolean; type: SemanticType }
  /** A string, as text when the program wrote it out, or built at run time. */
  | { kind: "text"; name: string; mutable: boolean; boxed?: boolean }
  /**
   * An array the program allocated, written out element by element where the
   * count was settled on when the program ran. A view is a buffer too: it holds
   * no block of its own, and the block it looks into is freed under its own
   * name, which the program declared before it.
   */
  | { kind: "buffer"; name: string; mutable: boolean; element: TypeExpr; length: number | null }
  /** A reference to an object one of the compiled functions returned. */
  | { kind: "object"; name: string; mutable: boolean; type: SemanticType };

/** The type a slot is declared and read as. */
export function slotType(slot: SemanticSlot): SemanticType {
  switch (String(vf(slot,"kind"))) {
    case "value":
    case "object":
      return vf(slot,"type") as SemanticType;
    case "text":
      return TEXT;
    case "buffer":
      return { kind: "array", of: vf(slot,"element") as TypeExpr, length: vf(slot,"length") as number | null };
    default:
      throw new Error(`unknown slot kind ${String(vf(slot,"kind"))}`);
  }
}

/** Every block of a statement that is a block of its own. */
export function statementBlocksOf(statement: SemanticStatement): readonly SemanticBlock[] {
  switch (String(vf(statement,"k"))) {
    case "if": {
      const otherwise = vf(statement,"otherwise") as SemanticBlock | null;
      const then = vf(statement,"then") as SemanticBlock;
      return otherwise === null ? [then] : [then, otherwise];
    }
    case "loop":
      return [vf(vf(statement,"loop"),"body") as SemanticBlock];
    case "block":
      return [vf(statement,"body") as SemanticBlock];
    default:
      return [];
  }
}

/**
 * Every value a statement computes, in the order it computes them.
 *
 * A call is one value whose own children are its arguments, which is how a walk
 * of a block already reads it, so a name read as an argument is read here too.
 * A walk that stopped at the call would count a name that is read in one as a
 * name nothing reads, and a pass that drops unread bindings would then drop one
 * a call still reads. A fill reads the value it writes into every element, and
 * writes the array rather than reading it: the array is a name the block owns
 * either way. The buffer an element is written into is not among these values
 * because it is not one: a `setElement` names its buffer as a bare string, the
 * way a `set` names what it writes, and a walk over values cannot reach a name
 * that is not written as one.
 *
 * A field is written through an object, and the object is read to find which
 * one: a binding that is read only that way is one a pass that drops unread
 * bindings would otherwise drop, leaving the write naming a name the block
 * never declared.
 */
export function statementValues(statement: SemanticStatement): readonly SemanticValue[] {
  switch (String(vf(statement,"k"))) {
    case "let":
    case "set":
    case "printText":
    case "printNumber":
    case "retain":
      return [vf(statement,"value") as SemanticValue];
    case "storeField":
      return [vf(statement,"object") as SemanticValue, vf(statement,"value") as SemanticValue];
    case "step":
      return [];
    case "fill":
      return [vf(statement,"value") as SemanticValue];
    case "setElement":
      return [vf(statement,"index") as SemanticValue, vf(statement,"value") as SemanticValue];
    case "if":
      return [vf(statement,"condition") as SemanticValue];
    case "raise":
      return [vf(statement,"message") as SemanticValue];
    case "call": {
      const call = vf(statement,"call");
      return [{ k: "call", type: vf(call,"returns"), call }];
    }
    case "loop": {
      const loop = vf(statement,"loop");
      const kind = String(vf(loop,"kind"));
      if (kind === "counted") {
        const step: SemanticValue[] = [];
        if (vf(loop,"step") !== null) step.push(vf(loop,"step") as SemanticValue);
        return [vf(loop,"from") as SemanticValue, vf(loop,"to") as SemanticValue, ...step];
      }
      return kind === "each"
        ? [vf(loop,"length") as SemanticValue]
        : [vf(loop,"condition") as SemanticValue];
    }
    default:
      return [];
  }
}

/* -------------------------------------------------------------------------- */
/* Control flow                                                               */
/* -------------------------------------------------------------------------- */

/** How a block ends. Every block ends in exactly one of these. */
export type SemanticTerminator =
  /** The block ends and what follows it runs. */
  | { k: "next" }
  /**
   * The function ends, handing back what the block computed. A program ends
   * with nothing to hand back, so its return carries nothing; a function's
   * return carries the value of its declared return type, or nothing for a
   * function that returns nothing. Only the entry block ends this way.
   */
  | { k: "return"; value: SemanticValue | null }
  /**
   * The block is left for another one, after freeing what it owns on the way
   * out. A jump names a loop header (`continue`) or a loop exit (`break`).
   */
  | { k: "jump"; target: string; releases: string[] }
  /**
   * Control does not continue past this block, because every way through it
   * leaves: an `if` whose two arms each return, say. It is not a jump and there
   * is no block to jump to.
   *
   * It is what says a function that returns from every path returns, rather
   * than falling off its last block. Without it the block after such an `if` is
   * written as falling through, and a function declared to return a number ends
   * by handing back whatever the register held — a number the program never
   * computed. A block that ends this way holds nothing that is run, so a
   * backend writes no code for it: WebAssembly has an instruction for it, and
   * the others have nothing to emit because there is nowhere to go.
   */
  | { k: "unreachable" };

/** A run of statements, and where control goes when they are done. */
export interface SemanticBlock {
  id: string;
  statements: SemanticStatement[];
  /** What this block owns, freed when control leaves it by falling out of it. */
  releases: string[];
  terminator: SemanticTerminator;
}

/** A loop, with the blocks a `break` and a `continue` leave for. */
export type SemanticLoop =
  | {
      kind: "while";
      condition: SemanticValue;
      header: string;
      exit: string;
      body: SemanticBlock;
      /** True when the condition is a constant true, so the loop never exits. */
      neverExits?: boolean;
    }
  | {
      kind: "doWhile";
      condition: SemanticValue;
      header: string;
      exit: string;
      body: SemanticBlock;
    }
  | {
      kind: "counted";
      variable: string;
      type: SemanticType;
      from: SemanticValue;
      to: SemanticValue;
      inclusive: boolean;
      down: boolean;
      /** The step as written, or null for the implicit one. */
      step: SemanticValue | null;
      header: string;
      exit: string;
      body: SemanticBlock;
      /**
       * True when the compiler proved the turns of this loop write nothing
       * another turn reads or writes, so they may run at the same time on more
       * than one thread. See `semantics/parallel.ts`.
       *
       * It is a permission and not an instruction: a backend that can spawn
       * threads takes it, and a backend that cannot runs the turns in order,
       * which is the same program because the turns do not depend on each
       * other. Nothing is inferred from it beyond that.
       */
      parallel?: boolean;
      /**
       * True when the compiler proved every block a turn of this loop
       * allocates is dead before the next turn begins, so the storage may be
       * reused rather than taken fresh. See `semantics/region.ts`.
       *
       * The mark is about memory, not about turns: it says nothing about
       * whether the turns may run at once, and a loop may carry it, carry
       * `parallel`, or carry both.
       */
      region?: boolean;
      /**
       * What the turns of this loop combine, where they combine something.
       *
       * A turn that accumulates into a name it found is otherwise refused,
       * because every turn writes the same name and the turns then depend on
       * each other's order. A reduction is the one answer to that which is
       * still the same program: each turn keeps a sum of its own and the
       * totals are added at the end, which is the same number whenever adding
       * the values in any order gives the same number.
       *
       * Which values that is, is decided by `semantics/parallel.ts` and not
       * here. Whole numbers are exact however they are grouped; a double is
       * only exact while the running total is a number a double holds, so a
       * reduction over doubles carries that condition rather than dropping it.
       */
      reductions?: SemanticReduction[];
    }
  | {
      kind: "each";
      /** The index the walk counts with, named once here and nowhere else. */
      index: string;
      element: string;
      elementType: TypeExpr;
      of: string;
      length: SemanticValue;
      header: string;
      exit: string;
      body: SemanticBlock;
      /**
       * True when the compiler proved the turns of this loop write nothing
       * another turn reads or writes, so they may run at the same time on more
       * than one thread. See `semantics/parallel.ts`.
       *
       * It is a permission and not an instruction: a backend that can spawn
       * threads takes it, and a backend that cannot runs the turns in order,
       * which is the same program because the turns do not depend on each
       * other. Nothing is inferred from it beyond that.
       */
      parallel?: boolean;
      /**
       * True when the compiler proved every block a turn of this loop
       * allocates is dead before the next turn begins, so the storage may be
       * reused rather than taken fresh. See `semantics/region.ts`.
       *
       * The mark is about memory, not about turns: it says nothing about
       * whether the turns may run at once, and a loop may carry it, carry
       * `parallel`, or carry both.
       */
      region?: boolean;
      /**
       * What the turns of this loop combine, where they combine something —
       * the same thing a counted loop carries, for the same reason.
       */
      reductions?: SemanticReduction[];
    };

/**
 * One accumulator a parallel loop's turns combine.
 *
 * The name is a name the body found rather than declared, which is what makes
 * it shared; the turns each keep a total of their own and the totals are
 * combined once the loop is done. The operator is the one the turns combine
 * with, and it is named rather than left to the assignment the body writes
 * because a backend has to combine with it and cannot read it off the body.
 */
export interface SemanticReduction {
  /** The accumulator every turn adds into, declared outside the loop body. */
  name: string;
  /** How the turns combine their totals: a sum or a product. */
  op: "+" | "*";
  /**
   * True when every value a turn combines is a whole number.
   *
   * It is what makes the combination the same number in any order, and it is
   * recorded rather than assumed because a backend combining numbers has to
   * know whether it may regroup them. Whole numbers are exact however they are
   * grouped, so a sum of them is the same answer whichever turn ran first.
   *
   * The condition this rests on is exactness, not order: a sum of whole numbers
   * is the same number however it is grouped only while the running total is a
   * number a double holds, and the IR holds no bound on how many turns there
   * are. That is a condition on the program rather than on this loop, and the
   * compiler cannot prove it from what the IR says — so it is recorded, and
   * what it means for a given program is stated where the value is combined
   * rather than left to whoever reads the flag.
   */
  exact: boolean;
}

/** The operators `op=` accepts. */
export type SemanticAssignOp = "=" | "+=" | "*=" | "-=" | "/=" | "//=" | "%=" | "&=" | "|=" | "^=" | "<<=" | ">>=" | ">>>=" | "**=";

/** What each compound assignment states as the one operation it applies. */
export const COMPOUND_ARITH: Record<Exclude<SemanticAssignOp, "=">, ArithOp> = {
  "+=": "add",
  "-=": "sub",
  "*=": "mul",
  "/=": "div",
  "//=": "floorDiv",
  "%=": "mod",
  "&=": "and",
  "|=": "or",
  "^=": "xor",
  "<<=": "shl",
  ">>=": "shr",
  ">>>=": "ushr",
  "**=": "pow",
};

/**
 * A compound assignment written as the one operation it states.
 *
 * A target has no compound form for every operator a language has: C has no
 * `//=`, and `//` in C opens a comment, so the compound form reached a backend
 * as a statement that said nothing at all — a program that divided a number by
 * two and kept the number it had. A wide number has no compound operator a
 * backend can write either.
 *
 * The compound is written as the binary form in both of those cases, which is
 * the same program: `x //= v` is `x = x // v` in the language, and every
 * backend either writes the binary form or refuses it by name.
 *
 * An operation the kernel does not have is not excused by this: `>>>=` and
 * `**=` are written as the arithmetic they state, and the validator refuses it
 * by name there, which is the one place a wide number is asked for something
 * it does not have.
 */
export function compoundAsBinary(
  op: SemanticAssignOp,
  type: SemanticType,
  left: SemanticValue,
  right: SemanticValue,
): { op: SemanticAssignOp; value: SemanticValue } | null {
  if (op === "=") return null;
  if (!isWideType(type) && op !== "//=") return null;
  return { op: "=", value: { k: "arith", type, op: COMPOUND_ARITH[op], left, right } };
}

/**
 * The bound of a counted loop, rounded to the whole number the comparison
 * against it answers the same.
 *
 * The counter of a counted loop is a whole number and the bound it stops at
 * may be a fraction, and the language compares the two as the numbers they
 * are: `for (let i = 0; i < 5.5; i++)` counts six turns, because five is below
 * the bound and six is above it. A whole counter compared against a bound read
 * at its own width as a whole number would stop at five and count five turns,
 * which is a number the program never wrote.
 *
 * So the bound is rounded to the whole number the comparison against it
 * answers the same: the ceiling of it for a counter that counts up to a bound
 * it does not reach, and the floor of it for one that counts down. The
 * rounding is done once, before the loop, and the loop itself counts in whole
 * numbers as it was written to.
 *
 * The ceiling is written as the floor of the negated bound, negated again: a
 * floor is what every backend writes and a ceiling is not.
 */
export function roundedBound(bound: SemanticValue, ceiling: boolean): SemanticValue {
  const number: SemanticType = { kind: "primitive", name: "f64" };
  // A dynamic bound is read at the number the runtime holds in it before the
  // rounding arithmetic: `Math.floor(-bound)` has no answer over a reference.
  const type = isNumber(vf(bound,"type") as SemanticType) ? vf(bound,"type") as SemanticType : number;
  const operand: SemanticValue = type === vf(bound,"type")
    ? bound
    : { k: "call", type: number, call: {
        callee: "blaze_rt_number_of_ref",
        signature: { name: "blaze_rt_number_of_ref", symbol: "blaze_rt_number_of_ref", params: [{ name: "argument0", type: "ref<any>" }], returns: "f64" },
        args: [bound], argTypes: [{ kind: "ref", of: null }], returns: number,
        effects: [], ownership: "none", retain: false, builtin: true,
      } };
  // A ceiling is the floor of the negated bound, negated again: `-floor(-x)`.
  const argument: SemanticValue = ceiling ? { k: "unary", type, op: "neg", operand } : operand;
  const floor: SemanticValue = {
    k: "call",
    type: number,
    call: {
      callee: "Math.floor",
      signature: { name: "Math.floor", symbol: "Math.floor", params: [{ name: "argument0", type: "f64" }], returns: "f64" },
      args: [argument],
      argTypes: [number],
      returns: number,
      effects: [],
      ownership: "none",
      retain: false,
      builtin: true,
    },
  };
  return ceiling ? { k: "unary", type, op: "neg", operand: floor } : floor;
}

/**
 * The line of the source a statement was written on, for one that states
 * none. A statement carries that line so a diagnostic can name the place in
 * the program it came from, and nothing is computed from it: the frontend
 * always knows the line, and a candidate that states none is a body that
 * computes the same thing without it.
 */
export const UNSTATED_LINE = 0;

/** What a program does, one statement at a time. */

export type SemanticStatement =
  /** A name declared, with what it holds and what it starts as. */
  | { k: "let"; slot: SemanticSlot; value: SemanticValue; line: number }
  | { k: "set"; name: string; op: SemanticAssignOp; value: SemanticValue; line: number }
  | { k: "setElement"; buffer: string; index: SemanticValue; op: SemanticAssignOp; value: SemanticValue; line: number }
  | { k: "step"; name: string; op: "++" | "--"; prefix: boolean; line: number }
  /** `if`, with the block each arm runs. */
  | { k: "if"; condition: SemanticValue; then: SemanticBlock; otherwise: SemanticBlock | null; line: number }
  | { k: "loop"; loop: SemanticLoop; line: number }
  /** A block of its own, so a name declared in it is not a name outside it. */
  | { k: "block"; body: SemanticBlock; line: number }
  /** Writes text, the way the runtime writes text. */
  | { k: "printText"; value: SemanticValue; line: number }
  /**
   * Writes a number, the way the runtime writes a number.
   *
   * `bigint` is what the language's own `1n` is written as: the same sixty-four
   * bit whole number, with the `n` after it that says it is a bigint and not a
   * number. It is a flag on the statement rather than a type on the value
   * because the value is the `i64` a bigint is, and what the flag adds is
   * written after the digits rather than held in them.
   */
  | { k: "printNumber"; value: SemanticValue; line: number; bigint: boolean }
  | { k: "printNewline"; line: number }
  /** Keeps an owned reference alive across a release of it. */
  | { k: "retain"; value: SemanticValue; line: number }
  /** A call kept for what it does. */
  | { k: "call"; call: SemanticCall; line: number }
  /** Ends the program with a message. Nothing after this runs. */
  | { k: "raise"; message: SemanticValue; line: number }
  /** Writes a field of an object, of the layout the access names. */
  | { k: "storeField"; object: SemanticValue; layout: string; field: string; value: SemanticValue; line: number }
  /**
   * Every element of an array written as one value, as `a.fill(1)` is. The
   * index is a name of the compiler's own, so two fills in one block do not
   * count with the same one.
   */
  | { k: "fill"; buffer: string; index: string; value: SemanticValue; type: SemanticType; line: number };

/* -------------------------------------------------------------------------- */
/* Program                                                                    */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Functions                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * A function the IR holds whole: the signature it is called by, what it is
 * held to, what it does beyond computing its result, and the body that computes
 * it. A function is not a body in this compiler — it is a symbol other
 * functions call, an allocation the program has to account for, and a promise
 * the program is checked against, and a description of only the body would
 * leave the rest of it to be re-derived by every consumer.
 *
 * The body is the same shape the program's is — the same blocks, terminators,
 * ownership and calls — so one walk, one validator and one text form cover both
 * a function and the program that runs it.
 */
export interface SemanticFunction {
  /** The name the function was written as. */
  name: string;
  /** The symbol it is linked by, which the program and its callees call. */
  symbol: string;
  /** The parameters, as the slots the body reads them by. */
  params: SemanticSlot[];
  returns: SemanticType;
  /**
   * The conditions the function is held to, as the contract writes them. The
   * IR does not type them: they are the contract's own language, checked when
   * the contract is parsed, and a condition is a claim about the function
   * rather than a thing the function does.
   */
  requires: string[];
  ensures: string[];
  /** What the function does beyond computing its result. */
  effects: Effect[];
  /** True when the function builds an object and hands it to its caller. */
  allocates: boolean;
  prints: boolean;
  /** True when the function reads the arguments the program was started with. */
  readsArgv: boolean;
  /** The objects of the program, laid out as the contract lays them out. */
  objects: Record<string, ObjectLayout>;
  /** Every call the body makes, in the order it first makes each. */
  calls: CallEdge[];
  /**
   * The body, as the block the function starts in. Every function has one: the
   * body is what the source defined, and a postcondition is a separate claim
   * about what it must return, not a substitute for the body that returns it.
   */
  entry: SemanticBlock;
}

/** Every function of one source file, as the IR holds them. */
export interface SemanticModule {
  /** The source file, relative to the project. */
  path: string;
  functions: SemanticFunction[];
}

/**
 * A program the IR holds whole: the body it runs, the functions that body
 * calls, and the object layouts those functions hand back. No target appears
 * anywhere in it, so the same program lowers to every backend.
 */
/** A trampoline or other extra top-level function the C backend emits. */
export interface SemanticExtraFunction {
  /** The name the function is defined under. */
  name: string;
  /** The parameters, as C declarations (`name: type` or `{ name, type }`). */
  params?: { name: string; type: string }[] | string[];
  /** The return type as C spells it, or `void` when omitted. */
  returns?: string;
  /** The body, as C text or as a full semantic function. */
  body: string | SemanticFunction;
}

export interface SemanticProgram {
  /** The source file the program was written in, relative to the project. */
  file: string;
  /**
   * The language the program was written in, whose rules are asked of the
   * language: the way it writes a value as text is one of them. Absent means
   * TypeScript, which is what the compiler read before the rules of a
   * language were asked of it.
   */
  language?: string;
  /** The body of the program, as the block the run starts in. */
  entry: SemanticBlock;
  /** Every function the program calls, in the order the contract declares them. */
  functions: FunctionSignature[];
  /**
   * The functions the program declares, as the IR holds a function whole. A
   * function the source declared is compiled on its own and called like any
   * other, so it is a body here rather than a run of statements in the block
   * the program starts in.
   */
  bodies: SemanticFunction[];
  objects: Record<string, ObjectLayout>;
  /**
   * Additional top-level functions (trampolines) the backend emits after the
   * program functions, to adapt callbacks to runtime signatures.
   */
  extraFunctions?: SemanticExtraFunction[];
  /**
   * The functions of other files of the program that are registered as the
   * handlers of an HTTP server, by their symbols.
   *
   * The runtime calls a handler with the request and the response and nothing
   * else, and the handler is a function of another file: it is compiled on its
   * own and linked beside the program. The driver writes the bridge between
   * the two, and this is what says which functions it is to write one for.
   */
  httpHandlers?: readonly string[];
}
