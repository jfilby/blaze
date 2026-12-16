/**
 * Module analysis: what one source file declares, imports and runs.
 *
 * A frontend parses a source file into this shape and nothing more. The
 * contract phase (see program.ts) then decides which declarations become
 * contracts, resolves the imports between files and validates the result. The
 * two steps are separate so that a file is parsed once, however many contracts
 * are derived from it.
 *
 * A frontend's own parse of a declaration travels in `handle` and comes back
 * unchanged in `contractFor`, so the phase never has to know a frontend's
 * internal representation.
 */

import type { FunctionContract, PrimitiveTypeName, SourceInput, TypeExpr } from "../core/types.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { ClassTable } from "./typescript-classes.ts";
import type { TypeTable } from "./typescript-types.ts";

/**
 * One import as the source wrote it. `names` is the list of symbols it binds,
 * or null for a language that brings every export into scope unqualified.
 * `default` binds the module's default export under the name it was declared
 * with, which is what `import f from "./x.ts"` asks for; `names` is empty then,
 * because a default import names no export of its own.
 */
export interface ModuleImport {
  specifier: string;
  names: string[] | null;
  default: boolean;
  line: number;
  /** The type names the statement binds, as local name to imported name. */
  types?: ModuleTypeBinding[];
  /**
   * The value names the statement binds under another name, as `import { a as
   * b }` writes: the module exports `a`, and the file reads `b`. The function is
   * still compiled once, by the name it was declared with, and the call is
   * written under that name.
   */
  renames?: ModuleTypeBinding[];
}

/** One type name an import binds, under the name the importing file uses. */
export interface ModuleTypeBinding {
  local: string;
  imported: string;
}

/**
 * A type the file imports from another module.
 *
 * A type is not a value: it is loaded by nothing and linked by nothing, and the
 * statement that names it may be `import type`, which is not a runtime import
 * at all. It still has to reach the file that reads the type, so the module
 * graph follows these beside the imports and binds each name to the declaration
 * the module it names exports.
 */
export interface ModuleTypeImport {
  specifier: string;
  names: ModuleTypeBinding[];
  line: number;
}

/** A function the file declares, exported or not. */
export interface DeclaredFunction {
  name: string;
  exported: boolean;
  params: { name: string; type: TypeExpr }[];
  returns: TypeExpr;
  /** The frontend's own parse of this declaration, opaque to the phase. */
  handle: unknown;
  /**
   * A symbol the frontend lowered from a language construct, such as a class's
   * constructor. It is compiled with the file but it is not an export of it: a
   * user names the class, not the functions the class becomes.
   */
  internal?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Program body                                                               */
/* -------------------------------------------------------------------------- */

/**
 * A value a running program names. A program is not contracted: it is the
 * statements of the entry module, in the order they run, and every function
 * it calls is contracted and compiled like any other. What a contract cannot
 * state is therefore the driver's work, which is why these are statements and
 * expressions of the source language rather than anything about a machine.
 */
export type ProgramValue =
  /** A number, exactly as the source wrote it. */
  | { k: "number"; text: string }
  /** A first-class reference to a cell the runtime holds for a module-level number. */
  | { k: "global"; id: string; slot?: number | null }
  /**
   * A whole number, which is the `i64` a whole number is. The name is the one
   * the program model has always used, and it was a TypeScript spelling that
   * says the opposite of what it means in a language whose whole numbers are
   * whole.
   */
  | { k: "whole"; text: string }
  | { k: "boolean"; value: boolean }
  | { k: "null"; absent?: true }
  /** A string, with the values a template string interpolates. */
  | { k: "text"; parts: ProgramText[] }
  /** A number written as text at a fixed number of digits, as `x.toFixed(2)`. */
  | { k: "fixed"; of: ProgramValue; digits: number; precision?: true }
  /**
   * A buffer written out element by element, as a typed array literal is, and
   * the element type the view it was allocated from states. The view is what
   * says the width, so dropping it left an `Int32Array` lowered as a run of
   * doubles.
   */
  | { k: "buffer"; element: PrimitiveTypeName; values: ProgramValue[] }
  /**
   * A list of texts, as `["openmp", "pthread"]` is.
   *
   * A text is a pointer, and a list of them is a block of pointers: the
   * element type is `text`, which no typed array's element name states, so the
   * literal is a value of its own.
   */
  | { k: "words"; values: ProgramValue[] }
  /**
   * A map or a set built from an iterable, as in `new Map(pairs)`.
   *
   * The entries are the value the source hands over: a list of pairs for a
   * map, a list of values for a set. The program body reads the construction;
   * a backend that cannot walk the source's entries refuses it where it is
   * lowered.
   */
  | { k: "collection"; collection: "map" | "set"; source: ProgramValue }
  /** A list written with a spread, as in `[...values, last]`. */
  | { k: "concat"; parts: ProgramValue[] }
  /**
   * The entries of a map written out, as in `new Map([[`a`, 1], [`b`, 2]])`:
   * each pair is the two values the source wrote between its brackets.
   */
  | { k: "pairs"; entries: { key: ProgramValue; value: ProgramValue }[] }
  /** One entry written between its own brackets, as in `[key, value]`. */
  | { k: "pair"; key: ProgramValue; value: ProgramValue }
  /** One spread element of a list written with `...`. */
  | { k: "spread"; of: ProgramValue }
  /** A block of bytes the program laid out, which the views over it read. */
  | { k: "shared"; count: ProgramValue }
  /** A typed array of a count the program settles on when it runs. */
  | { k: "sized"; element: PrimitiveTypeName; count: ProgramValue }
  /** A window of a block at a byte offset, of a count of elements. */
  | { k: "view"; element: PrimitiveTypeName; of: ProgramValue; offset: ProgramValue; count: ProgramValue }
  /** Every element of an array written as one value, as `a.fill(1)` is. */
  | { k: "fill"; buffer: ProgramValue; value: ProgramValue }
  | { k: "name"; name: string }
  /** `process.argv` and `process.argv.slice(n)`: the command line, optionally
   *  advanced past the first `offset` arguments; `index` names one argument of
   *  it, or `null` names the slice itself (bound as a function parameter at
   *  declaration). */
  | { k: "argv"; index: ProgramValue | null; offset: number }
  /** `name.length`, of a buffer or of a string. */
  | { k: "length"; of: string }
  /** The length of a list written where no name holds it, as `a[0].length`. */
  | { k: "lengthOf"; of: ProgramValue }
  | { k: "element"; buffer: string; index: ProgramValue }
  /** One field of one object a value holds, read out of it. */
  | { k: "field"; object: ProgramValue; field: string }
  /** An object literal, laid out by the program's own layout pass. A field the
   *  literal spreads in with `...` sits in `spreads`, in the order it was
   *  written: the layout pass expands an object literal it spreads, and a
   *  conditional spread expands the literals its arms write. */
  | { k: "object"; fields: { name: string; value: ProgramValue }[]; spreads?: ProgramValue[] }
  | { k: "call"; function: string; args: ProgramValue[] }
  | { k: "binary"; op: ProgramBinaryOp; left: ProgramValue; right: ProgramValue }
  | { k: "unary"; op: ProgramUnaryOp; operand: ProgramValue }
  | { k: "conditional"; condition: ProgramValue; then: ProgramValue; otherwise: ProgramValue }
  /**
   * An arrow function, as a block of statements with parameters.
   *
   * `async` is what the source wrote in front of the arrow. A compiled program
   * runs the body straight through, so the body is the same either way; the
   * flag is what says the value the arrow answers is a promise, which is what
   * `await` unwraps and a caller of it holds.
   */
  | { k: "arrow"; params: { name: string; type: string | null }[]; body: ProgramStatement[]; async?: boolean };

/** The operators a program value may use, as the source language writes them. */
export type ProgramBinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  /** A floor division, as Python writes it. */
  | "//"
  | "%"
  | "**"
  | "<<"
  | ">>"
  | ">>>"
  | "&"
  | "|"
  | "^"
  | "<"
  | "<="
  | ">"
  | ">="
  | "==="
  | "!=="
  | "=="
  | "!="
  | "&&"
  | "||"
  | "??";

export type ProgramUnaryOp = "-" | "+" | "!" | "~";

/** What an assignment does to what it is written on. */
export type ProgramAssignOp = "=" | "+=" | "-=" | "*=" | "/=" | "//=" | "%=" | "&=" | "|=" | "^=" | "<<=" | ">>=" | ">>>=" | "**=";

/** One piece of a string: text as written, or a value interpolated into it. */
export interface ProgramText {
  // The part is one record whichever kind it is: a literal text or a value
  // interpolated into the string. A field that is a dynamic word holds the
  // literal text a text part carries and the value a value part names, so a
  // slice of parts is a slice of pointers rather than a block of unions the
  // dynamic reader has to guess the stride of.
  readonly k: "text" | "value";
  readonly value: any;
}

/**
 * A parameter a program function declares.
 *
 * `default` is the value a call that leaves the parameter out hands over. The
 * parameter is still one the function reads: a shorter arity is a function of
 * the program that fills the defaults where the call is made, exactly as the
 * module's own default wrappers do (see `defaultWrappers` in
 * `typescript.ts`).
 */
export interface ProgramParameter {
  name: string;
  type: string | null;
  default?: ProgramValue;
}

/** A statement a program runs. */
export type ProgramStatement =
  | { kind: "declare"; name: string; mutable: boolean; type: string | null; value: ProgramValue; line: number }
  | { kind: "assign"; name: string; op: ProgramAssignOp; value: ProgramValue; line: number }
  | { kind: "elementAssign"; buffer: string; index: ProgramValue; op: ProgramAssignOp; value: ProgramValue; line: number }
  /** A field of an object written, as `node.left = null` is. */
  | { kind: "fieldAssign"; object: string; field: string; op: ProgramAssignOp; value: ProgramValue; line: number }
  /**
   * `a.fill(x)` written for what it does: every element of the array written as
   * one value. The same spelling bound to a name is an expression, because it
   * hands the array back; this is the statement of it, where there is nowhere to
   * hand it to.
   */
  | { kind: "fill"; buffer: string; value: ProgramValue; line: number }
  | { kind: "update"; name: string; op: "++" | "--"; prefix: boolean; line: number }
  /**
   * `console.log(a, b)` and `process.stdout.write(text)`: the values written
   * out, and whether the line they are written on ends there.
   */
  | { kind: "print"; values: ProgramValue[]; line: number; newline?: boolean }
  | { kind: "if"; condition: ProgramValue; then: ProgramStatement[]; otherwise: ProgramStatement[]; line: number }
  | { kind: "while"; condition: ProgramValue; body: ProgramStatement[]; line: number }
  | { kind: "doWhile"; condition: ProgramValue; body: ProgramStatement[]; line: number }
  | {
      kind: "for";
      variable: string;
      from: ProgramValue;
      to: ProgramValue;
      inclusive: boolean;
      down: boolean;
      type: string | null;
      /** How the index moves, or null for one step the way it travels. */
      step: ProgramValue | null;
      body: ProgramStatement[];
      line: number;
    }
  | { kind: "forOf"; variable: string; of: string; body: ProgramStatement[]; line: number }
  | { kind: "break"; line: number }
  | { kind: "continue"; line: number }
  | { kind: "block"; body: ProgramStatement[]; line: number }
  /** A call kept for what it does, as in `main();`. */
  | { kind: "invoke"; function: string; args: ProgramValue[]; line: number; grid?: ProgramValue }
  /** A function the program declares, which runs when it is called. */
  | {
      kind: "function";
      name: string;
      params: ProgramParameter[];
      body: ProgramStatement[];
      line: number;
      /**
       * The source wrote `async` in front of the function. The body still runs
       * when the function is called, and what the function answers is a
       * promise carrying what its body returns: `await f()` is that value.
       */
      async?: boolean;
    }
  /** What a function hands back, as `return value;` is written. */
  | { kind: "result"; value: ProgramValue; line: number };

/**
 * A function a program declares. The parameters carry the types the source
 * wrote, and a function that reads a name of the scope it is declared in is
 * compiled with that name as a parameter of its own: a program has no
 * environment to close over, and a name it reads is a name it is given.
 */
export interface ProgramFunction {
  name: string;
  params: ProgramParameter[];
  body: ProgramStatement[];
  line: number;
}

/** The statements of a module that run, with the file they were written in. */
export interface ProgramBody {
  file: string;
  statements: ProgramStatement[];
  /**
   * Whether the file's bigints reach past the machine word. A `bigint`
   * annotation is then the wide whole number, as it is in a function of the
   * same file.
   */
  wideBigint?: boolean;
}

/** Everything one source file says about itself. */
export interface ModuleAnalysis {
  /** Project-relative path, so a diagnostic can name the file it came from. */
  path: string;
  imports: ModuleImport[];
  /**
   * The types the file imports from another module. They are not runtime
   * imports: they travel beside the imports so the module graph can bind each
   * name to the declaration the other file writes.
   */
  typeImports?: ModuleTypeImport[];
  /** The interfaces, aliases and imports the file's annotations resolve in. */
  types?: TypeTable;
  /**
   * The classes the file declares, as the lowering read them.
   *
   * A class is a value a name holds: the constructor and the methods are
   * functions of the module that wrote it, and a file that imports the class
   * reads the fields and methods of its instances. The declarations travel
   * beside the imports so the module graph can hand the description to the
   * files that name it — see `bindImportedClasses`.
   */
  classes?: ClassTable;
  functions: DeclaredFunction[];
  /**
   * Every name the file offers, including a value the read cannot settle in
   * place. An import of one resolves to the name; what the name holds is read
   * where it is used.
   */
  exportedNames?: readonly string[];
  /** The name the file exports as its default, or null where it exports none. */
  default: string | null;
  /**
   * The statements the file runs, in order. Only the entry module of a program
   * may have them: a file the program merely imports is a library of
   * functions, and code in it would never run.
   */
  body: ProgramStatement[];
  /** Whether the file's bigints reach past the machine word, so a `bigint`
   *  annotation in a program function is the wide whole number. */
  wideBigint?: boolean;
  /**
   * The top-level values the file offers, in the frontend's own form.
   *
   * A value is not a type: the module that imports the name compiles a function
   * that reads it, and a compiled function has no environment to read the
   * file's scope from. What crosses is the value itself, read where the file
   * that wrote it wrote it. The form is the frontend's own, like a
   * declaration's `handle`, so the phase carries it and never reads it.
   */
  constants?: unknown;
  /**
   * The names the file holds as state rather than as values it wrote out: a
   * top-level value computed by a call, a collection, a counter. A compiled
   * function has no environment, so the name is a cell the runtime holds, and
   * the contract phase carries where it lives.
   */
  state?: ReadonlySet<string>;
  /** The getter each module value is read through, by the value's name. */
  valueGetters?: ReadonlyMap<string, string>;
  /**
   * The type each exported top-level declaration writes, where its value is not
   * a constant the file wrote out.
   *
   * A table built by calls — `export const ABI: readonly Entry[] = [entry(…)]` —
   * is a value the module holds rather than one the file wrote, so what crosses
   * to a file that imports the name is what the declaration *says*: a list of
   * records is a list whose elements `map` walks, and a record is one whose
   * fields a member chain reads.
   */
  valueShapes?: ReadonlyMap<string, unknown>;
  /**
   * What the module offers a file that names it, for a declaration this read
   * could not hold.
   *
   * An export whose body the module refuses is a refusal of that file, and a
   * build stops there. The *signature* is not refused: the file that imports
   * the name reads its calls against exactly the parameters and result this
   * declaration writes, and the link is what tells it so.
   */
  signatures?: DeclaredFunction[];
  /**
   * A declaration this file offers under another name, as `export { f as g }`
   * writes. The declaration is still compiled under the name it was written
   * with; the name a caller imports is the one the list offers.
   */
  exportNames?: readonly { local: string; exported: string }[];
  /**
   * The modules this file offers names from, as `export { a } from "./x.ts"`
   * writes.
   *
   * The names are the other module's: this file compiles nothing of them, and
   * what it offers is the name. A file that imports one resolves it through
   * this list to the module that wrote the function.
   */
  reexports?: readonly {
    specifier: string;
    names: readonly string[];
    /**
     * The names the other module declares, where this one offers them under
     * another: `export { sleep as setTimeout } from "./x.ts"` offers `sleep`
     * as `setTimeout`.
     */
    renames?: readonly { local: string; exported: string }[];
  }[];
  /**
   * True when the read waited for the module graph to link a declaration an
   * import names. The graph reads such a file again once its imports are bound,
   * which is the read that answers what this one deferred.
   */
  awaitingLink?: boolean;
  /**
   * True when the body is only the language's entry guard, which names the
   * entry module and runs nowhere else. Python writes
   * `if __name__ == "__main__":` at the top of a file, and a module the
   * program merely imports runs nothing: the guard is the entry module's
   * alone, and a file that holds nothing else is a library of functions.
   */
  entryGuard?: boolean;
}

/** What one read answers when the frontend reports its refusals instead of throwing. */
export interface ModuleReadAnswer {
  /** What the file declares, imports and runs, read as far as the source allowed. */
  analysis: ModuleAnalysis;
  /** The constructs the read could not carry, each where it was written. */
  refused: readonly Diagnostic[];
  /** The whole number of refusals, including the ones the list cut. */
  count: number;
}

export interface Frontend {
  /**
   * Parses a module. It never contracts anything: a file is parsed once, and
   * the phase asks for a contract per exported function.
   *
   * `entry` says whether this is the module the program starts from. A top-level
   * value in the entry module is a statement the program runs; the same value in
   * a module the program imports is a declaration the module holds, and a file
   * of declarations is a library.
   *
   * `context` is the frontend's own way of carrying what another module says
   * about a type. The module graph reads every file once to learn its imports,
   * binds the type declarations those imports name, and reads the file again
   * with the same table so an imported interface resolves through the module
   * that wrote it. A frontend with no such notion ignores it.
   */
  analyze(source: string, path: string, entry?: boolean, context?: unknown): ModuleAnalysis;

  /**
   * Reads a module and answers the constructs it refused, rather than throwing.
   *
   * A file is read before its imports are linked, and a construct that only
   * waits for a declaration another module writes is refused by that first
   * read. The module graph reads the file again once the imports are bound, so
   * the first read's refusals are provisional: they are the ones the linked
   * read may settle. A frontend that can answer its refusals lets the graph
   * defer the verdict until the read that a build reports — the analysis of a
   * file with a provisional refusal is still what the link is built from. A
   * frontend without this method throws on the first read, which keeps the
   * refusal at the file that earned it.
   */
  read?(source: string, path: string, entry?: boolean, context?: unknown): ModuleReadAnswer;

  /**
   * Contracts one declared function. The contract describes the semantics the
   * function must satisfy, and names no target.
   */
  contractFor(analysis: ModuleAnalysis, declared: DeclaredFunction, input: SourceInput): FunctionContract;

  /**
   * The file names an import specifier may name, relative to the importing
   * file. Resolution is a language question, so the frontend answers it; the
   * phase picks the candidate that exists.
   */
  resolveImport(specifier: string): string[];
  /**
   * Whether a bare specifier names an installed package.
   *
   * Node's `node_modules` is the module system a TypeScript source imports
   * through, and a build reads the package from it. A language whose imports
   * are its own — Nim's `std/math`, Python's `os` — has no such directory, and
   * a bare specifier there is the language's import rather than a package.
   */
  readonly packages?: boolean;
}
