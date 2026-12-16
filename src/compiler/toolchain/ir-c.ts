function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

/**
 * Lowering a function's semantic IR to C.
 *
 * This is the half of the boundary a model does not work: a build resolves the
 * IR of a function, validates it against the contract, and lowers it here.
 * Register allocation, instruction selection, the calling convention and the
 * stack are then the C compiler's, so no register, offset or instruction is
 * ever a choice anything else makes, and none is written here either.
 *
 * The C is the compiler's own, not text a model supplied, so it may use what a
 * program needs: the maths library for a power and a floor. What it may not do
 * is define a second function — the object is linked beside the other objects
 * of the program, and the linker is what resolves what it calls.
 */

import { stat, writeFile } from "../core/platform.ts";
import { CompilerError } from "../core/errors.ts";
import { inspectObject } from "./assembler.ts";
import { run } from "../core/process.ts";
import { symbolOf } from "../semantics/contract.ts";
import type { BuildMode, FunctionContract, FunctionParam, FunctionSignature, TargetSpec } from "../core/types.ts";
import { contractText, parseType } from "../semantics/contract.ts";
import { ARGV_LENGTH, PROMISE_REJECT, PROMISE_RESOLVE, builtinFor } from "../semantics/builtins.ts";
import {
  elementTypeOf,
  isBoolean,
  isCarriedAsAddress,
  isCarriedAsCaptureAddress,
  isFloat,
  isInteger,
  isNumber,
  isReference,
  isUnsigned,
  isWideType,
  isTextType,
  isSequence,  slotType,
  typeEquals,
  valueKind,
  type CaptureRef,
  type SemanticBlock,
  type SemanticCall,
  type SemanticFunction,
  type SemanticLoop,
  type SemanticReduction,
  type SemanticSlot,
  type SemanticStatement,
  type SemanticTextPart,
  type SemanticType,
  type SemanticValue,
  type ValueKind,
  typeText,
} from "../core/semantic-ir.ts";
import { cDeclarationType, cObjectDeclarations } from "./linker.ts";
import { C_KEYWORDS, cEscape, cHeaderNames, cLiteral, cMacroNames, cMemberName, cOperator, cStringLiteral, cSymbolName } from "./c-names.ts";
import { NameScope } from "./names.ts";
import { DEFAULT_ALIGNMENT, RUNTIME_NAME, RUNTIME_SYMBOLS } from "../runtime/abi.ts";
import { assemblyOptions, cTargetOptions } from "../core/target.ts";
import {
  assembleCommand,
  compileCommand,
  loweringOptionsFor,
  threadingOptionsFor,
  toolchainFor,
} from "../core/toolchain.ts";
import { entryIsParallel } from "../semantics/parallel.ts";

/**
 * The C a closure is, written in every function that builds or reads one.
 *
 * A closure is one managed block: the address of the code that enters it, and
 * the values it captured, one word each. The block is what the value is, so a
 * closure travels as one reference however many values it holds, and a call
 * site that never saw the declaration can still enter it.
 *
 * The captured array is written with one element so that the block has room for
 * one without a second allocation; a closure that captured more is given a
 * block whose size says so.
 */
const CLOSURE_TYPES = `/* A closure: the code that enters it, and the values it captured. */
typedef struct blaze_fn_capture_s {
  void* pointer;
  double number;
} blaze_fn_capture_t;

typedef struct blaze_fn_closure_s {
  void* code;
  blaze_fn_capture_t captured[1];
} blaze_fn_closure_t;`;

const NUMBER: SemanticType = { kind: "primitive", name: "f64" };
const USIZE: SemanticType = { kind: "primitive", name: "usize" };
const TEXT = { kind: "text" } as const;

/**
 * The HTTP adapter's entry points, as the C that calls them declares them.
 *
 * The adapter is the runtime's own, and it is linked beside the program: a
 * function of a module that serves HTTP calls into it, and the declarations
 * are written here rather than read from a header, because the header is the
 * runtime's and this is the compiler's.
 */
const HTTP_EXTERNS: Record<string, string> = {
  blaze_http_req_path: "const char *blaze_http_req_path(void *)",
  blaze_http_req_method: "const char *blaze_http_req_method(void *)",
  blaze_http_req_header: "const char *blaze_http_req_header(void *, const char *)",
  blaze_http_req_body: "const char *blaze_http_req_body(void *, size_t *)",
  blaze_http_resp_status: "void blaze_http_resp_status(void *, uint16_t)",
  blaze_http_resp_header: "void blaze_http_resp_header(void *, const char *, const char *)",
  blaze_http_resp_body: "void blaze_http_resp_body(void *, const unsigned char *, size_t)",
  blaze_http_resp_complete: "void blaze_http_resp_complete(void *)",
};

/** The C a value of this type is declared as. A string is a C string. */
function declaredType(type: SemanticType | null): string {
  if (type === null || isTextType(type)) return "const char*";
  return cDeclarationType(type);
}

/** True for a type C carries as one pointer. */
function pointerForm(type: SemanticType | null): boolean {
  return type !== null && (isTextType(type) || isReference(type) || isSequence(type));
}

/**
 * The text of the zero a value of this type compares against.
 *
 * A value the language can hold as one of two things is asked whether it holds
 * either, and the absence of it is the zero of the C representation the value
 * is *carried* in — not the zero of C. An unshaped reference is a handle, and a
 * handle here is a `double`, so its absence is `0.0`; a text and a shaped
 * reference are pointers, and their absence is `NULL`. Comparing a `double`
 * with `NULL` is not C at all.
 */
function absenceOf(type: SemanticType | null): string {
  if (type === null) return "NULL";
  if (isWideType(type)) {
    // A wide number is four limbs, so its absence is all of them zero: `NULL`
    // is a pointer and a struct is not one, and a value the source left out is
    // the zero of the width it was declared at.
    const wide = String(fieldOf(type,"name")) === "i256" ? "blaze_i256" : "blaze_u256";
    return `(${wide}){0x0ULL, 0x0ULL, 0x0ULL, 0x0ULL}`;
  }
  if (isNumber(type) || isBoolean(type)) return "0.0";
  if (String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) return "0.0";
  if (String(fieldOf(type,"kind")) === "mask") return "0.0";
  return "NULL";
}

/**
 * The C word a nothing value is written as. A dynamic value written as `null`
 * is the boxed null handle the String conversion renders as null; an absence
 * the source left out, such as an unwritten optional field, is undefined, the
 * raw zero word, which renders as undefined. Other types have one zero.
 */
function nothingOf(value: SemanticValue, type: SemanticType | null): string {
  const unshaped = type !== null && String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined;
  if (unshaped && fieldOf(value,"absent") === true) return "0.0";
  if (unshaped) return `${RUNTIME_NAME}_box_null()`;
  return absenceOf(type);
}

/**
 * The compound assignment as C spells it. C has no `>>>=` — an unsigned right
 * shift is `>>=` over an unsigned type, which is what the binary form already
 * lowers to, so it is the same here. `**=` is handled by the caller, which
 * spells a power out as `pow`.
 */
function cAssignOp(op: string): string {
  if (op === ">>>=") return ">>=";
  return op;
}

/**
 * The text a value is written out as, when the emitter is the one writing it:
 * a constant of the text type, and a text whose parts are all written out,
 * which `text` below folds into one literal. Null when the program builds the
 * string while it runs, which is the only case whose length is not a number
 * the emitter can write down.
 *
 * What the C string such a value becomes is its bytes up to a NUL, because
 * that is where the C string ends: an embedded NUL is written as `\000`, so it
 * terminates the literal and is not one of the characters counted.
 */
function literalText(value: SemanticValue): string | null {
  if (String(fieldOf(value,"k")) === "const" && isTextType(fieldOf(value,"type"))) return fieldOf(value,"text");
  if (String(fieldOf(value,"k")) === "text" && (fieldOf(value,"parts") as SemanticTextPart[]).every((part) => String(fieldOf(part,"k")) === "text")) {
    return (fieldOf(value,"parts") as { k: "text"; text: string; }[]).map((part) => (String(fieldOf(part,"k")) === "text" ? part.text : "")).join("");
  }
  return null;
}

/**
 * Whether a value the `for` of a loop writes down has to be bound to a name of
 * its own above it.
 *
 * A name the IR already bound is what the `for` would read, and a value the IR
 * wrote out is a literal the `for` would read, so neither is worth a slot and a
 * copy — the C compiler makes that copy and removes it for itself. A call, a
 * load or a length is computed again on every turn, and `optimize-ir` has
 * already lifted the ones it may lift above the loop as names, so what arrives
 * here is a value it could not lift: a bound that reads something the body
 * writes, which is not the same value on every turn.
 */
function readEveryTurn(value: SemanticValue): boolean {
  return String(fieldOf(value,"k")) !== "local" && String(fieldOf(value,"k")) !== "const";
}

/**
 * What a generated C function already occupies: the C it compiles against. The
 * two names `Math.round` binds are in it as well, because they are written
 * down rather than counted and a program is free to call a variable either of
 * them.
 */
const TAKEN: Record<string, true> = {
  ...C_KEYWORDS,
  ...cHeaderNames(),
  ...cMacroNames(),
  ...RUNTIME_SYMBOLS,
  blaze_operand: true,
  blaze_rounded: true,
};

function backendError(message: string, detail?: string): CompilerError {
  return new CompilerError("LinkError", "link", message, detail, "", "", "");
}

/** A C parameter list, including hidden lengths without colliding with source names. */
function cParameterList(params: readonly FunctionParam[]): string {
  const names = new NameScope((name) => cEscape(name, TAKEN));
  return params.flatMap((param) => {
    const type = parseType(fieldOf(param,"type"));
    const name = names.declare(String(fieldOf(param,"name")), type);
    const base = `${declaredType(type)} ${name}`;
    if (isSequence(type)) {
      return [base, `${declaredType(USIZE)} ${names.reserve(`${name}_length`)}`];
    }
    return [base];
  }).join(", ");
}

function pad(depth: number): string {
  return "  ".repeat(depth);
}

/** The operator each operation the IR states is spelled with in C. */
const ARITHMETIC_OPERATORS: Record<string, string> = {
  add: "+",
  sub: "-",
  mul: "*",
  div: "/",
  mod: "%",
  shl: "<<",
  shr: ">>",
  ushr: ">>",
  and: "&",
  or: "|",
  xor: "^",
};

const COMPARE_OPERATORS: Record<string, string> = {
  eq: "==",
  ne: "!=",
  lt: "<",
  le: "<=",
  gt: ">",
  ge: ">=",
};


/**
 * The maths builtin each source name lowers to. `Math.round` is a half rounded
 * up, and a value that rounds to zero from below keeps its sign, which is what
 * the source language does and what a C `round` rounds away.
 *
 * Every maths builtin the language names is here, so that this backend can
 * lower what the machine backend refuses: a build that falls back to it asks
 * it for a function the machine backend would not write, and a builtin it does
 * not know is a function the fallback cannot lower either.
 */
/**
 * The host services the compiler's adapter asks for, as the C call each one is.
 *
 * The names are the builtins the frontend writes and the arguments are the
 * pointers and numbers the ABI takes: a file write appends the flag it was
 * written with, and a question about a path answers the number the runtime
 * already does.
 */
/**
 * The host services a function may call, as the C each one is.
 *
 * A function rather than a table of arrows: a compiled function owns no
 * module object, and a table of closures read by name is one it cannot carry.
 */
function hostCall(name: string, args: string[]): string | null {
  if (name === "fs.readFileSync") return `blaze_rt_file_read(${args[0]}, ${args[1]})`;
  if (name === "fs.writeFileSync") return `blaze_rt_file_write(${args[0]}, ${args[1]}, 0.0)`;
  if (name === "fs.appendFileSync") return `blaze_rt_file_write(${args[0]}, ${args[1]}, 1.0)`;
  if (name === "fs.existsSync") return `blaze_rt_file_exists(${args[0]})`;
  if (name === "fs.fileSizeSync") return `blaze_rt_file_size(${args[0]})`;
  if (name === "fs.fileKindSync") return `blaze_rt_file_kind(${args[0]})`;
  if (name === "fs.mkdirSync") return `blaze_rt_dir_make(${args[0]}, ${args[1]})`;
  if (name === "fs.rmSync") return `blaze_rt_file_remove(${args[0]}, ${args[1]})`;
  if (name === "fs.renameSync") return `blaze_rt_file_rename(${args[0]}, ${args[1]})`;
  if (name === "fs.copyFileSync") return `blaze_rt_file_copy(${args[0]}, ${args[1]})`;
  if (name === "fs.dirCountSync") return `blaze_rt_dir_count(${args[0]})`;
  if (name === "fs.dirNameSync") return `blaze_rt_dir_name(${args[0]}, ${args[1]})`;
  if (name === "fs.dirIsDirSync") return `blaze_rt_dir_is_dir(${args[0]}, ${args[1]})`;
  if (name === "process.cwd") return `blaze_rt_current_dir()`;
  if (name === "process.pid") return `blaze_rt_process_id()`;
  if (name === "os.tmpdir") return `blaze_rt_temp_dir()`;
  if (name === "os.platform") return `blaze_rt_host_platform()`;
  if (name === "os.arch") return `blaze_rt_host_arch()`;
  if (name === "crypto.randomUUID") return `blaze_rt_random_uuid()`;
  if (name === "fs.fsyncPath") return `blaze_rt_file_sync(${args[0]})`;
  if (name === "timers.sleepMs") return `(blaze_rt_sleep_ms(${args[0]}), 1.0)`;
  if (name === "exec.new") return `blaze_rt_command_new()`;
  if (name === "exec.arg") return `blaze_rt_command_arg(${args[0]}, ${args[1]})`;
  if (name === "exec.cwd") return `blaze_rt_command_cwd(${args[0]}, ${args[1]})`;
  if (name === "exec.env") return `blaze_rt_command_env(${args[0]}, ${args[1]}, ${args[2]})`;
  if (name === "exec.input") return `blaze_rt_command_input(${args[0]}, ${args[1]})`;
  if (name === "exec.maxOutput") return `blaze_rt_command_max_output(${args[0]}, ${args[1]})`;
  if (name === "exec.run") return `blaze_rt_command_run(${args[0]}, ${args[1]})`;
  if (name === "exec.signal") return `blaze_rt_command_signal(${args[0]})`;
  if (name === "exec.errno") return `blaze_rt_command_errno(${args[0]})`;
  if (name === "exec.timedOut") return `blaze_rt_command_timed_out(${args[0]})`;
  if (name === "exec.stdout") return `blaze_rt_command_stdout(${args[0]})`;
  if (name === "exec.stderr") return `blaze_rt_command_stderr(${args[0]})`;
  if (name === "exec.free") return `(blaze_rt_command_free(${args[0]}), 1.0)`;
  if (name === "env.count") return `blaze_rt_env_count()`;
  if (name === "env.at") return `blaze_rt_env_at(${args[0]})`;
  if (name === "os.cpuCount") return `blaze_rt_cpu_count()`;
  return null;
}

function builtinExpression(name: string, args: string[]): string {
  const host = hostCall(name, args);
  if (host !== null) return host;
  if (name === "blaze_pointer_of_handle") return `(double)(uintptr_t)(blaze_pointer_of_handle(${args[0]}))`;
  if (name === "blaze_rt_pointer_or_handle") return `${RUNTIME_NAME}_pointer_or_handle(${args[0]})`;
  switch (name) {
    case "require":
      // The module a program requires is a namespace the compiler reads the
      // calls out of; the handle itself is nothing.
      return "0.0";
    case "Math.abs":
      return `fabs(${args[0]})`;
    case "Math.sqrt":
      return `sqrt(${args[0]})`;
    case "Math.log10":
      return `log10(${args[0]})`;
    case "Math.log":
      return `log(${args[0]})`;
    case "isNaN":
      return `({ double blaze_nan = ${args[0]}; blaze_nan != blaze_nan ? 1 : 0; })`;
    case "parseFloat":
      return `strtod(${args[0]}, NULL)`;
    case "Math.imul":
      return `((double)(int32_t)((uint32_t)(int32_t)(${args[0]}) * (uint32_t)(int32_t)(${args[1]})))`;
    case "Math.pow":
      return `pow(${args[0]}, ${args[1]})`;
    case "Math.sign":
      return `({ double blaze_sign = ${args[0]}; blaze_sign > 0.0 ? 1.0 : blaze_sign < 0.0 ? -1.0 : blaze_sign; })`;
    case "Math.floor":
      return `floor(${args[0]})`;
    case "Math.trunc":
      return `trunc(${args[0]})`;
    case "Math.ceil":
      return `ceil(${args[0]})`;
    case "tl.math.exp":
      return `exp(${args[0]})`;
    case "tl.math.log":
      return `log(${args[0]})`;
    case "tl.math.sin":
      return `sin(${args[0]})`;
    case "tl.math.cos":
      return `cos(${args[0]})`;
    case "tl.program_id":
      return `(blaze_triton_block_index)`;
    case "tl.load":
      return `((${args.length > 1 ? args[1] : "1.0"}) ? (*((double*)(${args[0]}))) : 0.0)`;
    case "tl.store":
      return `(*((double*)(${args[0]}) = ${args[1]}, 0.0)`;
    case "tl.arange":
      return `(0.0)`;
    case "Math.fround":
      return `((double)(float)(${args[0]}))`;
    case "Math.random":
      // The runtime's own random is what a program body is given, so a module
      // function and a program body answer the same call the same way.
      return `${RUNTIME_NAME}_random()`;
    // The pending failure of a call, which a `try` block reads: the failure is
    // cleared before the body runs, and the arm runs when one is pending.
    case "blaze_error_clear":
      return `(blaze_error_clear(), 0.0)`;
    case "JSON.get":
      // One field of a dynamic object: the object is the handle it is carried
      // in, and the field is the text it is spelled with.
      return `${RUNTIME_NAME}_json_get(${args[0]}, ${args[1]})`;
    case "JSON.typeof":
      // The name `typeof` answers for a value the read could not type: the
      // runtime holds the kind, and a value it does not hold is a number or a
      // text.
      return `${RUNTIME_NAME}_type_of(blaze_value_from_dynamic(${args[0]}))`;
    case "envGet":
      return `${RUNTIME_NAME}_env_get(${args[0]})`;
    case "readTextFile":
      return `${RUNTIME_NAME}_file_read_text(${args[0]}, ${args[1]})`;
    case "syncFile":
      return `${RUNTIME_NAME}_file_sync(${args[0]})`;
    case "hostPlatformName":
      return `${RUNTIME_NAME}_host_platform()`;
    case "hostArchName":
      return `${RUNTIME_NAME}_host_architecture()`;
    case "runCommand":
      return `${RUNTIME_NAME}_process_run(${args[0]}, ${args[1]}, ${args[2]}, ${args[3]})`;
    case "streamIsTTY":
      return `${RUNTIME_NAME}_stream_is_tty(${args[0]})`;
    case "setExitCode":
      return `(${RUNTIME_NAME}_set_exit_code(${args[0]}), 0.0)`;
    case "exitCode":
      return `${RUNTIME_NAME}_exit_code()`;
    case "readLine":
      return `${RUNTIME_NAME}_read_line()`;
    case "cwdPath":
      return `${RUNTIME_NAME}_cwd()`;
    case "hostProcessId":
      return `${RUNTIME_NAME}_process_id()`;
    case "processId":
      return `${RUNTIME_NAME}_process_id()`;
    case "cpuCount":
      return `${RUNTIME_NAME}_cpu_count()`;
    case "sleepMs":
      return `(${RUNTIME_NAME}_sleep_ms(${args[0]}), 0.0)`;
    case "removePath":
      return `${RUNTIME_NAME}_path_remove(${args[0]}, ${args[1]})`;
    case "appendPath":
      return `${RUNTIME_NAME}_file_append(${args[0]}, ${args[1]})`;
    case "copyPath":
      return `${RUNTIME_NAME}_file_copy(${args[0]}, ${args[1]})`;
    case "makeDir":
      return `${RUNTIME_NAME}_dir_make(${args[0]}, 1.0)`;
    case "renamePath":
      return `${RUNTIME_NAME}_path_rename(${args[0]}, ${args[1]})`;
    case "dirList":
      return `${RUNTIME_NAME}_dir_list(${args[0]})`;
    case "pathKind":
      return `${RUNTIME_NAME}_path_kind(${args[0]})`;
    case "fileSize":
      return `${RUNTIME_NAME}_file_size(${args[0]})`;
    case "fs.existsSync":
      return `(${RUNTIME_NAME}_path_exists(${args[0]}) != 0.0 ? 1.0 : 0.0)`;
    case "fs.writeFileSync":
      // The file is written and the answer is the bytes written, which a
      // statement drops: the comma expression keeps the call and answers zero.
      return `(${RUNTIME_NAME}_file_write(${args[0]}, ${args[1]}, 0.0), 0.0)`;
    case "process.env":
      // The environment variable a module function reads is the runtime's to
      // ask for: the name is the text it is spelled with, and the answer is
      // the text it is set to, empty where it is not set at all.
      return `${RUNTIME_NAME}_env_get(${args[0]})`;
    case "process.stderr.write":
      // The error stream is the runtime's own, and a program writes there
      // through the entry that flushes the output it has already written.
      return `${RUNTIME_NAME}_print_error_text(${args[0]})`;
    case "stdoutWrite":
      return `(${RUNTIME_NAME}_print_text(${args[0]}), 0.0)`;
    case "hostArgumentCount":
      return `${RUNTIME_NAME}_host_argument_count()`;
    case "hostArgument":
      return `${RUNTIME_NAME}_host_argument(${args[0]})`;
    case "Date.parse":
      // A date text read back to the milliseconds it names since the epoch,
      // NaN where the text names none, which is the runtime's own reading.
      return `${RUNTIME_NAME}_date_parse(${args[0]})`;
    case "posix.dirname":
      return `${RUNTIME_NAME}_path_dirname(${args[0]})`;
    case "posix.normalize":
      return `${RUNTIME_NAME}_path_normalize(${args[0]})`;
    case "posix.extname":
      return `${RUNTIME_NAME}_path_extname(${args[0]})`;
    case "posix.join":
      return args.length >= 3
        ? `${RUNTIME_NAME}_path_join(${RUNTIME_NAME}_path_join(${args[0]}, ${args[1]}), ${args[2]})`
        : `${RUNTIME_NAME}_path_join(${args[0]}, ${args[1]})`;
    case "process.hrtime.bigint":
      // The reading is the runtime's, and it is a whole number of nanoseconds:
      // a duration measured over two readings is the difference of two whole
      // numbers.
      return `${RUNTIME_NAME}_monotonic_ns()`;
    case "blaze_had_error":
      return `(blaze_had_error())`;
    case "blaze_last_error":
      // The message of the failure is a text, and a reference is a pointer.
      return `((void*)blaze_last_error())`;
    // The value an `await` reads out of a promise, and the promise an async
    // function answers on its way out. The handle is the address the runtime
    // holds the promise in, carried as the number a value is.
    case "Promise.await":
      return `blaze_promise_await(blaze_value_from_dynamic(${args[0]}))`;
    case "Promise.await.text":
      return `blaze_promise_await_text(blaze_value_from_dynamic(${args[0]}))`;
    case "Promise.await.whole":
      return `(long long)blaze_promise_await(blaze_value_from_dynamic(${args[0]}))`;
    case "Promise.await.bool":
      return `(blaze_promise_await(blaze_value_from_dynamic(${args[0]})) != 0.0)`;
    case "Promise.await.value":
      return `blaze_dynamic_from_value(blaze_promise_await_value(blaze_value_from_dynamic(${args[0]})))`;
    case "Promise.await.nothing":
      return `(blaze_promise_await_nothing(blaze_value_from_dynamic(${args[0]})), 0.0)`;
    case "Promise.resolve":
      return `blaze_dynamic_from_value(blaze_promise_resolved_number(${args[0] ?? "0.0"}))`;
    case "Promise.resolve.text":
      return `blaze_dynamic_from_value(blaze_promise_resolved_text(${args[0]}))`;
    case "Promise.resolve.bool":
      return `blaze_dynamic_from_value(blaze_promise_resolved_number((${args[0]}) ? 1.0 : 0.0))`;
    case "Promise.resolve.value":
      return `blaze_dynamic_from_value(blaze_promise_resolved_value(${args[0]}))`;
    case "Promise.resolve.nothing":
      return `blaze_dynamic_from_value(blaze_promise_resolved_null())`;
    // The older settle names remain for stored IR. Current executor calls use
    // the source-impossible names handled by call() below.
    case "Promise.settle":
      return `blaze_dynamic_from_value(blaze_promise_settled_number(${args[0]}))`;
    case "Promise.settle.text":
      return `blaze_dynamic_from_value(blaze_promise_settled_text(${args[0]}))`;
    case "Promise.settle.bool":
      return `blaze_dynamic_from_value(blaze_promise_settled_number((${args[0]}) ? 1.0 : 0.0))`;
    case "Promise.settle.value":
      return `blaze_dynamic_from_value(blaze_promise_settled_value(${args[0]}))`;
    case "Promise.settle.nothing":
      return `blaze_dynamic_from_value(blaze_promise_settled_null())`;
    case "Promise.reject":
      return `blaze_dynamic_from_value(blaze_promise_rejected(${args[0]}))`;
    case "Promise.failed":
      return `blaze_promise_failed(blaze_value_from_dynamic(${args[0]}))`;
    // The message a failure carries, read as the failure is handled: the
    // pending error flag is what an async function's own promise settles on, so
    // an arm that took the failure clears it here, exactly as the arm of a
    // `catch` block does.
    case "Promise.message":
      return `({ const char* blaze_message = blaze_promise_message(blaze_value_from_dynamic(${args[0]})); blaze_error_clear(); blaze_message; })`;
    // The whole numbers: a magnitude, a smaller, a larger, and the three
    // roundings that answer a whole number. The `Math` builtins above answer a
    // fraction, and a whole number is written as one, so each of these is the
    // fraction one cast to the whole number it is.
    //
    // The operands are bound first: an argument may be a call, and one written
    // into the argument list would run once per mention rather than once per
    // operation.
    case "whole.abs":
      return `({ long long blaze_operand = (long long)(${args[0]}); (long long)(blaze_operand < 0 ? -blaze_operand : blaze_operand); })`;
    case "whole.min":
      return `({ long long blaze_left = (long long)(${args[0]}); long long blaze_right = (long long)(${args[1]}); (long long)(blaze_left < blaze_right ? blaze_left : blaze_right); })`;
    case "whole.max":
      return `({ long long blaze_left = (long long)(${args[0]}); long long blaze_right = (long long)(${args[1]}); (long long)(blaze_left > blaze_right ? blaze_left : blaze_right); })`;
    case "whole.floor":
      return `((long long)floor(${args[0]}))`;
    case "whole.ceil":
      return `((long long)ceil(${args[0]}))`;
    case "whole.trunc":
      return `((long long)trunc(${args[0]}))`;
    case "Math.round":
      // The argument is read twice, so it is bound: a value the IR calls is a
      // call that would otherwise run twice.
      return `({ double blaze_operand = ${args[0]}; double blaze_rounded = floor(blaze_operand + 0.5); (blaze_rounded == 0.0 && blaze_operand < 0.0) ? -0.0 : blaze_rounded; })`;
    case "blaze_rt_number_same":
      return `blaze_rt_number_same(blaze_value_from_dynamic(${args[0]}), blaze_value_from_dynamic(${args[1]}))`;
    case "blaze_rt_to_number":
      return `blaze_rt_to_number(${args[0]})`;
    case "blaze_rt_number_of_ref":
      return `blaze_rt_number_of_ref(blaze_value_from_dynamic(${args[0]}))`;
    case "blaze_rt_text_length":
      // The builtin takes the text itself, which is the C string it already
      // is: boxing it as a dynamic value asks the registry for a handle only
      // to unbox it again, and the call was written with a pointer.
      return `((double)blaze_rt_text_length(${args[0]}))`;
    case "blaze_rt_text_slice":
      return `blaze_rt_text_slice(${args[0]}, (long long)(${args[1]}), (long long)(${args[2]}))`;
    case "blaze_rt_object_get_from_handle":
      return `blaze_rt_object_get_from_handle(${args[0]}, ${args[1]})`;
    case "blaze_rt_object_set_from_handle":
      return `blaze_rt_object_set_from_handle(${args[0]}, ${args[1]}, ${args[2]})`;
    case "encodeURIComponent":
      return `blaze_rt_encode_uri_component(${args[0]})`;
    case "process.execPath":
      return `${RUNTIME_NAME}_exec_path()`;
    case "blaze_rt_as_int_n":
      return `blaze_rt_as_int_n(${args[0]}, ${args[1]})`;
    case "blaze_rt_as_uint_n":
      return `blaze_rt_as_uint_n(${args[0]}, ${args[1]})`;
    case "blaze_rt_global_get":
      return `blaze_number_of_value(blaze_rt_global_get(${args[0]}))`;
    case "blaze_rt_global_set":
      return `blaze_number_of_value(blaze_rt_global_set(${args[0]}, blaze_value_number(${args[1]})))`;
    case "blaze_rt_global_post_inc":
      return `blaze_number_of_value(blaze_rt_global_post_inc(${args[0]}))`;
    case "blaze_rt_global_post_dec":
      return `blaze_number_of_value(blaze_rt_global_post_dec(${args[0]}))`;
    case "blaze_rt_now_ms":
      return `blaze_rt_now_ms()`;
    case "blaze_rt_timestamp_iso":
      return `blaze_rt_timestamp_iso()`;
    case "blaze_rt_string_new":
      return `blaze_rt_string_new((const unsigned char*)(${args[0]}), (size_t)(${args[1]}))`;
    case "TextEncoder.encode":
      return `((unsigned char*)blaze_rt_text_bytes(${args[0]}))`;
    case "blaze_rt_view_load_float":
      return `blaze_rt_view_load_float((const unsigned char*)(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_view_store_float":
      return `blaze_rt_view_store_float((unsigned char*)(${args[0]}), ${args[1]}, ${args[2]}, ${args[3]})`;
    // A record copied, and a field of it written: `{ ...node, name }` is the
    // block of `node` copied, with the one written field set at the offset and
    // kind the record's layout states. The copy keeps the layout, so the value
    // reads through the shape the base did, and the answer is the handle a
    // reference is carried in.
    case "object.copy":
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_object_copy(blaze_value_from_dynamic(${args[0]})))`;
    case "object.set.text":
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_object_set_text(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]}))`;
    case "object.set.ref":
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_object_set_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]}, blaze_value_from_dynamic(${args[2]})))`;
    case "object.set.list":
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_object_set_list(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]}))`;
    case "object.set.number":
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_object_set_number(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]}))`;
    // The JSON of a value the compiler cannot name is the walk of the record
    // the value is: the block's header carries the layout it was laid out
    // with, and the answer is a managed text.
    case "JSON.stringify.pretty":
      return `${RUNTIME_NAME}_json_object(${args[0]}, ${args[1]})`;
    case "blaze_rt_dict_new":
      return `blaze_rt_dict_new()`;
    case "blaze_rt_dict_get":
      return `blaze_rt_dict_get(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_set":
      return `blaze_rt_dict_set(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_get_ref":
      return `blaze_rt_dict_get_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dynamic_get_ref":
      return `blaze_rt_dynamic_get_ref(${args[0]}, ${args[1]})`;
    case "blaze_rt_dict_values_from_handle":
      return `((void*)blaze_rt_dict_values(blaze_value_from_dynamic(${args[0]})))`;
    case "blaze_rt_dict_values_pointers":
      return `((void*)blaze_rt_dict_values_pointers(${args[0]}))`;
    case "blaze_rt_dict_set_seq":
      return `blaze_rt_dict_set_seq(blaze_value_from_dynamic(${args[0]}), ${args[1]}, (void*)(uintptr_t)(${args[2]}), ${args[3]}, ${args[4]})`;
    case "blaze_rt_dict_get_seq":
      return `((void*)blaze_rt_dict_get_seq(blaze_value_from_dynamic(${args[0]}), ${args[1]}))`;
    case "blaze_rt_dict_set_seq_numkey":
      return `blaze_rt_dict_set_seq_numkey(blaze_value_from_dynamic(${args[0]}), ${args[1]}, (void*)(uintptr_t)(${args[2]}), ${args[3]}, ${args[4]})`;
    case "blaze_rt_dict_get_seq_numkey":
      return `((void*)blaze_rt_dict_get_seq_numkey(blaze_value_from_dynamic(${args[0]}), ${args[1]}))`;
    case "blaze_rt_dict_set_seq_refkey":
      return `blaze_rt_dict_set_seq_refkey(blaze_value_from_dynamic(${args[0]}), ${args[1]}, (void*)(uintptr_t)(${args[2]}), ${args[3]}, ${args[4]})`;
    case "blaze_rt_dict_get_seq_refkey":
      return `((void*)blaze_rt_dict_get_seq_refkey(blaze_value_from_dynamic(${args[0]}), ${args[1]}))`;
    case "blaze_rt_dict_set_ref":
      return `blaze_rt_dict_set_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_get_text":
      return `blaze_rt_dict_get_text(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_set_text":
      return `blaze_rt_dict_set_text(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_has":
      return `blaze_rt_dict_has(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_own_key":
      return `blaze_rt_own_key(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_sha256_create":
      return `blaze_dynamic_from_value(blaze_rt_sha256_create())`;
    case "blaze_rt_sha256_update":
      return `blaze_dynamic_from_value(blaze_rt_sha256_update(blaze_value_from_dynamic(${args[0]}), ${args[1]}))`;
    // The digest is the handle a text is carried in, and a call written where
    // a text is read takes the text the runtime holds out of it.
    case "blaze_rt_sha256_digest":
      return `blaze_rt_to_text(blaze_rt_sha256_digest(blaze_value_from_dynamic(${args[0]})))`;
    case "blaze_rt_is_array":
      return `blaze_rt_is_array(blaze_value_from_dynamic(${args[0]}))`;
    case "blaze_rt_object_has_field":
      return `${RUNTIME_NAME}_object_has_field((const void*)(uintptr_t)(${args[0]}), ${args[1]})`;
    case "blaze_rt_object_has_field_from_handle":
      return `${RUNTIME_NAME}_object_has_field_from_handle(${args[0]}, ${args[1]})`;
    case "blaze_rt_date_iso":
      return `blaze_rt_date_iso(${args[0]})`;
    case "blaze_rt_array_equal":
      return `${RUNTIME_NAME}_array_equal((const void*)(uintptr_t)(${args[0]}), (const void*)(uintptr_t)(${args[1]}))`;
    case "blaze_rt_array_length":
      return `blaze_rt_array_length(blaze_value_from_dynamic(${args[0]}))`;
    case "blaze_rt_length":
      return `blaze_rt_length(blaze_value_from_dynamic(${args[0]}))`;
    case "blaze_rt_dyn_array_new":
      return `blaze_dynamic_from_value(blaze_rt_dyn_array_new())`;
    case "blaze_rt_array_push":
      return `blaze_dynamic_from_value(blaze_rt_array_push(blaze_value_from_dynamic(${args[0]}), blaze_value_from_dynamic(${args[1]})))`;
    case "blaze_rt_array_get":
      return `blaze_dynamic_from_value(blaze_rt_array_get(blaze_value_from_dynamic(${args[0]}), ${args[1]}))`;
    case "blaze_rt_array_set":
      return `blaze_rt_array_set(blaze_value_from_dynamic(${args[0]}), ${args[1]}, blaze_value_from_dynamic(${args[2]}))`;
    case "blaze_rt_json_field_key":
      return `blaze_rt_json_field_key(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_json_field_value":
      return `blaze_rt_json_field_value(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_len":
      return `blaze_rt_dict_len(blaze_value_from_dynamic(${args[0]}))`;
    case "blaze_rt_dict_key_at":
      return `blaze_rt_dict_key_at(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_value_at":
      return `blaze_rt_dict_value_at(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_value_at_ref":
      return `blaze_rt_dict_value_at_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_value_at_text":
      return `blaze_rt_dict_value_at_text(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_set_refkey":
      return `blaze_rt_dict_set_refkey(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_get_refkey":
      return `blaze_rt_dict_get_refkey(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_get_refkey_text":
      return `blaze_rt_dict_get_refkey_text(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_get_refkey_ref":
      return `blaze_rt_dict_get_refkey_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_set_refkey_text":
      return `blaze_rt_dict_set_refkey_text(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_set_refkey_ref":
      return `blaze_rt_dict_set_refkey_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_has_refkey":
      return `blaze_rt_dict_has_refkey(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_delete_refkey":
      return `blaze_rt_dict_delete_refkey(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_key_ref_at":
      return `blaze_rt_dict_key_ref_at(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_delete":
      return `blaze_rt_dict_delete(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_set_numkey":
      return `blaze_rt_dict_set_numkey(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_get_numkey":
      return `blaze_rt_dict_get_numkey(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_get_numkey_text":
      return `blaze_rt_dict_get_numkey_text(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_get_numkey_ref":
      return `blaze_rt_dict_get_numkey_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_set_numkey_text":
      return `blaze_rt_dict_set_numkey_text(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_set_numkey_ref":
      return `blaze_rt_dict_set_numkey_ref(blaze_value_from_dynamic(${args[0]}), ${args[1]}, ${args[2]})`;
    case "blaze_rt_dict_has_numkey":
      return `blaze_rt_dict_has_numkey(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_delete_numkey":
      return `blaze_rt_dict_delete_numkey(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    case "blaze_rt_dict_key_num_at":
      return `blaze_rt_dict_key_num_at(blaze_value_from_dynamic(${args[0]}), ${args[1]})`;
    // The regular-expression helpers. The pattern and the flags are texts, and
    // so is the text they are matched against; a match is a block of texts, and
    // a match of matches is a block of those.
    case "blaze_rt_regex_test":
      return `blaze_rt_regex_test(${args[0]}, ${args[1]}, ${args[2]})`;
    case "blaze_rt_regex_search":
      return `blaze_rt_regex_search(${args[0]}, ${args[1]}, ${args[2]})`;
    case "blaze_rt_regex_exec":
      return `((char**)blaze_rt_regex_exec(${args[0]}, ${args[1]}, ${args[2]}))`;
    case "blaze_rt_regex_match":
      return `((char**)blaze_rt_regex_match(${args[0]}, ${args[1]}, ${args[2]}))`;
    case "blaze_rt_regex_match_all":
      return `((char***)blaze_rt_regex_match_all(${args[0]}, ${args[1]}, ${args[2]}))`;
    case "blaze_rt_regex_replace":
      return `blaze_rt_regex_replace(${args[0]}, ${args[1]}, ${args[2]}, ${args[3]})`;
    case "blaze_rt_regex_split":
      return `((char**)blaze_rt_regex_split(${args[0]}, ${args[1]}, ${args[2]}))`;
    default:
      throw backendError(
        `this backend cannot lower ${name}`,
        "a maths builtin is lowered to the C library function of the same name",
      );
  }
}

/**
 * Writes a whole number as the digits it is, into a buffer the caller owns.
 *
 * This is a function and not a statement expression because of what a
 * statement expression is: everything declared inside one dies when it ends,
 * so a buffer declared there and handed back out of it is a dangling pointer,
 * and the C compiler reads it as one from `-O1` upwards. A version written as
 * an expression printed an empty string for every number above the width of a
 * double, which is exactly the case this exists for. A function has a frame of
 * its own, so the buffer it fills is still there when it returns.
 */
const WHOLE_NUMBER_HELPER = `/* A whole number as its digits, which is not what a double can hold.
   The magnitude is taken unsigned because the most negative i64 negates to
   itself as a signed value and its digits would then never come out. A u64 is
   twenty digits, so twenty are taken and the caller's buffer holds them with
   room for the sign and the terminator. The count of what was written comes
   back, because a caller that lays a number out beside other text needs the
   length as much as the digits and has nowhere else to learn it. */
static size_t blaze_whole_text(int negative, unsigned long long magnitude, char* out) {
  char digits[20];
  int count = 0;
  do {
    digits[count++] = (char)('0' + (int)(magnitude % 10));
    magnitude /= 10;
  } while (magnitude > 0);
  int used = 0;
  if (negative) out[used++] = '-';
  while (count > 0) out[used++] = digits[--count];
  out[used] = '\\0';
  return (size_t)used;
}`;

/**
 * A declared record built from the dynamic object a value carries.
 *
 * A project file is parsed into a dictionary, and the source asserts that the
 * dictionary has the shape of an interface such as `SourceInput`. The two are
 * not the same carrier: a dictionary is a handle, and the interface is a
 * pointer to a record this compiler laid out. The view below builds the record
 * the assertion names, reading each field from the dictionary by the name the
 * layout descriptor states. A value that is already a record of that shape is
 * the pointer it is, so the view costs nothing where the source passed one.
 */
const RECORD_VIEW_HELPER = `static int blaze_record_next_equal(const char** left, const char** right) {
  const char* a = *left;
  const char* b = *right;
  while (a[0] != '\\0' && b[0] != '\\0' && a[0] == b[0]) {
    a += 1;
    b += 1;
  }
  if (a[0] != '\\0' || b[0] != '\\0') return 0;
  *left = a + 1;
  *right = b + 1;
  return 1;
}

static int blaze_record_descriptor_same(const char* left, const char* right) {
  if (left == right) return 1;
  if (left == NULL || right == NULL) return 0;
  while (left[0] != '\\0' || right[0] != '\\0') {
    if (left[0] == '\\0' || right[0] == '\\0') return 0;
    if (!blaze_record_next_equal(&left, &right)) return 0;
    if (!blaze_record_next_equal(&left, &right)) return 0;
    if (!blaze_record_next_equal(&left, &right)) return 0;
  }
  return 1;
}

static void* blaze_record_view(double handle, size_t size, size_t alignment, const char* descriptor) {
  /* An absent reference is the zero word, and it names no record. The caller
     reads the null it asked for; a record of no fields would be a value. */
  if (handle == 0.0 || handle != handle) return NULL;
  BlazeValue source = blaze_value_from_dynamic(handle);
  /* A layout with no fields is an index-signature record: it states no field
     and every key the value holds is its own. The value itself is what its
     reader enumerates, so a record or dynamic object is answered as it is
     rather than copied into an empty record that holds no key. */
  if (descriptor[0] == '\\0' && source.tag == BLAZE_VALUE_HANDLE &&
      (source.kind == BLAZE_HANDLE_RECORD || source.kind == BLAZE_HANDLE_OBJECT)) {
    void* object = blaze_pointer_of_handle(blaze_dynamic_from_value(source));
    if (object != NULL) return object;
  }
  /* A value that already is a record of this layout is that record, not a
     copy. A reader that writes a field through the view writes the value the
     program holds, the way an object crossing a dynamic boundary does in the
     source language. */
  if (source.tag == BLAZE_VALUE_HANDLE && source.kind == BLAZE_HANDLE_RECORD) {
    const char* existingLayout = blaze_rt_record_descriptor(blaze_dynamic_from_value(source));
    if (existingLayout != NULL && blaze_record_descriptor_same(existingLayout, descriptor)) {
      void* existing = (void*)(uintptr_t)blaze_rt_pointer_or_handle(blaze_dynamic_from_value(source));
      if (existing != NULL) return existing;
    }
  }
  /* A record of another shape is not this record: its fields sit at the
     offsets its own layout gives them, and returning its pointer let the
     reader take those bytes for this layout's fields. The view is built field
     by field below, whichever shape the source names; a record already of
     this shape pays one copy and reads the right bytes. */
  void* object = blaze_rt_object_new(size, alignment);
  if (object == NULL) return NULL;
  blaze_rt_object_describe(object, descriptor);
  const char* at = descriptor;
  while (at[0] != '\\0') {
    const char* name = at;
    at += strlen(at) + 1;
    const size_t offset = (size_t)strtoull(at, NULL, 10);
    at += strlen(at) + 1;
    const char* kind = at;
    at += strlen(at) + 1;
    unsigned char* field = (unsigned char*)object + offset;
    if (blaze_rt_dict_has(source, name) == 0.0) continue;
    if (strncmp(kind, "text", 4) == 0) {
      const char* text = blaze_rt_dict_get_text(source, name);
      memcpy(field, &text, sizeof text);
      continue;
    }
    if (strncmp(kind, "ref<", 4) == 0) {
      double reference = blaze_rt_dict_get_ref(source, name);
      // A reference the source left unshaped is the handle itself. A named
      // reference is the pointer the handle names: the field is read as the
      // record it is, and the handle's bits are not that address. A dictionary
      // handle is a record built dynamically, such as a structural clone; the
      // layout registered under the field's type turns it into that record.
      if (strncmp(kind, "ref<any>", 8) == 0) {
        memcpy(field, &reference, sizeof reference);
      } else {
        char nestedName[160];
        size_t nestedLength = 0;
        for (const char* type = kind + 4; type[0] != '\0' && type[0] != '>' && nestedLength + 1 < sizeof nestedName; type += 1) {
          nestedName[nestedLength] = type[0];
          nestedLength += 1;
        }
        nestedName[nestedLength] = '\0';
        const char* nestedLayout = blaze_rt_named_layout_descriptor(nestedName);
        const BlazeValue heldRef = blaze_value_from_dynamic(reference);
        if (nestedLayout != NULL && heldRef.tag == BLAZE_VALUE_HANDLE &&
            (heldRef.kind == BLAZE_HANDLE_DICTIONARY || heldRef.kind == BLAZE_HANDLE_OBJECT)) {
          void* converted = blaze_record_view(reference,
            blaze_rt_descriptor_size(nestedLayout), blaze_rt_descriptor_alignment(nestedLayout), nestedLayout);
          memcpy(field, &converted, sizeof converted);
        } else {
          void* pointer = (void*)(uintptr_t)blaze_rt_pointer_or_handle(reference);
          memcpy(field, &pointer, sizeof pointer);
        }
      }
      continue;
    }
    if (strncmp(kind, "slice", 5) == 0 || strncmp(kind, "array", 5) == 0 || strncmp(kind, "ptr", 3) == 0) {
      // A sequence field is the block its elements are. The read may answer a
      // compiled block's address or a dynamic list's handle, and the block is
      // laid down at the element kind: the pointers behind records, the bytes
      // behind texts, or the words themselves.
      double reference = blaze_rt_dict_get_ref(source, name);
      void* block = NULL;
      if (strncmp(kind, "slice<text>", 11) == 0 || strncmp(kind, "array<text>", 11) == 0 || strncmp(kind, "ptr<text>", 9) == 0) {
        block = blaze_rt_dict_values_texts(reference);
      } else if ((strncmp(kind, "slice<ref<", 10) == 0 && strncmp(kind, "slice<ref<any>", 14) != 0) ||
                 (strncmp(kind, "array<ref<", 10) == 0 && strncmp(kind, "array<ref<any>", 14) != 0)) {
        block = blaze_rt_dict_values_pointers(reference);
      } else {
        block = blaze_rt_dict_values(blaze_value_from_dynamic(reference));
      }
      if (block == NULL && reference != 0.0 && reference == reference) {
        const BlazeValue heldReference = blaze_value_from_dynamic(reference);
        const int absentReference = heldReference.tag == BLAZE_VALUE_NULL ||
          (heldReference.tag == BLAZE_VALUE_HANDLE && heldReference.kind == BLAZE_HANDLE_NIL);
        if (!absentReference) memcpy(&block, &reference, sizeof block);
      }
      memcpy(field, &block, sizeof block);
      continue;
    }
    if (strncmp(kind, "bool", 4) == 0) {
      const unsigned char truth = blaze_rt_to_number(blaze_rt_dict_get(source, name)) != 0.0 ? 1 : 0;
      memcpy(field, &truth, sizeof truth);
      continue;
    }
    double number = blaze_rt_to_number(blaze_rt_dict_get(source, name));
    if (strncmp(kind, "f32", 3) == 0) {
      const float narrowed = (float)number;
      memcpy(field, &narrowed, sizeof narrowed);
    } else if (strncmp(kind, "u8", 2) == 0 || strncmp(kind, "i8", 2) == 0) {
      const unsigned char narrowed = (unsigned char)number;
      memcpy(field, &narrowed, sizeof narrowed);
    } else if (strncmp(kind, "u16", 3) == 0 || strncmp(kind, "i16", 3) == 0) {
      const uint16_t narrowed = (uint16_t)number;
      memcpy(field, &narrowed, sizeof narrowed);
    } else if (strncmp(kind, "u32", 3) == 0 || strncmp(kind, "i32", 3) == 0) {
      const uint32_t narrowed = (uint32_t)number;
      memcpy(field, &narrowed, sizeof narrowed);
    } else {
      memcpy(field, &number, sizeof number);
    }
  }
  return object;
}`;

/**
 * Writes one function of the IR as C. The C is a translation unit of its own:
 * the runtime header, the layouts of the objects the function reads and writes,
 * and a declaration of every other function of the program it calls, so the
 * compiler can compile it without the rest of the program beside it.
 */
export function generateFunctionC(fn: SemanticFunction): string {
  return new FunctionEmitter(fn).emit();
}

class FunctionEmitter {
  private readonly fn: SemanticFunction;
  private readonly body: string[] = [];
  private readonly names = new NameScope((name) => cEscape(name, TAKEN));
  private readonly boxedTexts = new Set<string>();
  /** Hidden array lengths, keyed by the emitted name of the array they belong to. */
  private readonly lengths = new Map<string, string>();
  /** Locals whose legacy f64 type still carries a runtime dynamic handle. */
  private readonly dynamicHandles = new Set<string>();
  private readonly loops: { header: string; exit: string }[] = [];
  /**
   * The region loop the code being written is inside the body of, if any.
   *
   * A region is left wherever the turn is left from, so a turn that breaks out
   * of its loop or returns out of the function has to leave it there rather
   * than at the end of the body it never reaches. Only one region is open at a
   * time — `semantics/region.ts` marks a loop only where no loop inside it is
   * marked — so one name is the whole of what has to be remembered.
   */
  private region: { header: string } | null = null;
  /** Every function of the program this one calls, as its C declaration. */
  private readonly externs = new Map<string, string>();
  /** Lines that must come before the statement being written. */
  private pending: string[] = [];
  private depth = 1;
  private temporaries = 0;
  /** The C name of the length sidecar a scoped array declaration carries. */
  private carriedLength(name: string): string | null {
    const held = this.names.declared(name);
    return held === null ? null : this.lengths.get(String(fieldOf(held, "emitted"))) ?? null;
  }

  /** Reserves a hidden length without putting it in the source-name scope. */
  private declareLength(owner: string): string {
    const length = this.names.reserve(`${owner}_length`);
    this.lengths.set(owner, length);
    return length;
  }

  /** Whether a value's C result is a dynamic handle despite its legacy IR type. */
  private dynamicHandleValue(value: SemanticValue): boolean {
    if (String(fieldOf(value,"k")) === "local") {
      const held = this.names.declared(String(fieldOf(value,"name")));
      return held !== null && this.dynamicHandles.has(String(fieldOf(held,"emitted")));
    }
    if (String(fieldOf(value,"k")) !== "call") return false;
    const call = fieldOf(value,"call") as SemanticCall;
    const callee = String(fieldOf(call,"callee"));
    if (callee === "blaze_rt_array_get") return true;
    if (callee !== "blaze_rt_state_get") return false;
    const held = fieldOf(call,"returns") as SemanticType;
    if (isWideType(held)) return false;
    return !(isTextType(held) || isSequence(held) ||
      (String(fieldOf(held,"kind")) === "ref" && fieldOf(held,"name") !== undefined));
  }
  /** Set once a whole number is written out, which is what the helper is for. */
  private wholeNumbers = false;
  /** Set once a dynamic object is viewed as a declared record. */
  private recordViews = false;
  /** Set once the body builds or reads a closure, which is what the types are for. */
  private usesClosures = false;

  constructor(fn: SemanticFunction) {
    this.fn = fn;
  }

  emit(): string {
    // Parameters are the scope the body reads its arguments from, bound before
    // anything is written so a body that shadows one writes a second name.
    const parameters: string[] = [];
    for (const param of (fieldOf(this.fn,"params") as SemanticSlot[])) {
      const type = slotType(param);
      const name = this.names.declare(fieldOf(param,"name"), type);
      const boxed = String(fieldOf(param,"kind")) === "text" && fieldOf((param as { boxed?: boolean }),"boxed") === true;
      if (boxed) this.boxedTexts.add(name);
      parameters.push(boxed ? `char **${name}` : `${declaredType(type)} ${name}`);
      // A function's array parameter carries its length beside it, so the body
      // can ask for it and join arrays at run time. The length is a hidden
      // parameter the caller supplies alongside the pointer.
      if (isSequence(type)) {
        const lengthName = this.declareLength(name);
        parameters.push(`${declaredType(USIZE)} ${lengthName}`);
      }
    }
    this.block(fieldOf(this.fn,"entry"), 1);
    const layouts = cObjectDeclarations(fieldOf(this.fn,"objects"));
    const symbol = String(fieldOf(this.fn,"symbol"));
    const spelled = cSymbolName(symbol);
    const returns = declaredType(fieldOf(this.fn,"returns"));
    const parametersText = parameters.join(", ") || "void";
    const signature = `${returns} ${spelled}(${parametersText})`;
    return [
      `/* ${fieldOf(this.fn,"name")}, as the compiler resolved it, lowered from the semantic IR. Do not edit. */`,
      "#include <stdbool.h>",
      "#include <stdint.h>",
      "#include <math.h>",
      // No `<stdio.h>`: nothing written below is output, and a header a
      // translation unit does not use is one more it parses for every function
      // of the program. The runtime source, which does print, includes it
      // itself.
      "#include <string.h>",
      "#include <stdlib.h>",
      "",
      `#include "${RUNTIME_NAME}.h"`,
      ...(layouts === "" ? [] : ["", layouts]),
      ...(this.usesClosures ? ["", CLOSURE_TYPES] : []),
      ...(this.externs.size === 0 ? [] : ["", ...this.foreignStructs(), ...this.externs.values()]),
      ...(this.wholeNumbers ? ["", WHOLE_NUMBER_HELPER] : []),
      ...(this.recordViews ? ["", RECORD_VIEW_HELPER] : []),
      "",
      `${signature} {`,
      ...this.body,
      "}",
      "",
    ].join("\n");
  }

  private temporary(prefix: string): string {
    this.temporaries += 1;
    // The prefix names the value the temporary holds, and a type name is not an
    // identifier: `${element}_block` of a `const char*` is not C.
    const safe = prefix.replace(/[^A-Za-z0-9_]/g, "_");
    return this.names.reserve(`${safe}_${this.temporaries}`);
  }

  /**
   * Writes lines, after whatever the value they are written from declared.
   *
   * A value a statement writes down can need a declaration of its own — a
   * whole number is written into a buffer, and the buffer is a local of the
   * statement rather than of the one before it — so the declarations waiting
   * reach the output here, before the line that reads them, rather than at the
   * next statement the block comes to.
   */
  private write(lines: readonly string[]): void {
    this.flush();
    this.body.push(...lines);
  }

  /* ---------------------------------------------------------------------- */
  /* Blocks and statements                                                   */
  /* ---------------------------------------------------------------------- */

  private block(block: SemanticBlock, depth: number): void {
    this.names.enter();
    const outer = this.depth;
    this.depth = depth;
    for (const statement of (fieldOf(block,"statements") as SemanticStatement[])) {
      this.flush();
      this.statement(statement, depth);
    }
    this.flush();
    for (const name of (fieldOf(block,"releases") as string[])) {
      this.write([`${pad(depth)}${RUNTIME_NAME}_release(${this.names.read(name)});`]);
    }
    this.terminator(block, depth);
    this.depth = outer;
    this.names.leave();
  }

  /** Writes the declarations a value needed, before the line that reads them. */
  private flush(): void {
    if (this.pending.length === 0) return;
    this.body.push(...this.pending.map((line) => `${pad(fieldOf(this, "depth"))}${line}`));
    this.pending = [];
  }

  /**
   * The declarations written since a mark, taken rather than left pending.
   *
   * A value that lays its parts out as one expression takes only what it
   * declared itself: a part of a part is declared by the value inside it, and
   * taking that too left the outer expression naming a name whose declaration
   * had gone inside a value it was not part of.
   */
  private takePendingFrom(mark: number): string[] {
    return this.pending.splice(mark);
  }

  private statement(statement: SemanticStatement, depth: number): void {
    switch (String(fieldOf(statement,"k"))) {
      case "let": {
        const type = slotType(fieldOf(statement,"slot"));
        const name = this.names.declare(fieldOf(fieldOf(statement,"slot"),"name"), type);
        const boxed = String(fieldOf(fieldOf(statement,"slot"),"kind")) === "text" && fieldOf((fieldOf(statement,"slot") as { boxed?: boolean }),"boxed") === true;
        if (boxed) this.boxedTexts.add(name);
        if (isNumber(type) && this.dynamicHandleValue(fieldOf(statement,"value"))) this.dynamicHandles.add(name);
        if (boxed) {
          this.write([`${pad(depth)}char **${name} = (char **)malloc(sizeof(char *));`]);
          this.write([`${pad(depth)}*${name} = ${this.expression(fieldOf(statement,"value"), type, depth)};`]);
          return;
        }
        const value = fieldOf(statement,"value") as SemanticValue;
        const initial = isNumber(type) && this.dynamicHandleValue(value)
          ? this.expression(value, null, depth)
          : this.expression(value, type, depth);
        // C has no void variable, and a body may bind the result of a call
        // that answers nothing to name it. The name is a word the call runs
        // for, so it is a double the comma leaves at zero.
        if (String(fieldOf(type,"kind")) === "void") {
          this.write([`${pad(depth)}double ${name} = (${initial}, 0.0);`]);
          return;
        }
        this.write([`${pad(depth)}${declaredType(type)} ${name} = ${initial};`]);
        if (isSequence(type)) {
          // An array local carries its length beside it, so a later `length`
          // of it and a join of it answer from that hidden variable.
          const lengthName = this.declareLength(name);
          this.write([`${pad(depth)}${declaredType(USIZE)} ${lengthName} = ${this.boundLength(name, fieldOf(statement,"value"), type, depth)};`]);
        }
        return;
      }
      case "set": {
        const type = this.names.typeOf(fieldOf(statement,"name"), fieldOf(fieldOf(statement,"value"),"type"));
        const baseTarget = this.names.read(fieldOf(statement,"name"));
        const target = (isTextType(type) && this.boxedTexts.has(baseTarget)) ? `*${baseTarget}` : baseTarget;
        if (String(fieldOf(statement,"op")) === "=" && isNumber(type) && this.dynamicHandleValue(fieldOf(statement,"value"))) {
          this.dynamicHandles.add(baseTarget);
        } else {
          this.dynamicHandles.delete(baseTarget);
        }
        // A string grows: `+=` is a new value rather than an addition in place,
        // and C adds two pointers by their addresses. It is written as the
        // concatenation the IR states, which is what the other targets do.
        if (String(fieldOf(statement,"op")) === "+=" && (type === null || isTextType(type))) {
          const held: SemanticValue = { k: "local", type: type ?? { kind: "text" }, name: fieldOf(statement,"name") };
          // concat reads the (possibly boxed) local via expression(), which
          // already dereferences; the store goes through the cell.
          this.write([`${pad(depth)}${target} = ${this.concat(held, fieldOf(statement,"value"), depth)};`]);
          return;
        }
        // C has a compound form of every operator the IR names except `**=`;
        // a power is a libm call, so it is spelled out like one.
        if (String(fieldOf(statement,"op")) === "**=") {
          this.write([`${pad(depth)}${target} = pow(${target}, ${this.expression(fieldOf(statement,"value"), type, depth)});`]);
          return;
        }
        const value = fieldOf(statement,"value") as SemanticValue;
        const rhs = String(fieldOf(statement,"op")) === "=" && isNumber(type) && this.dynamicHandleValue(value)
          ? this.expression(value, null, depth)
          : this.expression(value, type, depth);
        this.write([`${pad(depth)}${target} ${cAssignOp(fieldOf(statement,"op"))} ${rhs};`]);
        // A length that travels beside the name travels with what the name is
        // written as: an array assigned to a name is as long as the array it is
        // now, and a sidecar left saying what it was is a name whose length is
        // the one it had two pushes ago.
        if (String(fieldOf(statement,"op")) === "=" && isSequence(type)) {
          const written = this.names.read(fieldOf(statement,"name"));
          const length = this.carriedLength(String(fieldOf(statement,"name")));
          if (length !== null) {
            this.write([`${pad(depth)}${length} = ${this.boundLength(written, fieldOf(statement,"value"), type, depth)};`]);
          }
        }
        return;
      }
      case "setElement": {
        const buffer = this.names.declared(fieldOf(statement,"buffer"));
        const element = buffer === null || fieldOf(buffer,"type") === null ? null : elementTypeOf(fieldOf(buffer,"type"));
        if (String(fieldOf(statement,"op")) === "+=" && isTextType(element ?? fieldOf(fieldOf(statement,"value"),"type"))) {
          const slot = this.temporary("blaze_text_slot");
          const old = this.temporary("blaze_text_old");
          const value = this.temporary("blaze_text_value");
          const target = this.element(fieldOf(statement,"buffer"), fieldOf(statement,"index"), depth);
          const right = this.expression(fieldOf(statement,"value"), TEXT, depth);
          this.write([
            // Bind the old element before evaluating the RHS: the RHS may write
            // this same slot, and C does not order function arguments.
            `${pad(depth)}{ ${declaredType(element ?? TEXT)}* ${slot} = &(${target}); const char* ${old} = *${slot}; const char* ${value} = ${right}; *${slot} = ${RUNTIME_NAME}_string_append(${old}, ${value}); }`,
          ]);
          return;
        }
        // C has no `**=`: a power is libm's `pow`, spelled out, over the slot
        // whose address the element already needed. `>>>=` is written `>>=`,
        // the same spelling the binary form takes.
        if (String(fieldOf(statement,"op")) === "**=") {
          this.write([
            `${pad(depth)}{ ${declaredType(element ?? fieldOf(fieldOf(statement,"value"),"type"))}* blaze_pow_slot = &(${this.element(fieldOf(statement,"buffer"), fieldOf(statement,"index"), depth)}); *blaze_pow_slot = pow(*blaze_pow_slot, ${this.expression(fieldOf(statement,"value"), element ?? fieldOf(fieldOf(statement,"value"),"type"), depth)}); }`,
          ]);
          return;
        }
        this.write([
          `${pad(depth)}${this.element(fieldOf(statement,"buffer"), fieldOf(statement,"index"), depth)} ${cAssignOp(fieldOf(statement,"op"))} ${this.expression(fieldOf(statement,"value"), element ?? fieldOf(fieldOf(statement,"value"),"type"), depth)};`,
        ]);
        return;
      }
      case "step":
        this.write([
          `${pad(depth)}${fieldOf(statement,"prefix") ? fieldOf(statement,"op") : ""}${this.names.read(fieldOf(statement,"name"))}${fieldOf(statement,"prefix") ? "" : fieldOf(statement,"op")};`,
        ]);
        return;
      case "printText":
        this.printText(fieldOf(statement,"value"), depth);
        return;
      case "printNumber": {
        // A whole number is written as the integer it is. The runtime's
        // formatter takes a double, and a double holds every `i64` only up to
        // 2^53, so a larger one lost its last digits on the way out.
        const value = fieldOf(statement,"value");
        if (isNumber(fieldOf(value,"type")) && isInteger(fieldOf(value,"type"))) {
          const text = fieldOf(this.number(this.expression(value, fieldOf(value,"type"), depth), fieldOf(value,"type")),"text");
          this.write([`${pad(depth)}${RUNTIME_NAME}_print_text(${text});`]);
          return;
        }
        this.write([`${pad(depth)}${RUNTIME_NAME}_print_number(${this.expression(value, NUMBER, depth)});`]);
        return;
      }
      case "printNewline":
        this.write([`${pad(depth)}${RUNTIME_NAME}_print_newline();`]);
        return;
      case "retain":
        this.write([`${pad(depth)}(void)${RUNTIME_NAME}_retain(${this.expression(fieldOf(statement,"value"), null, depth)});`]);
        return;
      case "call":
        if (String(fieldOf(fieldOf(statement,"call"),"callee")) === "http.serve") {
          this.httpServe(fieldOf(statement,"call"), depth);
          return;
        }
        if (String(fieldOf(fieldOf(statement,"call"),"callee")) === "fetch" || String(fieldOf(fieldOf(statement,"call"),"callee")) === "http.request") {
          this.httpRequest(fieldOf(statement,"call"), depth);
          return;
        }
        this.write([`${pad(depth)}${this.call(fieldOf(statement,"call"), depth)};`]);
        return;
      case "raise":
        this.write([`${pad(depth)}${RUNTIME_NAME}_raise(${this.expression(fieldOf(statement,"message"), TEXT, depth)});`]);
        return;
      case "storeField":
        // A reference travels as the double the ABI carries, and a layout's
        // fields are read through a pointer: the cast goes through an integer
        // wide enough to hold one, as every other reference read in this
        // backend does. `self` is already a pointer and casts the same way.
        // The value crosses the same conversion as an object literal's field:
        // a text selected into ref<any> is boxed, not assigned as a raw pointer.
        const declared = this.declaredField(String(fieldOf(statement,"layout")), String(fieldOf(statement,"field")));
        this.write([
          `${pad(depth)}((struct ${fieldOf(statement,"layout")}*)(uintptr_t)(${this.objectPointer(fieldOf(statement,"object") as SemanticValue, depth)}))->${cMemberName(fieldOf(statement,"field"))} = ${this.expression(fieldOf(statement,"value"), declared, depth)};`,
        ]);
        return;
      case "if":
        this.write([`${pad(depth)}if (${this.condition(fieldOf(statement,"condition"), depth)}) {`]);
        this.block(fieldOf(statement,"then"), depth + 1);
        if (fieldOf(statement,"otherwise") !== null) {
          this.write([`${pad(depth)}} else {`]);
          this.block(fieldOf(statement,"otherwise"), depth + 1);
        }
        this.write([`${pad(depth)}}`]);
        return;
      case "block":
        this.write([`${pad(depth)}{`]);
        this.block(fieldOf(statement,"body"), depth + 1);
        this.write([`${pad(depth)}}`]);
        return;
      case "loop":
        this.loop(fieldOf(statement,"loop"), depth);
        return;
    }
  }

  /**
   * The pragma that hands a loop's turns to the host's threads, with the
   * accumulators the turns combine named on it.
   *
   * OpenMP's `reduction` clause is what the reduction in the IR asks for: each
   * turn keeps a total of its own, and the totals are combined once the loop is
   * done. That is the same number as a turn writing the accumulator, and it is
   * only that because `semantics/parallel.ts` proved the values combined are
   * whole numbers, where combining in any order gives the same number.
   *
   * A loop with no accumulators names none and the pragma is the one it always
   * was: the turns share nothing, so there is nothing to combine.
   */
  private parallelDirective(loop: Extract<SemanticLoop, { kind: "counted" | "each" }>): string {
    const reductions = (fieldOf(loop,"reductions") as SemanticReduction[] | undefined) ?? [];
    if (reductions.length === 0) return "#pragma omp parallel for";
    const clauses: string[] = [];
    for (const reduction of reductions) {
      clauses[clauses.length] = `reduction(${String(fieldOf(reduction, "op"))}:${this.nameOf(fieldOf(reduction, "name"))})`;
    }
    return `#pragma omp parallel for ${clauses.join(" ")}`;
  }

  /**
   * One element of a dynamic array, read at the type the loop binds.
   *
   * The runtime holds the element as the tagged value it is, and the loop
   * states the type the source reads it at: a number is the number the value
   * holds, a text is the bytes it names, and a reference or a block is the
   * pointer the value carries. An unshaped reference is the handle itself.
   */
  private dynamicElement(buffer: string, index: string, type: SemanticType): string {
    const handle = `blaze_dynamic_from_value(${RUNTIME_NAME}_array_get(blaze_value_from_dynamic(${buffer}), (double)(${index})))`;
    if (isTextType(type)) return `${RUNTIME_NAME}_to_text_from_handle(${handle})`;
    if (isBoolean(type) || (isNumber(type) && !isWideType(type))) return `${RUNTIME_NAME}_to_number(${handle})`;
    if (isReference(type) || isSequence(type)) {
      if (String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) return handle;
      return `((void*)blaze_pointer_of_handle(${handle}))`;
    }
    return handle;
  }

  /**
   * One element read from a block, at the type the read states.
   *
   * The block holds its elements at one C form. A read that states another
   * form is a conversion: a record pointer read as an unshaped value is the
   * handle that points at it, and a handle read at a record or a text is the
   * pointer the handle carries. A text read at a reference is the pointer the
   * union arm wrote where the declaration's shared field names a text.
   */
  private elementAs(accessed: string, from: SemanticType | null, to: SemanticType): string {
    if (from !== null && typeEquals(from, to)) return accessed;
    const fromDynamic = from === null ||
      (String(fieldOf(from,"kind")) === "ref" && fieldOf(from,"of") === null && fieldOf(from,"name") === undefined);
    const toDynamic = String(fieldOf(to,"kind")) === "ref" && fieldOf(to,"of") === null && fieldOf(to,"name") === undefined;
    if (toDynamic) {
      if (from !== null && isTextType(from)) return `${RUNTIME_NAME}_box_string(${accessed})`;
      if (from !== null && isBoolean(from)) return `${RUNTIME_NAME}_box_bool(${accessed})`;
      if (from !== null && isNumber(from) && !isWideType(from)) return `${RUNTIME_NAME}_box_number(${accessed})`;
      return `blaze_value_ref((void*)(${accessed}))`;
    }
    if (fromDynamic) {
      if (isTextType(to)) return `${RUNTIME_NAME}_to_text_from_handle(${accessed})`;
      if (isBoolean(to)) return `(${RUNTIME_NAME}_to_number(${accessed}) != 0.0)`;
      if (isNumber(to) && !isWideType(to)) return `${RUNTIME_NAME}_to_number(${accessed})`;
      if (isReference(to) || isSequence(to)) return `blaze_pointer_of_handle(${accessed})`;
    }
    if (from !== null && isTextType(from) && (isReference(to) || isSequence(to))) return `((void*)(uintptr_t)(${accessed}))`;
    if (from !== null && isReference(from) && isTextType(to)) return `((const char*)(uintptr_t)(${accessed}))`;
    return accessed;
  }

  /** How a sequence's elements are laid out in a dynamic array. */
  private sequenceShape(element: SemanticType | null): { size: string; kind: number } {
    const elementKind = element === null ? "" : String(fieldOf(element,"kind"));
    const unshaped = elementKind === "ref" && fieldOf(element as SemanticType,"of") === null && fieldOf(element as SemanticType,"name") === undefined;
    const kind = element !== null && isTextType(element)
      ? 1
      : element !== null && isBoolean(element)
        ? 2
        : unshaped
          ? 4
          : element !== null && ((isReference(element) && elementKind !== "ptr") || elementKind === "array")
            ? 3
            : 0;
    const size = element !== null && elementKind === "primitive" ? `sizeof(${declaredType(element)})` : "8";
    return { size, kind };
  }

  private loop(loop: SemanticLoop, depth: number): void {
    // The buffer a `for..of` iterates is read here, in the scope the loop was
    // entered in, and not in the loop's own. An element declared under the
    // same name as the buffer shadows it, so reading the buffer after the
    // declaration made the loop subscript the element it had not taken yet.
    const buffer = String(fieldOf(loop,"kind")) === "each" ? this.names.read(fieldOf(loop,"of")) : null;
    const walk = String(fieldOf(loop,"kind")) === "each" ? this.expression(fieldOf(loop,"length"), USIZE, depth) : null;
    this.names.enter();
    this.loops.push({ header: fieldOf(loop,"header"), exit: fieldOf(loop,"exit") });
    switch (String(fieldOf(loop,"kind"))) {
      case "while":
        this.write([`${pad(depth)}while (${this.condition(fieldOf(loop,"condition"), depth)}) {`]);
        this.block(fieldOf(loop,"body"), depth + 1);
        this.write([`${pad(depth)}}`]);
        break;
      case "doWhile":
        this.write([`${pad(depth)}do {`]);
        this.block(fieldOf(loop,"body"), depth + 1);
        this.write([`${pad(depth)}} while (${this.condition(fieldOf(loop,"condition"), depth)});`]);
        break;
      case "counted": {
        const type = fieldOf(loop,"type");
        const written = declaredType(type);
        const bound = `${COMPARE_OPERATORS[fieldOf(loop,"down") ? "gt" : "lt"]}${fieldOf(loop,"inclusive") ? "=" : ""}`;
        // The index is declared under its own name, and a loop that counts
        // from a value of that same name counts from the outer one:
        // `for (let limit = limit; ...)` starts at the `limit` around it. The
        // start is therefore read before the index is declared; the bound and
        // the step are read after it, because the index is in scope in both:
        // `for (let offset = 0; offset < size && at + offset < n; offset += 1)`
        // reads the `offset` the loop declares.
        const given = fieldOf(loop,"step");
        const start = this.expression(fieldOf(loop,"from"), type, depth);
        const variable = this.names.declare(fieldOf(loop,"variable"), type);
        const end = this.expression(fieldOf(loop,"to"), type, depth);
        const by = given === null ? null : this.expression(given, type, depth);
        // The start is read once, before the index is declared. The bound and
        // the step are read on every test and every turn, which is what the
        // source does: a body that changes a name either reads changes the trip
        // count, and a call in either runs once per turn rather than once for
        // the whole loop. A temporary above the loop would name both once.
        const from = readEveryTurn(fieldOf(loop,"from")) ? this.temporary("blaze_from") : null;
        if (from !== null) this.write([`${pad(depth)}${written} ${from} = ${start};`]);
        // The step is the signed amount the index moves by, so a loop that
        // counts down carries a negative one and adds it like any other:
        // subtracting it from a step of -1 moves the index the other way, and
        // the loop never ends. A step with a name of its own is added by that
        // name, whichever of the two it is.
        const move = by === null ? `${variable}${fieldOf(loop,"down") ? "--" : "++"}` : `${variable} += ${by as string}`;
        // A loop the compiler proved has turns that do not depend on each other
        // is handed to OpenMP, which is the C compiler's threads and not the
        // compiler's. The bound and the step are loop-invariant by that proof,
        // and a value that is not a name or a literal is not the canonical form
        // the pragma states: the loop is written serially and the compiler
        // still runs the loop it was given, in the order the source wrote it.
        const canonicalBound = !readEveryTurn(fieldOf(loop,"to"));
        const canonicalStep = given === null || !readEveryTurn(given);
        // The region belongs to this invocation of the loop: it begins here
        // and is rewound at every turn, so two calls of one helper do not
        // share a base and the second cannot take the first's blocks.
        const openedRegion = this.region;
        const markedRegion = fieldOf(loop,"region") === true;
        if (markedRegion) this.write([`${pad(depth)}${RUNTIME_NAME}_region_begin();`]);
        if (fieldOf(loop,"parallel") === true && canonicalBound && canonicalStep) {
          this.write([`${pad(depth)}${this.parallelDirective(loop as Extract<SemanticLoop, { kind: "counted" | "each" }>)}`]);
        }
        this.write([`${pad(depth)}for (${written} ${variable} = ${from ?? start}; ${variable} ${bound} ${end}; ${move}) {`]);
        this.turn(loop as Extract<SemanticLoop, { kind: "counted" | "each" }>, depth + 1);
        this.write([`${pad(depth)}}`]);
        if (markedRegion) this.write([`${pad(depth)}${RUNTIME_NAME}_region_finish();`]);
        this.region = openedRegion;
        break;
      }
      case "each": {
        const index = this.names.declare(fieldOf(loop,"index"), USIZE);
        const elementType = fieldOf(loop,"elementType") as SemanticType;
        const element = this.names.declare(fieldOf(loop,"element"), elementType);
        // A walk reads its list's length on every turn, so an element the
        // body appends is visited. A loop the compiler proved has turns that do
        // not depend on each other does not grow its list, and its length is
        // held for the OpenMP header; a serial walk reads the length where the
        // source wrote it.
        const length = fieldOf(loop,"parallel") === true && readEveryTurn(fieldOf(loop,"length")) ? this.temporary("blaze_length") : null;
        if (length !== null) this.write([`${pad(depth)}size_t ${length} = ${walk as string};`]);
        const openedRegion = this.region;
        const markedRegion = fieldOf(loop,"region") === true;
        if (markedRegion) this.write([`${pad(depth)}${RUNTIME_NAME}_region_begin();`]);
        if (fieldOf(loop,"parallel") === true) {
          this.write([`${pad(depth)}${this.parallelDirective(loop as Extract<SemanticLoop, { kind: "counted" | "each" }>)}`]);
        }
        // A walk over a value the read could not shape is the runtime's
        // dynamic array, not a block of a known element: the buffer is the
        // handle of the array, and an element is the value the array holds at
        // the index, read at the type the loop states. `fields[i]` subscripted
        // a double, which is not a pointer to anything.
        const bufferName = String(fieldOf(loop,"of"));
        const declaredBuffer = this.names.declared(bufferName);
        const bufferType = declaredBuffer === null ? null : fieldOf(declaredBuffer, "type") as SemanticType | null;
        const dynamicBuffer = bufferType !== null &&
          String(fieldOf(bufferType,"kind")) === "ref" && fieldOf(bufferType,"of") === null && fieldOf(bufferType,"name") === undefined;
        const taken = dynamicBuffer
          ? this.dynamicElement(buffer as string, index, elementType)
          : `${buffer as string}[${index}]`;
        this.write([
          `${pad(depth)}for (size_t ${index} = 0; ${index} < ${length ?? (walk as string)}; ${index}++) {`,
          `${pad(depth + 1)}${declaredType(elementType)} ${element} = ${taken};`,
        ]);
        this.turn(loop as Extract<SemanticLoop, { kind: "counted" | "each" }>, depth + 1);
        this.write([`${pad(depth)}}`]);
        if (markedRegion) this.write([`${pad(depth)}${RUNTIME_NAME}_region_finish();`]);
        this.region = openedRegion;
        break;
      }
    }
    this.loops.pop();
    this.names.leave();
  }

  /**
   * The body of one turn, between a region's beginning and its end where the
   * loop carries the mark.
   *
   * The region begins at the top of the turn and is left at the bottom of it,
   * so the next turn is written over what this one built. A turn that leaves
   * early leaves it early too — see `terminator` — and leaving it twice is
   * nothing, which is why the end is written whether the body ended by jumping
   * out of it or not.
   */
  private turn(loop: Extract<SemanticLoop, { kind: "counted" | "each" }>, depth: number): void {
    if (fieldOf(loop,"region") !== true) {
      this.block(fieldOf(loop,"body"), depth);
      return;
    }
    this.write([`${pad(depth)}${RUNTIME_NAME}_region_rewind();`]);
    const opened = this.region;
    this.region = { header: fieldOf(loop,"header") };
    this.block(fieldOf(loop,"body"), depth);
    this.region = opened;
  }

  /** Where a block ends: the value it hands back, or where it jumps to. */
  private terminator(block: SemanticBlock, depth: number): void {
    const terminator = fieldOf(block,"terminator");
    if (String(fieldOf(terminator,"k")) === "next") return;
    // A block nothing arrives at writes nothing: there is no return to write,
    // no block to leave for, and no path that reaches the end of the function
    // from here — every way through the block has already left.
    if (String(fieldOf(terminator,"k")) === "unreachable") return;
    if (String(fieldOf(terminator,"k")) === "return") {
      this.leaveRegion(depth);
      // A body that falls off its end says so with a return carrying nothing,
      // which a function that returns a value has nothing to say with: C will
      // not compile `return;` in one, and nothing reaches it — an arm that
      // returns leaves the end of the body past every path that got there.
      if (fieldOf(terminator,"value") === null) {
        if (String(fieldOf(fieldOf(this.fn,"returns"),"kind")) === "void") this.write([`${pad(depth)}return;`]);
        return;
      }
      this.write([`${pad(depth)}return ${this.expression(fieldOf(terminator,"value"), fieldOf(this.fn,"returns"), depth)};`]);
      return;
    }
    // A jump leaves the blocks it is written in, and frees what they owned on
    // the way out. A function allocates no array, and an object it builds
    // belongs to its caller, so there is normally nothing to free here.
    for (const name of (fieldOf(terminator,"releases") as string[])) {
      this.write([`${pad(depth)}${RUNTIME_NAME}_release(${this.names.read(name)});`]);
    }
    const open = this.loops[this.loops.length - 1];
    if (open === undefined || (String(fieldOf(terminator,"target")) !== String(fieldOf(open,"header")) && String(fieldOf(terminator,"target")) !== String(fieldOf(open,"exit")))) {
      throw backendError(`${fieldOf(this.fn,"symbol")} jumps for a block no loop around it names`, fieldOf(terminator,"target"));
    }
    // A `continue` is another turn of the same loop, so the region is still the
    // right one after it; a jump out of the loop the region belongs to is not,
    // and leaves it on the way.
    //
    // Only that loop's own exit ends it. A `break` out of a loop *inside* the
    // marked one lands still inside its body, and leaving there ended the turn's
    // region early: the rest of the turn then allocated from the slab rather than
    // the cursor, and a block released on that path reached the slab's released
    // list while the region was still rewound over the same bytes — two live
    // blocks in one piece of memory from the next turn on.
    // A break reaches the end written after the loop, which ends the
    // invocation's region; a return has no path there and ends it here.
    this.write([`${pad(depth)}${String(fieldOf(terminator,"target")) === String(fieldOf(open,"header")) ? "continue;" : "break;"}`]);
  }

  /** Leaves the region the code being written is inside, where there is one. */
  private leaveRegion(depth: number): void {
    if (this.region === null) return;
    this.write([`${pad(depth)}${RUNTIME_NAME}_region_finish();`]);
    this.region = null;
  }

  /* ---------------------------------------------------------------------- */
  /* Values                                                                  */
  /* ---------------------------------------------------------------------- */

  private condition(value: SemanticValue, depth: number): string {
    return this.truth(this.expression(value, null, depth), valueKind(value), fieldOf(value,"type"));
  }

  /** Whether C text already written answers as a truth. */
  private truth(text: string, kind: ValueKind, type: SemanticType | null): string {
    if (type !== null && String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) {
      // The value is bound once: a call answering it runs once, and a boxed
      // truth is read as the truth it is rather than as the nonzero handle
      // word that carries it.
      const arm = this.temporary("blaze_truth");
      return `({ double ${arm} = (${text}); ${RUNTIME_NAME}_truth(${arm}) != 0.0; })`;
    }
    switch (kind) {
      case "text":
        // An absent text is no pointer, and the language's test of it is
        // false: reading the first byte of it is reading address zero.
        return `((${text}) != NULL && (${text})[0] != '\\0')`;
      case "reference":
        return `((${text}) != 0)`;
      case "boolean":
        return `(${text})`;
      default:
        // A value that is not a number holds nothing, and `NaN != 0` is true
        // in C, so the test asks for a number that is a number. The value is
        // bound because it is read twice, and a value the IR calls is a call.
        if (isFloat(type)) {
          const arm = this.temporary("blaze_truth");
          return `({ double ${arm} = (${text}); ${arm} == ${arm} && ${arm} != 0; })`;
        }
        return `((${text}) != 0)`;
    }
  }

  private call(call: SemanticCall, depth: number): string {
    // A call through a value is made by the code the value holds, so it is
    // written before everything a named callee is looked up for.
    if (fieldOf(call,"through") !== undefined) return this.closureCall(call, depth);
    // The HTTP calls carry their handles and their text in their own way, so
    // they are written before the arguments are placed: an argument of the
    // HTTP ABI is a C string and not a dynamic value, and the boxing the
    // generic path does would be a copy the call does not want.
    const http = this.httpCall(call, depth);
    if (http !== null) return http;
    // The text a program reads apart: the answer is read where the arguments
    // are placed, so these are written before the generic path too. A text
    // argument is the pointer to the bytes it names, and anything else is
    // what the runtime renders as one — the wall a dynamic value crosses.
    if (
      String(fieldOf(call,"callee")) === "text.indexOf" ||
      String(fieldOf(call,"callee")) === "text.codePointAt" ||
      String(fieldOf(call,"callee")) === "text.slice" ||
      String(fieldOf(call,"callee")) === "text.trim" ||
      String(fieldOf(call,"callee")) === "text.trimStart" ||
      String(fieldOf(call,"callee")) === "text.trimEnd" ||
      String(fieldOf(call,"callee")) === "text.toLowerCase" ||
      String(fieldOf(call,"callee")) === "text.toUpperCase"
    ) {
      const textOf = (value: SemanticValue): string => {
        const raw = this.expression(value, isTextType(fieldOf(value,"type")) ? TEXT : null, depth);
        return isTextType(fieldOf(value,"type")) || String(fieldOf(value,"k")) === "text" ? raw : `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${raw}))`;
      };
      if (String(fieldOf(call,"callee")) === "text.codePointAt") {
        return `${RUNTIME_NAME}_text_code_point_at(${textOf((fieldOf(call,"args") as SemanticValue[])[0])}, ${this.expression((fieldOf(call,"args") as SemanticValue[])[1], null, depth)})`;
      }
      if (String(fieldOf(call,"callee")) === "text.indexOf") {
        return `((double)${RUNTIME_NAME}_text_index_of(${textOf((fieldOf(call,"args") as SemanticValue[])[0])}, ${textOf((fieldOf(call,"args") as SemanticValue[])[1])}))`;
      }
      if (String(fieldOf(call,"callee")) === "text.slice") {
        // A slice written with one index runs to the end, which the runtime
        // reads as a stop it can never reach: a stop below zero counts back
        // from the end, so the end itself is the number a stop stops at.
        const stop = (fieldOf(call,"args") as SemanticValue[]).length > 2 ? `(long long)(${this.expression((fieldOf(call,"args") as SemanticValue[])[2], null, depth)})` : "9223372036854775807LL";
        return `${RUNTIME_NAME}_text_slice(${textOf((fieldOf(call,"args") as SemanticValue[])[0])}, (long long)(${this.expression((fieldOf(call,"args") as SemanticValue[])[1], null, depth)}), ${stop})`;
      }
      if (String(fieldOf(call,"callee")) === "text.trimStart") return `${RUNTIME_NAME}_text_trim_start(${textOf((fieldOf(call,"args") as SemanticValue[])[0])})`;
      if (String(fieldOf(call,"callee")) === "text.trimEnd") return `${RUNTIME_NAME}_text_trim_end(${textOf((fieldOf(call,"args") as SemanticValue[])[0])})`;
      if (String(fieldOf(call,"callee")) === "text.toLowerCase") return `${RUNTIME_NAME}_text_lower(${textOf((fieldOf(call,"args") as SemanticValue[])[0])})`;
      if (String(fieldOf(call,"callee")) === "text.toUpperCase") return `${RUNTIME_NAME}_text_upper(${textOf((fieldOf(call,"args") as SemanticValue[])[0])})`;
      return `${RUNTIME_NAME}_text_trim(${textOf((fieldOf(call,"args") as SemanticValue[])[0])})`;
    }
    // `JSON.stringify.pretty(value, n)` is the same document written at an
    // indent: a value the compiler cannot name is a record, and the runtime
    // walks the layout its block carries.
    if (String(fieldOf(call,"callee")) === "JSON.stringify.pretty" && (fieldOf(call,"args") as SemanticValue[]).length === 2) {
      // The value is handed over as the call states it: an unshaped reference
      // is the double a pointer is carried in, and a record literal written in
      // the argument is boxed the same way here as at any other call.
      const value = this.expression((fieldOf(call,"args") as SemanticValue[])[0] as SemanticValue, (fieldOf(call,"argTypes") as SemanticType[])[0] ?? null, depth);
      return `${RUNTIME_NAME}_json_object(${value}, ${this.expression((fieldOf(call,"args") as SemanticValue[])[1] as SemanticValue, NUMBER, depth)})`;
    }
    // `JSON.stringify(value)` writes a value as the JSON text that holds it.
    // The runtime renders it as the dynamic string it holds, and the text it
    // says is the answer: a text the program wrote is boxed so the runtime can
    // render it, a number and a dynamic value are already the value it reads.
    if (String(fieldOf(call,"callee")) === "JSON.stringify" && (fieldOf(call,"args") as SemanticValue[])[0] !== undefined) {
      // The runtime reads a dynamic value, and a handle is what it is: a text
      // and a number are boxed into one, and a value the runtime already holds
      // is the handle it is. A raw number is not a handle — a small one is the
      // index of a value some other part of the program registered.
      const value = (fieldOf(call,"args") as SemanticValue[])[0];
      const valueType = fieldOf(value,"type") as SemanticType;
      if (isReference(valueType) && fieldOf(valueType,"name") !== undefined) {
        const promised = String(fieldOf(value,"k")) === "call" &&
          String(fieldOf(fieldOf(value,"call"),"callee")) === "Promise.await.value";
        const raw = this.expression(value, null, depth);
        const held = promised ? raw : `blaze_value_ref((void*)(${raw}))`;
        return `${RUNTIME_NAME}_json_object(${held}, 0.0)`;
      }
      // Everything else crosses to the runtime the way any use of an unshaped
      // reference does: a list is the block boxed element by element, and a
      // text or number is boxed as itself. Reading only the argument's
      // declared type left a `text[]` handed over as its raw block pointer.
      const dynamic: SemanticType = { kind: "ref", of: null };
      const written =
        String(fieldOf(value,"k")) === "nothing" ? `${RUNTIME_NAME}_box_null()`
          : this.expression(value, dynamic, depth);
      // A text is a C string at this point, which the runtime takes directly;
      // the boxed form is a handle and `value_from_text` does not read one.
      // A boxed text is a dynamic string the JSON writer reads as text; a
      // registry string handle it is not.
      const tagged = `blaze_value_from_dynamic(${written})`;
      // The stringify entry takes and answers a tagged value, and `to_text`
      // reads that answer directly: converting it down to a double and back
      // only asks the registry to rebuild a handle it already had.
      return `${RUNTIME_NAME}_to_text(${RUNTIME_NAME}_json_stringify_value(${tagged}))`;
    }
    // `JSON.parse(text)` reads a document as the dynamic value it holds. The
    // text crosses the wall as the pointer to its bytes, which the ABI carries
    // as the number a value is.
    if (String(fieldOf(call,"callee")) === "JSON.parse" && (fieldOf(call,"args") as SemanticValue[])[0] !== undefined) {
      const argument = (fieldOf(call,"args") as SemanticValue[])[0];
      const textual = isTextType(fieldOf(argument,"type")) || String(fieldOf(argument,"k")) === "text";
      const text = this.expression(argument, textual ? TEXT : null, depth);
      // A text argument is the bytes themselves, which the runtime takes as a
      // C string; only a value already held crosses as a dynamic handle.
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_json_parse(${textual ? `blaze_value_c_text(${text})` : `blaze_value_from_dynamic(${text})`}))`;
    }
    // A field written through a handle the read cannot shape: the record states
    // the kind of the field it holds, and the runtime stores a number as the
    // number it is and every other value as the address the value is carried
    // by. The declared third argument is the number a value crosses the ABI as,
    // so a text or a reference is written as the bits of its address rather
    // than converted to a number: a text converted to a number is the number it
    // spells, which reads back as an absent field.
    if (String(fieldOf(call,"callee")) === "blaze_rt_object_set_from_handle") {
      const values = fieldOf(call,"args") as SemanticValue[];
      const owner = this.expression(values[0], NUMBER, depth);
      const field = this.expression(values[1], TEXT, depth);
      const written = values[2];
      const writtenType = fieldOf(written,"type") as SemanticType;
      const dynamicWritten = String(fieldOf(writtenType,"kind")) === "ref" && fieldOf(writtenType,"of") === null && fieldOf(writtenType,"name") === undefined;
      if (dynamicWritten && String(fieldOf(written,"k")) !== "nothing") {
        // The record states the kind of the field, so the runtime reads the
        // handle as the number, text or address the field holds.
        return `${RUNTIME_NAME}_object_set_dynamic_from_handle(${owner}, ${field}, ${this.expression(written, writtenType, depth)})`;
      }
      let value: string;
      if (String(fieldOf(written,"k")) === "nothing") {
        value = "0.0";
      } else if (isTextType(writtenType) || String(fieldOf(written,"k")) === "text") {
        value = `(double)(uintptr_t)(${this.expression(written, TEXT, depth)})`;
      } else if (isReference(writtenType) || isCarriedAsAddress(writtenType)) {
        value = `(double)(uintptr_t)(${this.expression(written, writtenType, depth)})`;
      } else {
        value = this.expression(written, NUMBER, depth);
      }
      return `${RUNTIME_NAME}_object_set_from_handle(${owner}, ${field}, ${value})`;
    }
    const args: string[] = [];
    const bindings: string[] = [];
    (fieldOf(call,"args") as SemanticValue[]).forEach((argument, index) => {
      const builtin = fieldOf(call,"builtin") ? builtinFor(fieldOf(call,"callee")) : null;
      // The type the call states is the one the value is handed over as. It is
      // the builtin's own parameter for almost every builtin, but a settle
      // function carries the value the executor handed it, not the untyped
      // reference the contract has for all four kinds.
      const statedType = (fieldOf(call,"argTypes") as SemanticType[])[index] ?? (builtin !== null ? (fieldOf(builtin,"params") as SemanticType[])[index] : fieldOf(argument,"type"));
      // A cell holds the handle itself, not a number that boxes it: boxing a
      // map's handle leaves the box's payload in the cell, so the next read
      // carries an unrelated handle. A text still goes through the boxer, whose
      // handle is the value the cell keeps.
      const argumentType = fieldOf(argument,"type") as SemanticType;
      const statePointer = String(fieldOf(call,"callee")) === "blaze_rt_state_set" && index === 1 &&
        (String(fieldOf(argumentType,"kind")) === "text" || String(fieldOf(argumentType,"kind")) === "slice" ||
         String(fieldOf(argumentType,"kind")) === "array" || String(fieldOf(argumentType,"kind")) === "ptr" ||
         (String(fieldOf(argumentType,"kind")) === "ref" && fieldOf(argumentType,"name") !== undefined));
      const targetType = String(fieldOf(call,"callee")) === "blaze_rt_state_set" && index === 1 &&
        isNumber(argumentType) && !isWideType(argumentType)
        ? argumentType
        : statedType;
      // A text local is held in a cell, and a parameter declared `boxedtext` is
      // handed the cell: that is how a mutable text a nested function writes
      // travels. A parameter declared `text` is the string itself, so the value
      // is read through the cell — passing the cell made the callee a pointer
      // where a string was expected.
      const parameter = builtin !== null ? null : fieldOf((fieldOf(fieldOf(call,"signature"),"params") as FunctionParam[])[index] ?? {}, "type");
      if (String(fieldOf(argument,"k")) === "local" && isTextType(fieldOf(argument,"type")) && this.boxedText(this.names.read(String(fieldOf(argument,"name")))) && String(parameter) === "boxedtext") {
        args.push(this.nameOf(fieldOf(argument,"name")));
      } else if (statePointer) {
        // The cell keeps the handle that names the block, and the handler
        // takes the block's pointer; boxing it first lost the rows.
        args.push(this.raw(argument, depth));
      } else if (String(fieldOf(call,"callee")) === "blaze_rt_dict_values_from_handle" || String(fieldOf(call,"callee")) === "blaze_rt_dict_values_pointers" || String(fieldOf(call,"callee")) === "blaze_rt_number_of_ref") {
        // The argument is the dynamic word or the pointer itself, not the
        // dynamic box of it: converting it with `to_number` or `box_sequence`
        // named the box instead of the array, and a module table read a
        // second time indexed an empty list. A pointer is handed over as the
        // double whose bits it is; the cell and the list reader cast it back.
        const held = fieldOf(argument,"type") as SemanticType;
        const dynamicWord = String(fieldOf(held,"kind")) === "ref" && fieldOf(held,"of") === null && fieldOf(held,"name") === undefined;
        const raw = this.raw(argument, depth);
        args.push(dynamicWord ? raw : `(double)(uintptr_t)(${raw})`);
      } else {
        args.push(this.expression(argument, targetType, depth));
      }
      // A callee's array parameter carries its length beside it, so pass the
      // length of this argument as the hidden parameter that follows it.
      const paramType = builtin !== null
        ? null
        : ((fieldOf(fieldOf(call,"signature"),"params") as FunctionParam[])[index] !== undefined ? parseType(fieldOf((fieldOf(fieldOf(call,"signature"),"params") as FunctionParam[])[index],"type")) : null);
      if (paramType !== null && (String(fieldOf(paramType,"kind")) === "slice" || String(fieldOf(paramType,"kind")) === "array" || String(fieldOf(paramType,"kind")) === "ptr") && !fieldOf(call,"builtin")) {
        this.placeLength(argument, targetType, paramType, args, depth, bindings);
      }
    });
    if (!fieldOf(call,"builtin")) {
      this.declareCallee(call);
      const symbol = String(fieldOf(fieldOf(call,"signature"),"symbol"));
      const emitted = `${cSymbolName(symbol)}(${args.join(", ")})`;
      return bindings.length === 0 ? emitted : `({ ${bindings.join(" ")} ${emitted}; })`;
    }
    if (String(fieldOf(call,"callee")) === "blaze_rt_state_get") {
      // A named cell holds the bits of the value the module keeps: a pointer,
      // a text, a handle or a number. The type the read states says which of
      // them the bits are, and a pointer is cast back from the address.
      const held = fieldOf(call,"returns");
      const stored = `blaze_dynamic_from_value(${RUNTIME_NAME}_state_get(${args[0]}))`;
      // A wide number is four limbs, not one word, so the cell keeps its
      // decimal text: read the handle out and parse the digits back into the
      // limbs the rest of the body works on.
      if (isWideType(held)) {
        const tmp = this.temporary("blaze_wide_state");
        const wide = String(fieldOf(held,"name")) === "i256" ? "blaze_i256" : "blaze_u256";
        const unbox = String(fieldOf(held,"name")) === "i256" ? `${RUNTIME_NAME}_unbox_i256_text` : `${RUNTIME_NAME}_unbox_u256_text`;
        return `({ ${wide} ${tmp}; ${unbox}(${stored}, &${tmp}); ${tmp}; })`;
      }
      const pointer = String(fieldOf(held,"kind")) === "text" || String(fieldOf(held,"kind")) === "slice" || String(fieldOf(held,"kind")) === "array" || String(fieldOf(held,"kind")) === "ptr"
        || (String(fieldOf(held,"kind")) === "ref" && !(fieldOf(held,"of") === null && fieldOf(held,"name") === undefined));
      return pointer ? `((${declaredType(held)})(uintptr_t)blaze_pointer_of_handle(${stored}))` : stored;
    }
    if (String(fieldOf(call,"callee")) === "blaze_rt_state_set") {
      // What the cell keeps is what the caller hands it. The builtin's own
      // parameter is the dynamic word, so a list handed to the cell was read
      // as that word and the pointer it names was lost.
      const stateArgs = fieldOf(call,"args") as SemanticValue[];
      const actual = stateArgs[1] !== undefined ? fieldOf(stateArgs[1],"type") as SemanticType : null;
      const stated = (fieldOf(call,"argTypes") as SemanticType[])[1] ?? null;
      // The wide decision is the stated type: a wide argument reaches the
      // builtin already boxed, and boxing it a second time is not a value.
      // The pointer decision is the value's own type: the builtin states the
      // dynamic word, and a list handed over as that word lost its rows.
      const held = stated ?? actual;
      const carried = actual ?? stated;
      // The wide value is a struct expression, so it is bound to a name before
      // its address is taken and its decimal text is boxed into the cell.
      if (held !== null && isWideType(held)) {
        const tmp = this.temporary("blaze_wide_state");
        const wide = String(fieldOf(held,"name")) === "i256" ? "blaze_i256" : "blaze_u256";
        const box = String(fieldOf(held,"name")) === "i256" ? `${RUNTIME_NAME}_box_i256_text` : `${RUNTIME_NAME}_box_u256_text`;
        return `({ ${wide} ${tmp} = ${args[1]}; blaze_dynamic_from_value(${RUNTIME_NAME}_state_set(${args[0]}, blaze_value_from_dynamic(${box}(&${tmp})))); })`;
      }
      const pointer = carried !== null && (String(fieldOf(carried,"kind")) === "text" || String(fieldOf(carried,"kind")) === "slice" || String(fieldOf(carried,"kind")) === "array" || String(fieldOf(carried,"kind")) === "ptr"
        || (String(fieldOf(carried,"kind")) === "ref" && !(fieldOf(carried,"of") === null && fieldOf(carried,"name") === undefined)));
      // A pointer is kept as the handle that names the block. The raw address
      // is not a value the cell can answer later: a table of rows read back
      // through it indexed the box rather than the rows.
      const kept = pointer ? `${RUNTIME_NAME}_handle_of_pointer((void*)(${args[1]}))` : args[1] ?? "0.0";
      return `blaze_dynamic_from_value(${RUNTIME_NAME}_state_set(${args[0]}, blaze_value_from_dynamic(${kept})))`;
    }
    if (String(fieldOf(call,"callee")) === "structuredClone") {
      const argument = (fieldOf(call,"args") as SemanticValue[])[0];
      if (argument === undefined) return "0.0";
      if (String(fieldOf(fieldOf(argument,"type"),"kind")) === "primitive" || isTextType(fieldOf(argument,"type"))) return args[0] ?? "0.0";
      if (String(fieldOf(fieldOf(argument,"type"),"kind")) === "slice" || String(fieldOf(fieldOf(argument,"type"),"kind")) === "array") {
        return `((void*)${RUNTIME_NAME}_clone_block(${args[0]}, "${contractText(fieldOf(fieldOf(argument,"type"),"of"))}"))`;
      }
      const held = (fieldOf(call,"argTypes") as SemanticType[])[0];
      const dynamic = held === undefined || String(fieldOf(held,"kind")) !== "ref" || (fieldOf(held,"of") === null && fieldOf(held,"name") === undefined);
      // The clone service takes and answers a tagged value, not the pointer or
      // bare handle this body carries. Box the source into a handle the service
      // reads and unbox its answer into the kind of value the copy is held at.
      const source = dynamic ? args[0] : `blaze_value_ref((void*)(uintptr_t)(${args[0]}))`;
      const copied = `blaze_dynamic_from_value(${RUNTIME_NAME}_clone(blaze_value_from_dynamic(${source})))`;
      return dynamic ? copied : `blaze_pointer_of_handle(${copied})`;
    }
    if (String(fieldOf(call,"callee")) === ARGV_LENGTH) return `${RUNTIME_NAME}_argv_count()`;
    if (String(fieldOf(call,"callee")) === "u256_low") {
      // The low limb is the machine word a narrow use reads, which is the same
      // word the machine backend hands back from its `u256_low` builtin.
      return `(int64_t)(${args[0]}).limbs[0]`;
    }
    if (String(fieldOf(call,"callee")) === "u256_from_u64x2") {
      const out = this.temporary("blaze_wide");
      return `({ blaze_u256 ${out}; ${RUNTIME_NAME}_u256_from_u64x2(&${out}, ${args[0]}, ${args[1]}); ${out}; })`;
    }
    if (String(fieldOf(call,"callee")) === "u256_from_u64x4") {
      const out = this.temporary("blaze_wide");
      return `({ blaze_u256 ${out}; ${RUNTIME_NAME}_u256_from_u64x4(&${out}, ${args[0]}, ${args[1]}, ${args[2]}, ${args[3]}); ${out}; })`;
    }
    // A modular kernel answers a wide number through a pointer, and there is no
    // C operator that computes one: the operands are bound to names first, since
    // an operand may be a call and one written into the argument list would run
    // once per mention.
    if (String(fieldOf(call,"callee")) === "u256_add_mod" || String(fieldOf(call,"callee")) === "u256_sub_mod" || String(fieldOf(call,"callee")) === "u256_mul_mod") {
      const out = this.temporary("blaze_wide");
      const left = this.temporary("blaze_wide");
      const right = this.temporary("blaze_wide");
      const mod = this.temporary("blaze_wide");
      const kernel = String(fieldOf(call,"callee")).slice("u256_".length);
      return (
        `({ blaze_u256 ${out}; ` +
        `const blaze_u256 ${left} = ${args[0]}; ` +
        `const blaze_u256 ${right} = ${args[1]}; ` +
        `const blaze_u256 ${mod} = ${args[2]}; ` +
        `${RUNTIME_NAME}_u256_${kernel}(&${out}, &${left}, &${right}, &${mod}); ${out}; })`
      );
    }
    if (String(fieldOf(call,"callee")) === "u256_div") {
      const out = this.temporary("blaze_wide");
      const left = this.temporary("blaze_wide");
      const right = this.temporary("blaze_wide");
      return (
        `({ blaze_u256 ${out}; ` +
        `const blaze_u256 ${left} = ${args[0]}; ` +
        `const blaze_u256 ${right} = ${args[1]}; ` +
        `${RUNTIME_NAME}_u256_div(&${out}, &${left}, &${right}); ${out}; })`
      );
    }
    if (String(fieldOf(call,"callee")) === "u256_invert_mod") {
      const out = this.temporary("blaze_wide");
      const value = this.temporary("blaze_wide");
      const mod = this.temporary("blaze_wide");
      return (
        `({ blaze_u256 ${out}; ` +
        `const blaze_u256 ${value} = ${args[0]}; ` +
        `const blaze_u256 ${mod} = ${args[1]}; ` +
        `${RUNTIME_NAME}_u256_invert_mod(&${out}, &${value}, &${mod}); ${out}; })`
      );
    }
    if (String(fieldOf(call,"callee")) === "fetch" || String(fieldOf(call,"callee")) === "http.request") {
      const url = this.expression((fieldOf(call,"args") as SemanticValue[])[0], null, depth);
      const method = this.expression((fieldOf(call,"args") as SemanticValue[])[1], null, depth);
      const headers = this.expression((fieldOf(call,"args") as SemanticValue[])[2], null, depth);
      const body = this.expression((fieldOf(call,"args") as SemanticValue[])[3], null, depth);
      const bodyText = (String(fieldOf(fieldOf((fieldOf(call,"args") as SemanticValue[])[3],"type"),"kind")) === "ptr" || String(fieldOf(fieldOf((fieldOf(call,"args") as SemanticValue[])[3],"type"),"kind")) === "text") ? body : `blaze_rt_to_text(blaze_value_from_dynamic(${body}))`;
      return `({ const char *blaze_http_req_body = ${bodyText}; size_t blaze_http_req_len = strlen(blaze_http_req_body); size_t blaze_http_len = 0; const char *blaze_http_resp = blaze_http_client_request(${url}, ${method}, ${headers}, (const unsigned char*)blaze_http_req_body, blaze_http_req_len, 10000, &blaze_http_len); blaze_value_ref((void*)(blaze_rt_string_new((const unsigned char*)))blaze_http_resp, blaze_http_len); })`;
    }
    // `parseInt(text)` and `Number(text)` are the number a value states: a
    // text is the number its text says, which the runtime reads out of the box
    // it makes of the pointer it is. A number and a dynamic value are already
    // the value it reads.
    if (String(fieldOf(call,"callee")) === "BigInt") {
      // A whole number as the wide integer the language holds it in. The value
      // is an integer double, which is exact below 2^53 and has trailing zero
      // bits above it; each 64 bit limb is read by the arithmetic the double
      // already carries.
      const out = this.temporary("blaze_wide");
      return (
        `({ blaze_u256 ${out}; double blaze_wide_value = (${args[0] ?? "0.0"}); ` +
        `double blaze_wide_rest = blaze_wide_value < 0.0 ? -blaze_wide_value : blaze_wide_value; ` +
        `uint64_t blaze_wide_l0 = (uint64_t)fmod(blaze_wide_rest, 18446744073709551616.0); ` +
        `double blaze_wide_high = floor(blaze_wide_rest / 18446744073709551616.0); ` +
        `uint64_t blaze_wide_l1 = (uint64_t)fmod(blaze_wide_high, 18446744073709551616.0); ` +
        `blaze_wide_high = floor(blaze_wide_high / 18446744073709551616.0); ` +
        `uint64_t blaze_wide_l2 = (uint64_t)fmod(blaze_wide_high, 18446744073709551616.0); ` +
        `blaze_wide_high = floor(blaze_wide_high / 18446744073709551616.0); ` +
        `uint64_t blaze_wide_l3 = (uint64_t)blaze_wide_high; ` +
        `if (blaze_wide_value < 0.0) { uint64_t blaze_carry = 1; ` +
        `blaze_wide_l0 = ~blaze_wide_l0 + blaze_carry; blaze_carry = blaze_wide_l0 < blaze_carry ? 1 : 0; ` +
        `blaze_wide_l1 = ~blaze_wide_l1 + blaze_carry; blaze_carry = blaze_wide_l1 < blaze_carry ? 1 : 0; ` +
        `blaze_wide_l2 = ~blaze_wide_l2 + blaze_carry; blaze_carry = blaze_wide_l2 < blaze_carry ? 1 : 0; ` +
        `blaze_wide_l3 = ~blaze_wide_l3 + blaze_carry; } ` +
        `${RUNTIME_NAME}_u256_from_u64x4(&${out}, blaze_wide_l0, blaze_wide_l1, blaze_wide_l2, blaze_wide_l3); ${out}; })`
      );
    }
    if (String(fieldOf(call,"callee")) === "parseInt" || String(fieldOf(call,"callee")) === "Number") {
      // A wide whole number is read as the decimal the formatter writes, which
      // is the double `Number(BigInt)` answers; the runtime's formatter and the
      // C library's reader do the conversion with the one rounding.
      const first = (fieldOf(call,"args") as SemanticValue[])[0];
      if (String(fieldOf(call,"callee")) === "Number" && first !== undefined && isWideType(fieldOf(first,"type"))) {
        const signed = String(fieldOf(fieldOf(first,"type"),"kind")) === "primitive" && String(fieldOf(fieldOf(first,"type"),"name")) === "i256";
        return `({ ${signed ? "blaze_i256" : "blaze_u256"} blaze_wide = ${this.raw(first, depth)}; ${RUNTIME_NAME}_${signed ? "i256" : "u256"}_to_double(&blaze_wide); })`;
      }
      // The argument is read at the parameter's type, which is a value the
      // runtime holds: a text arrives boxed, and the runtime reads the number
      // the value says out of it.
      return `${RUNTIME_NAME}_to_number(${args[0] ?? "0.0"})`;
    }
    if (String(fieldOf(call,"callee")) === "Number.parseInt") {
      // The text is read at the parameter the runtime declares: a text the
      // read holds is the pointer itself, and a value the read cannot name is
      // the text it holds.
      const first = (fieldOf(call,"args") as SemanticValue[])[0];
      const text = first !== undefined && isTextType(fieldOf(first,"type")) ? this.raw(first, depth) : `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${args[0] ?? "0.0"}))`;
      return `${RUNTIME_NAME}_parse_int(${text}, ${args[1] ?? "0.0"})`;
    }
    if (String(fieldOf(call,"callee")) === "String.fromCodePoint") {
      return `${RUNTIME_NAME}_from_code_point(${args[0] ?? "0.0"})`;
    }
    // `new Promise(executor)`: the promise the runtime holds, with the executor
    // called while it is the current promise. The executor is the function the
    // arrow lifted to, and the captures are the values its call is handed.
    if (String(fieldOf(call,"callee")) === "Promise") {
      const cb = (fieldOf(call,"args") as SemanticValue[])[0];
      let invoke = `${args[0] ?? "0" }()`;
      if (cb !== undefined && String(fieldOf(cb,"k")) === "functionRef") {
        const captures = Array.isArray((fieldOf(cb,"captures") as CaptureRef[])) ? (fieldOf(cb,"captures") as CaptureRef[]) : [];
        const symbol = String(fieldOf(cb,"symbol") ?? fieldOf(cb,"name"));
        // Newer IR carries the lifted function's actual signature. Older stored
        // IR only has its captures, so retain the equivalent legacy declaration.
        const stated = fieldOf(cb,"signature") as FunctionSignature | undefined;
        const signature: FunctionSignature = stated !== undefined && stated !== null
          ? { ...stated, symbol }
          : {
              name: fieldOf(cb,"name"),
              symbol,
              params: captures.map((capture: { name: string; type: SemanticType }, at: number) => ({
                name: `capture${at}`,
                type: contractText(fieldOf(capture,"type")),
              })),
              returns: "void",
            };
        // The executor is a function of this file, and the C of this function
        // declares every function it calls: the declaration is the lifted
        // function's, with the values it captured as its parameters.
        this.declareClosureCode(signature);
        const invokeArgs: string[] = [];
        const invokeBindings: string[] = [];
        for (const [at, capture] of captures.entries()) {
          const parameter = (fieldOf(signature,"params") as FunctionParam[])[at];
          const target = parameter === undefined ? capture.type : parseType(fieldOf(parameter,"type"));
          const value: SemanticValue = { k: "local", type: capture.type, name: capture.name };
          invokeArgs.push(this.expression(value, target, depth));
          if (isSequence(target)) this.placeLength(value, target, target, invokeArgs, depth, invokeBindings);
        }
        const invoked = `${cSymbolName(symbol)}(${invokeArgs.join(", ")})`;
        invoke = invokeBindings.length === 0 ? invoked : `({ ${invokeBindings.join(" ")} ${invoked}; })`;
      }
      return `({ BlazeValue blaze_promise = blaze_promise_new(); blaze_current_promise = blaze_promise; ${invoke}; blaze_current_promise = blaze_value_null(); blaze_dynamic_from_value(blaze_promise); })`;
    }
    // A promise executor settles the promise the runtime holds as the current
    // one: the value is a text, nothing, a reference or a number, and the
    // runtime's service for the one it is.
    if (String(fieldOf(call,"callee")) === "resolve" || String(fieldOf(call,"callee")) === "onFulfilled" || String(fieldOf(call,"callee")) === "__promise_resolve" || String(fieldOf(call,"callee")) === PROMISE_RESOLVE) {
      const arg = (fieldOf(call,"args") as SemanticValue[])[0];
      if (arg !== undefined && isTextType(fieldOf(arg,"type"))) return `(blaze_promise_resolve_current_text(${args[0]}), 0.0)`;
      if (arg !== undefined && String(fieldOf(arg,"k")) === "nothing") return `(blaze_promise_resolve_current_null(), 0.0)`;
      if (arg !== undefined && String(fieldOf(fieldOf(arg,"type"),"kind")) === "ref") {
        const shaped = fieldOf(fieldOf(arg,"type"),"name") !== undefined;
        const held = shaped ? `blaze_value_ref((void*)(${args[0]}))` : args[0];
        return `(blaze_promise_resolve_current_value(${held}), 0.0)`;
      }
      return `(blaze_promise_resolve_current(${args[0] ?? "0.0"}), 0.0)`;
    }
    if (String(fieldOf(call,"callee")) === "reject" || String(fieldOf(call,"callee")) === "onRejected" || String(fieldOf(call,"callee")) === "__promise_reject" || String(fieldOf(call,"callee")) === PROMISE_REJECT) {
      const arg = (fieldOf(call,"args") as SemanticValue[])[0];
      const text = arg === undefined
        ? `""`
        : String(fieldOf(arg,"k")) === "text" || String(fieldOf(arg,"k")) === "const" || isTextType(fieldOf(arg,"type"))
          ? args[0]
          : `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${args[0]}))`;
      return `(blaze_promise_reject(blaze_current_promise, ${text}), 0.0)`;
    }
    const result = builtinExpression(fieldOf(call,"callee"), args);
    // A dictionary hands back the handle a reference was stored under, while a
    // shaped reference is the pointer itself in generated C. Reading one as the
    // other without unwrasking the handle made a field read follow a registry
    // index as if it were an address.
    const returns = fieldOf(call,"returns") as SemanticType;
    if (String(fieldOf(returns,"kind")) === "ref" && fieldOf(returns,"name") !== undefined && String(fieldOf(call,"callee")).startsWith("blaze_rt_dict_")) {
      return `blaze_pointer_of_handle(${result})`;
    }
    return result;
  }

  /**
   * The HTTP calls a module function may make.
   *
   * The request and the response are the runtime's own, and a reference is
   * carried as a double by this backend: the address is read out of the double
   * the handle is held in. The text a call hands back is borrowed from the
   * request, and it is there for as long as the request is being served.
   */
  private httpCall(call: SemanticCall, depth: number): string | null {
    const handle = (at: number): string => `(void*)(uintptr_t)(${this.raw((fieldOf(call,"args") as SemanticValue[])[at], depth)})`;
    const text = (at: number): string => this.raw((fieldOf(call,"args") as SemanticValue[])[at], depth);
    switch (String(fieldOf(call,"callee"))) {
      case "http.requestPath":
        this.httpExtern("blaze_http_req_path");
        return `blaze_http_req_path(${handle(0)})`;
      case "http.requestMethod":
        this.httpExtern("blaze_http_req_method");
        return `blaze_http_req_method(${handle(0)})`;
      case "http.requestHeader":
        this.httpExtern("blaze_http_req_header");
        return `blaze_http_req_header(${handle(0)}, ${text(1)})`;
      case "http.requestBody":
        this.httpExtern("blaze_http_req_body");
        return `blaze_http_req_body(${handle(0)}, NULL)`;
      case "http.responseStatus":
        this.httpExtern("blaze_http_resp_status");
        return `blaze_http_resp_status(${handle(0)}, (uint16_t)(${text(1)}))`;
      case "http.responseHeader":
        this.httpExtern("blaze_http_resp_header");
        return `blaze_http_resp_header(${handle(0)}, ${text(1)}, ${text(2)})`;
      case "http.responseBody": {
        this.httpExtern("blaze_http_resp_body");
        /* The body is held in a temporary: it is passed to the runtime and
           measured there, and a value that is computed twice is computed
           twice. */
        return `({ const char *blaze_http_body_text = (const char *) ${text(1)};` +
          ` blaze_http_resp_body(${handle(0)}, (const unsigned char *) blaze_http_body_text, ${RUNTIME_NAME}_text_length(blaze_http_body_text)); })`;
      }
      case "http.responseEnd": {
        this.httpExtern("blaze_http_resp_body");
        this.httpExtern("blaze_http_resp_complete");
        /* The body is written before the response is completed, and the
           response is completed by the call that ends it: a handler that ends
           a response with a body sends that body. */
        if ((fieldOf(call,"args") as SemanticValue[]).length < 2) return `blaze_http_resp_complete(${handle(0)})`;
        return `({ const char *blaze_http_body_text = (const char *) ${text(1)};` +
          ` blaze_http_resp_body(${handle(0)}, (const unsigned char *) blaze_http_body_text, ${RUNTIME_NAME}_text_length(blaze_http_body_text));` +
          ` blaze_http_resp_complete(${handle(0)}); })`;
      }
      case "http.createServer": {
        // A lifted module initializer can name the server a program body
        // starts. The driver starts the listening server itself; what the
        // initializer's call answers is the handle of the callback it names.
        // No function backend starts the server: the program driver does that
        // where `server.listen` is written, so a lifted initializer's handle is
        // never read. Naming the callback here would add an undefined link to a
        // standalone probe of this function; no handle is the honest answer.
        return "0.0";
      }
      default:
        return null;
    }
  }

  /** A declaration of the HTTP adapter, linked with the program. */
  private httpExtern(symbol: string): void {
    if (this.externs.has(symbol)) return;
    const declaration = HTTP_EXTERNS[symbol];
    if (declaration === undefined) {
      throw backendError(`the HTTP adapter has no ${symbol}`, "the HTTP ABI is the one runtime/http.ts states");
    }
    this.externs.set(
      symbol,
      `/* defined by the HTTP adapter, linked with the program */\nextern ${declaration};`,
    );
  }

  /** Whether a text local is held in a cell, which is what a boxed parameter is handed. */
  private boxedText(name: unknown): boolean {
    return this.boxedTexts.has(String(name));
  }

  /** The C name a value's local was given, which a readonly table cannot be read from in a closure. */
  private nameOf(value: unknown): string {
    return this.names.read(String(value));
  }

  /**
   * Named records another function's signature mentions but this one does not
   * lay out. C needs the name declared at file scope: using it only in a call's
   * parameter list declares a different, local and incomplete struct, and the
   * cast at the call site then names a type the callee does not take.
   */
  private foreignStructs(): string[] {
    const laid = new Set(Object.keys(fieldOf(this.fn, "objects") as Record<string, unknown>));
    const names = new Set<string>();
    for (const declaration of this.externs.values()) {
      for (const match of declaration.matchAll(/struct ([A-Za-z_][A-Za-z0-9_]*)\*/g)) {
        if (!laid.has(match[1])) names.add(match[1]);
      }
    }
    return [...names].sort().map((name) => `struct ${name};`);
  }

  /** A declaration of another function of this program, so the C can call it. */
  private declareCallee(call: SemanticCall): void {
    const symbol = String(fieldOf(fieldOf(call,"signature"),"symbol"));
    if (symbol === String(fieldOf(this.fn,"symbol")) || this.externs.has(symbol)) return;
    const parameters = cParameterList(fieldOf(fieldOf(call,"signature"),"params") as FunctionParam[]);
    this.externs.set(
      symbol,
      `/* defined by another function of this program, and linked beside this one */\nextern ${declaredType(parseType(fieldOf(fieldOf(call,"signature"),"returns")))} ${cSymbolName(symbol)}(${parameters || "void"});`,
    );
  }

  /** `http.serve(port)`: create the server, register the default handler, run it.
   * `blaze_http_server_run` never returns, so nothing after the call runs. */
  private httpServe(call: SemanticCall, depth: number): void {
    const port = this.expression((fieldOf(call,"args") as SemanticValue[])[0], USIZE, depth);
    const server = this.temporary("blaze_http_server");
    this.write([
      `${pad(depth)}void *${server} = blaze_http_server_new(NULL, (uint16_t)${port});`,
      `${pad(depth)}blaze_http_route_register(${server}, "*", "*", blaze_http_default_handler);`,
      `${pad(depth)}blaze_http_server_run(${server});`,
    ]);
    this.externs.set(
      "blaze_http_default_handler",
      `/* defined by the HTTP adapter, linked with the program */\nextern void blaze_http_default_handler(void *, void *);`,
    );
  }

  private httpRequest(call: SemanticCall, depth: number): void {
    const cstr = (index: number) => this.expression((fieldOf(call,"args") as SemanticValue[])[index], null, depth);
    const url = cstr(0);
    const method = cstr(1);
    const headers = cstr(2);
    const body = cstr(3);
    this.write([
      `${pad(depth)}(void)({ const char *blaze_http_req_body = ${body}; size_t blaze_http_req_len = strlen(blaze_http_req_body); size_t blaze_http_len = 0; const char *blaze_http_resp = blaze_http_client_request(${url}, ${method}, ${headers}, (const unsigned char*)blaze_http_req_body, blaze_http_req_len, 10000, &blaze_http_len); blaze_value_ref((void*)(blaze_rt_string_new((const unsigned char*)))blaze_http_resp, blaze_http_len); });`,
    ]);
    this.externs.set(
      "blaze_http_client_request",
      `/* defined by the HTTP adapter, linked with the program */\nextern const char* blaze_http_client_request(const char*, const char*, const char*, const unsigned char*, size_t, int, size_t*);`,
    );
  }

  private element(buffer: string, index: SemanticValue, depth: number): string {
    return `${this.names.read(buffer)}[${this.expression(index, USIZE, depth)}]`;
  }

  /**
   * An object, allocated and filled as one value. C binds no temporary inside
   * an expression, so the object is built by a statement expression: the one
   * form that keeps an object inside the arm of a conditional it was written
   * in, which is what an object built as a value means.
   */
  /** The type the layout of an object gives one of its fields. */
  private declaredField(layout: string, field: string): SemanticType | null {
    const layoutEntry = fieldOf(this.fn,"objects")[layout];
    const found = layoutEntry === undefined ? undefined : (fieldOf(layoutEntry,"fields") as { name: string; type: string; offset: number; }[]).find((one) => String(fieldOf(one,"name")) === field);
    return found === undefined ? null : parseType(fieldOf(found,"type"));
  }

  /**
   * An object literal, at the layout it was written in or at the layout a use
   * declares.
   *
   * A literal is laid out at the shape its own fields write. A value of a
   * tagged union is read at the union's layout, whose field order is the whole
   * union's, so the two are not the same struct even when the fields are a
   * subset: `of` sat at +16 in a literal and +64 in the union it was read at,
   * and the reader took the bytes after the object for the field. A use that
   * names a layout every field of the literal fits in is built at that layout
   * instead, cleared, so a field the arm does not write is the zero the source
   * reads.
   */
  private buildObject(value: SemanticValue & { k: "newObject" }, target?: string): string {
    const literal = String(fieldOf(value,"layout"));
    const layoutName = target === undefined ? literal : target;
    const converted = layoutName !== literal;
    const name = this.temporary("blaze_object");
    const written = (fieldOf(value,"fields") as { name: string; value: SemanticValue; }[]).map((field) => {
      // A field is read at the type its layout declares. A dynamic value stored
      // into a text or number field must cross the same conversion a call
      // argument crosses; lowering it with no expected type left the handle's
      // double in a `const char*` or numeric field.
      const declared = this.declaredField(layoutName, fieldOf(field,"name"));
      const expr = this.expression(fieldOf(field,"value"), declared, 0, true);
      // A field that holds no value starts as nothing, and nothing is written
      // the way the field reads it: a number is zero and a pointer is null.
      // A reference the source left unshaped is a `double` here and not a
      // pointer, so nothing is written into it as one.
      const unshaped = declared !== null && String(fieldOf(declared,"kind")) === "ref" && fieldOf(declared,"of") === null && fieldOf(declared,"name") === undefined;
      const pointer = declared !== null && !unshaped && (
        String(fieldOf(declared,"kind")) === "text" || String(fieldOf(declared,"kind")) === "slice" || String(fieldOf(declared,"kind")) === "ptr" || String(fieldOf(declared,"kind")) === "array" || String(fieldOf(declared,"kind")) === "ref"
      );
      const assigned = expr === "NULL" ? (pointer ? "NULL" : "0.0") : expr;
      return `((${name})->${cMemberName(fieldOf(field,"name"))} = ${assigned});`;
    });
    const size = `sizeof(struct ${layoutName})`;
    const allocation = !converted && this.writesEveryField(value)
      ? `${RUNTIME_NAME}_allocate_uninitialized(${size})`
      : `${RUNTIME_NAME}_object_new(${size}, _Alignof(struct ${layoutName}))`;
    // The descriptor names the fields the literal wrote, in source order, with
    // the offset and type the layout gives each one. A field the literal did
    // not write is absent to a dynamic reader and the zero the cleared block
    // holds to a static one, whichever layout the object was built at.
    // Optional fields padded with zero for layout compatibility are not source
    // keys. Each piece is a literal of its own so the NUL that ends it cannot
    // take the first digit of the offset into an octal escape.
    const layout = fieldOf(this.fn,"objects")[layoutName] as { fields: { name: string; type: string; offset: number }[] } | undefined;
    const described = layout === undefined
      ? []
      : (fieldOf(value,"fields") as { name: string; value: SemanticValue }[])
          .map((field) => layout.fields.find((entry) => String(fieldOf(entry,"name")) === String(fieldOf(field,"name"))))
          .filter((field): field is { name: string; type: string; offset: number } => field !== undefined);
    const fields = layout === undefined
      ? ""
      : `${described
          .map((field) => `${cStringLiteral(String(fieldOf(field,"name")))} "\\000" ${cStringLiteral(String(fieldOf(field,"offset")))} "\\000" ${cStringLiteral(String(fieldOf(field,"type")))} "\\000"`)
          .join(" ")} "\\000"`;
    const fullFields = layout === undefined
      ? ""
      : `${layout.fields
          .map((field) => `${cStringLiteral(String(fieldOf(field,"name")))} "\\000" ${cStringLiteral(String(fieldOf(field,"offset")))} "\\000" ${cStringLiteral(String(fieldOf(field,"type")))} "\\000"`)
          .join(" ")} "\\000"`;
    const register = layout === undefined
      ? ""
      : `static int ${name}_layout_registered = 0; if (!${name}_layout_registered) { ${name}_layout_registered = 1; ${RUNTIME_NAME}_named_layout_register(${cStringLiteral(layoutName)}, ${fullFields}); } `;
    const describe = layout === undefined ? "" : ` ${RUNTIME_NAME}_object_describe(${name}, ${fields});`;
    return `({ ${register}struct ${layoutName}* ${name} = (struct ${layoutName}*)${allocation};${describe} ${written.join(" ")} ${name}; })`;
  }

  /**
   * The declared layout a literal is built at, where a use names one whose
   * fields the literal all writes.
   */
  private objectTarget(value: SemanticValue & { k: "newObject" }, as: SemanticType | null): string | null {
    if (as === null || String(fieldOf(as,"kind")) !== "ref") return null;
    const target = fieldOf(as,"name") as string | undefined;
    if (target === undefined || target === String(fieldOf(value,"layout"))) return null;
    const layout = fieldOf(this.fn,"objects")[target] as { fields: { name: string }[] } | undefined;
    if (layout === undefined) return null;
    const names = new Set(layout.fields.map((field) => String(fieldOf(field,"name"))));
    for (const field of fieldOf(value,"fields") as { name: string }[]) {
      if (!names.has(String(fieldOf(field,"name")))) return null;
    }
    return target;
  }

  /**
   * A dynamic value read at the named record a use declares.
   *
   * A dictionary handle is not a record pointer: the layout is what says where
   * each field sits, and only the record the view builds carries that layout.
   * Where the value is already a record, the helper answers its pointer.
   */
  private recordPointer(type: SemanticType, written: string): string {
    const name = fieldOf(type, "name") as string | undefined;
    const layout = name === undefined
      ? undefined
      : fieldOf(this.fn, "objects")[name] as { fields: { name: string; type: string; offset: number }[] } | undefined;
    if (layout === undefined) return `(${declaredType(type)})(uintptr_t)blaze_pointer_of_handle(${written})`;
    this.recordViews = true;
    const fields = layout.fields
      .map((field) => `${cStringLiteral(field.name)} "\\000" ${cStringLiteral(String(field.offset))} "\\000" ${cStringLiteral(field.type)} "\\000"`)
      .join(" ");
    const descriptor = fields === "" ? "\"\\000\"" : `${fields} "\\000"`;
    return `(${declaredType(type)})({ static int blaze_view_layout_registered = 0; if (!blaze_view_layout_registered) { blaze_view_layout_registered = 1; ${RUNTIME_NAME}_named_layout_register(${cStringLiteral(String(name))}, ${descriptor}); } blaze_record_view((double)(${written}), sizeof(struct ${name}), _Alignof(struct ${name}), ${descriptor}); })`;
  }

  /**
   * Whether an object literal writes every field its layout has, which is what
   * decides the block it is given.
   *
   * One that does is a caller of the runtime's `allocate_uninitialized`, whose
   * own note names an object literal as what it is for: every field of the
   * payload is written before any of it is read, so a block cleared first is a
   * pass over the object the program never asked for. One that leaves a field
   * out keeps the cleared block — a program is allowed to read a field it never
   * wrote, the source answers that read as a zero, and the zero is what the
   * clearing is for.
   *
   * Two things answer no on their own. A layout the function does not carry is
   * a layout the emitter cannot read, so a field it cannot see is not one it
   * can call written. And the uncleared block carries the runtime's default
   * alignment rather than the layout's own: a field is at most a pointer wide,
   * so no layout asks for more than that today, and the check is what keeps
   * that true rather than what makes it true.
   */
  private writesEveryField(value: SemanticValue & { k: "newObject" }): boolean {
    const layout = fieldOf(this.fn,"objects")[fieldOf(value,"layout")];
    if (layout === undefined || fieldOf(layout,"align") > DEFAULT_ALIGNMENT) return false;
    const written = new Set((fieldOf(value,"fields") as { name: string; value: SemanticValue; }[]).map((field) => fieldOf(field,"name")));
    return (fieldOf(layout,"fields") as { name: string; type: string; offset: number; }[]).every((field) => written.has(fieldOf(field,"name")));
  }

  /** A value read as the type a use fixes it at. */
  private expression(value: SemanticValue, as: SemanticType | null, depth: number, preserveFieldAbsence = false): string {
    if (String(fieldOf(value,"k")) === "select") return this.selectExpression(value as SemanticValue & { k: "select" }, as, depth);
    if (String(fieldOf(value,"k")) === "newObject") {
      const target = this.objectTarget(value as SemanticValue & { k: "newObject" }, as);
      if (target !== null) return this.buildObject(value as SemanticValue & { k: "newObject" }, target);
    }
    let written = this.raw(value, depth);
    // A block service states the element type of the block it answers, but
    // the C it returns is the pointer the runtime allocated: a text block is
    // `char**`, and a local read as one is `const char**`. The read is the
    // cast between the two pointers.
    if (as !== null && String(fieldOf(value,"k")) === "call" && isSequence(as) && isSequence(fieldOf(value,"type"))) {
      written = `(${declaredType(as)})(uintptr_t)(${written})`;
    }
    // A local's read can be typed by its use, but its declaration is what says
    // how the value is represented in C. Conversions must follow the slot (a
    // dynamic handle stored under a name read as text), not relabel the read.
    const local = String(fieldOf(value, "k")) === "local" ? this.names.declared(String(fieldOf(value,"name"))) : null;
    const carried = local !== null
      ? local.type ?? fieldOf(value,"type") as SemanticType
      : fieldOf(value, "type") as SemanticType;
    // `blaze_pointer_of_handle` answers the address as the double its ABI
    // carries, while the IR types the call as the reference it resolved. A
    // shaped read is the pointer that address is; a dynamic read keeps the
    // double, which is what a dynamic field stores.
    const bridged = String(fieldOf(value,"k")) === "call" &&
      String(fieldOf(fieldOf(value,"call"),"callee")) === "blaze_rt_pointer_or_handle";
    const dynamicCarried = bridged || (String(fieldOf(carried,"kind")) === "ref" &&
      fieldOf(carried,"of") === null && fieldOf(carried,"name") === undefined);
    if (String(fieldOf(value,"k")) === "call" &&
      String(fieldOf(fieldOf(value,"call"),"callee")) === "blaze_pointer_of_handle" &&
      isReference(carried) && !dynamicCarried) {
      written = `(${declaredType(carried)})(uintptr_t)(${written})`;
    }
    const promisedRecord = String(fieldOf(value,"k")) === "call" &&
      String(fieldOf(fieldOf(value,"call"),"callee")) === "Promise.await.value" &&
      isReference(fieldOf(value,"type")) && fieldOf(fieldOf(value,"type"),"name") !== undefined;
    if (promisedRecord) {
      // The await service answers a dynamic handle even when the payload's IR
      // type names a record. A runtime service taking that handle reads it as
      // written; a named-reference use crosses through the pointer it holds.
      if (as !== null && isNumber(as)) return written;
      if (as !== null && isReference(as)) {
        return String(fieldOf(as,"kind")) === "ref" && fieldOf(as,"of") === null && fieldOf(as,"name") === undefined
          ? written
          : this.recordPointer(as, written);
      }
      if (as !== null && isTextType(as)) return `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${written}))`;
    }
    const asAny = as !== null && String(fieldOf(as,"kind")) === "ref" && fieldOf(as,"of") === null && fieldOf(as,"name") === undefined;
    // An absence read at a type is the zero of *that* type: a field of a text
    // the literal left out is the null pointer, and the handle of an unshaped
    // reference is the number zero, whichever type the null was written at.
    if (String(fieldOf(value,"k")) === "nothing" && as !== null) return nothingOf(value, as);
    // A call that answers nothing is still a call: a use that reads it at
    // another type takes the absence the call answered *after* it runs, so the
    // call is not dropped from the program by the conversion.
    if (String(fieldOf(carried,"kind")) === "void" && as !== null && String(fieldOf(as,"kind")) !== "void") {
      return `(${written}, ${asAny ? `${RUNTIME_NAME}_box_null()` : absenceOf(as)})`;
    }
    const fromLegacyDynamic = this.dynamicHandleValue(value);
    if (fromLegacyDynamic) {
      // Some stored IR still calls these services f64 even though their C
      // answer is a dynamic handle. Convert at the use, not by relabelling the
      // double as a pointer or boxing the handle as a number.
      if (as === null || asAny) return written;
      if (isTextType(as)) return `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${written}))`;
      if (isBoolean(as)) return `(${RUNTIME_NAME}_to_number(${written}) != 0.0)`;
      if (isNumber(as)) return `${RUNTIME_NAME}_to_number(${written})`;
      if (isReference(as) && !(String(fieldOf(as,"kind")) === "ref" && fieldOf(as,"of") === null && fieldOf(as,"name") === undefined)) {
        return this.recordPointer(as, written);
      }
    }
    if (asAny) {
      // The bridge already answers the word a dynamic value is: an address for
      // a record, the handle for a dictionary. Boxing it again cast a handle's
      // bits through a pointer the value never named.
      if (String(fieldOf(value,"k")) === "call" &&
          String(fieldOf(fieldOf(value,"call"),"callee")) === "blaze_rt_pointer_or_handle") {
        return written;
      }
      // `number_of_ref` already answers the dynamic word a reference is: the
      // number its pointer makes is the handle a dynamic value carries, not a
      // number to box again.
      if (String(fieldOf(value,"k")) === "call" &&
          String(fieldOf(fieldOf(value,"call"),"callee")) === "blaze_rt_number_of_ref") {
        return written;
      }
      // A name a cell holds is declared at its own width even where the use
      // erases it to an untyped reference — a call inlined into a module getter
      // leaves the wide value under a name whose read says `ref<any>`. The
      // declaration is what says how the value is carried.
      if (isWideType(carried)) {
        // A wide number is four limbs and not the one word the number boxer
        // takes. It is boxed under the bigint kind, which carries the decimal
        // for `typeof` and for the read back into limbs.
        const tmp = this.temporary("blaze_wide_box");
        const wide = String(fieldOf(carried,"name")) === "i256" ? "blaze_i256" : "blaze_u256";
        const box = String(fieldOf(carried,"name")) === "i256" ? `${RUNTIME_NAME}_box_i256` : `${RUNTIME_NAME}_box_u256`;
        return `({ ${wide} ${tmp} = ${written}; ${box}(&${tmp}); })`;
      }
      if (isTextType(carried) || String(fieldOf(value, "k")) === "text") {
        return `${RUNTIME_NAME}_box_string(${written})`;
      }
      if (isBoolean(carried)) return `${RUNTIME_NAME}_box_bool(${written} ? 1 : 0)`;
      if (isNumber(carried)) return `${RUNTIME_NAME}_box_number(${written})`;
      if (isSequence(carried)) {
        // A list handed to a use that reads a value the compiler cannot name is
        // the dynamic array of its elements: the block and the length its header
        // measures are boxed one element at a time, so the value is the list and
        // not an empty array. A text or a truth is boxed as itself; every other
        // element — a number, a reference, another list — is one eight-byte
        // word, which is what the machine backend writes too. A reference is a
        // handle whose bits are already the word the dynamic array holds.
        const element = elementTypeOf(carried);
        // A named reference and a block are pointers the dynamic list holds as
        // handles; an unshaped reference is already the word the list holds,
        // and a number, a text and a truth are boxed as themselves. The kind is
        // the element type the declaration names, not what the elements turn
        // out to hold.
        const shape = this.sequenceShape(element);
        return `${RUNTIME_NAME}_box_sequence((const void*)(${written}), ${shape.size}, (int64_t)${shape.kind})`;
      }
      if (String(fieldOf(carried,"kind")) === "ref" && fieldOf(carried,"of") === null && fieldOf(carried,"name") === undefined) return written;
      if (isReference(carried)) return `blaze_value_ref((void*)(${written}))`;
      return `${RUNTIME_NAME}_box_null()`;
    }
    const fromDynamic = dynamicCarried;
    // A value the runtime holds, read where a text is expected, is the text it
    // says: the handle is the double the runtime unboxes, and a text already
    // is the pointer the parameter takes. The read comes before the branch
    // below, which hands an untyped value straight through because a text is
    // not converted.
    if (fromDynamic && as !== null && isTextType(as)) {
      // A dictionary read at a text is the dictionary's own text read: it
      // answers the text a record field or an entry holds without boxing it
      // into a value the text conversion has to unbox again.
      if (String(fieldOf(value,"k")) === "call" &&
          String(fieldOf(fieldOf(value,"call"),"callee")) === "blaze_rt_dict_get_ref") {
        // The call already carries the conversion the dictionary handle
        // needs; the text read is the same call under the text service's
        // name, not the arguments written out a second time.
        const prefix = `${RUNTIME_NAME}_dict_get_ref(`;
        if (written.startsWith(prefix)) {
          return `${RUNTIME_NAME}_dict_get_text(${written.slice(prefix.length)}`;
        }
      }
      // A field of a record holds the absence of a dynamic value as the null
      // pointer: its reader tests the pointer, and a rendered absence is a
      // string that is always there. A text use elsewhere renders the value
      // the source would print.
      return preserveFieldAbsence
        ? `${RUNTIME_NAME}_to_text_or_absent(${written})`
        : `${RUNTIME_NAME}_text_of_word(${written})`;
    }
    if (fromDynamic && as !== null && isBoolean(as)) return `(${RUNTIME_NAME}_to_number(${written}) != 0.0)`;
    // A dictionary key may be a number read as the text that spells it: the
    // contract says a number is convertible to text, and the runtime renders
    // the value the same way an interpolation does.
    if (as !== null && isTextType(as) && isNumber(carried) && !isTextType(carried)) {
      return `${RUNTIME_NAME}_to_text(blaze_value_number(${written}))`;
    }
    if (as !== null && isTextType(as) && isBoolean(carried)) {
      return `${RUNTIME_NAME}_to_text(blaze_value_boolean(${written} ? 1 : 0))`;
    }
    // A text and a reference are one pointer at a use that says either. A
    // union field shared by arms with different pointer types is exactly that,
    // and the cast keeps the bits the writing arm meant.
    if (as !== null && !dynamicCarried && pointerForm(as) && pointerForm(carried) && declaredType(as) !== declaredType(carried)) {
      return `(${declaredType(as)})(uintptr_t)(${written})`;
    }
    if (as === null || isTextType(carried) || isTextType(as)) {
      // A string a use reads as a number is the number its text states: the
      // language reads the '+text' written in front of one as the number it
      // names, and a string is boxed the runtime reads the pointer it carries
      // out of.
      if (isTextType(carried) && as !== null && isNumber(as) && !isTextType(as)) {
        return `${RUNTIME_NAME}_to_number(${RUNTIME_NAME}_box_string(${written}))`;
      }
      return written;
    }
    // A wide number is a struct, so the cast the conversions below write is a
    // conversion to a non-scalar type, which is not a C source at all. The one
    // conversion there is to a wide number is the widening, and it is the
    // kernel's.
    if (as !== null && isWideType(as) && dynamicCarried) {
      // A wide number stored in a dynamic value is its decimal text, which is
      // what the runtime boxes it as. Reading the handle at the wide type is
      // the unbox, not a widening: a widening would read the handle's bits as
      // the low limb of a number the handle never was.
      const wide = String(fieldOf(as,"name")) === "i256" ? "blaze_i256" : "blaze_u256";
      const unbox = String(fieldOf(as,"name")) === "i256" ? `${RUNTIME_NAME}_unbox_i256_text` : `${RUNTIME_NAME}_unbox_u256_text`;
      const out = this.temporary("blaze_wide_handle");
      return `({ ${wide} ${out}; ${unbox}(${written}, &${out}); ${out}; })`;
    }
    if (isWideType(as)) return this.widen(written, carried, as);
    if (isWideType(carried) && isNumber(as)) return this.narrowWide(written, carried, as);
    if (fromDynamic && isNumber(as)) {
      return `${RUNTIME_NAME}_to_number(${written})`;
    }
    // A dynamic sequence read where a typed block is expected is the dynamic
    // array copied back at the element type the block states. The generic
    // return that made it dynamic is not the block a reader indexes.
    if (as !== null && isSequence(as) && (fromDynamic || dynamicCarried) && (carried === null || !isSequence(carried))) {
      const shape = this.sequenceShape(elementTypeOf(as));
      return `((${declaredType(as)})(uintptr_t)${RUNTIME_NAME}_unbox_sequence(${written}, ${shape.size}, (int64_t)${shape.kind}))`;
    }
    if (fromDynamic && isReference(as)) {
      // A dynamic value may be a compiled record or a dictionary handle. The
      // view builds the record the use declares from either, so a field read
      // through the result has a layout to read.
      return this.recordPointer(as, written);
    }
    // A loop over a value the read could not shape declares its element at the
    // number the dynamic handle is; a use that knows the element is a record
    // reads the handle back as the record it carries.
    if (isNumber(carried) && !isWideType(carried) && isReference(as)) {
      return this.recordPointer(as, written);
    }
    // A reference read at a number is the address it is. The runtime's handles
    // are the doubles their addresses say, so a layout question a value the
    // read could not shape is asked of a record is asked with this.
    if (isReference(carried) && !dynamicCarried && isNumber(as)) {
      // A value already boxed for a dynamic use is the handle the number use
      // takes; boxing it again says the handle's bits are a pointer.
      if (written.replace(/^\(+/, "").startsWith("blaze_value_ref(")) return written;
      // The pointer-or-handle bridge already answers the word a dynamic value
      // is: an address for a record, the handle for a dictionary. Every other
      // reference is the pointer a handle is boxed from.
      if (String(fieldOf(value,"k")) === "call" &&
          String(fieldOf(fieldOf(value,"call"),"callee")) === "blaze_rt_pointer_or_handle") {
        return written;
      }
      return `blaze_value_ref((void*)(${written}))`;
    }
    if (isNumber(carried) && isNumber(as)) {
      return String(fieldOf(carried,"kind")) === "primitive" && String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(carried,"name")) === String(fieldOf(as,"name"))
        ? written
        : `(${declaredType(as)})(${written})`;
    }
    if (isReference(carried) && isReference(as)) return `(${declaredType(as)})(uintptr_t)(${written})`;
    // Two sequences are the same block of machine words; only the element type
    // an arm wrote differs, as the empty list a context gives an element type
    // differs from the list it stands beside. Reading the block at the use's
    // element pointer is the cast between two pointers to elements of one
    // width, not a conversion of the words.
    if (as !== null && isSequence(as) && isSequence(carried) && declaredType(as) !== declaredType(carried)) {
      return `(${declaredType(as)})(uintptr_t)(${written})`;
    }
    // A union arm and the layout a shared field was written at may disagree
    // about which pointer the one word is: `SemanticStatement`'s `index` is a
    // text for a `fill` and a value reference for a `setElement`, and the arm
    // that is read says which. Both are pointers, so the read is the cast.
    if (pointerForm(as) && pointerForm(carried)) {
      return `(${declaredType(as)})(uintptr_t)(${written})`;
    }
    return written;
  }

  /**
   * A wide whole number read at a narrow number. The value is an aggregate, so
   * it is bound once before the runtime helper takes its address; casting the
   * struct itself is not a C conversion.
   */
  private narrowWide(written: string, source: SemanticType, as: SemanticType): string {
    const signed = String(fieldOf(source,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    const out = this.temporary("blaze_wide_narrow");
    const conversion = isFloat(as)
      ? `${signed ? "i256" : "u256"}_to_double`
      : signed ? "i256_to_i64" : "u256_to_u64";
    return `({ ${wide} ${out} = ${written}; (${declaredType(as)})${RUNTIME_NAME}_${conversion}(&${out}); })`;
  }

  /**
   * A value a use reads as a wide number, where the value itself is not one.
   *
   * A whole number is widened by the kernel that already builds a wide number
   * out of one word, and the answer is the same number: the low limb holds the
   * word it was written as and the three above it are nothing. Anything else has
   * no form here — a double is not a set of limbs, and the kernel takes a word —
   * so it is refused at the point where the cast used to be written.
   */
  private widen(written: string, source: SemanticType, as: SemanticType): string {
    if (isWideType(source)) return written;
    if (!isInteger(source)) {
      throw new CompilerError("SemanticIrError", "semantic-ir", `a ${typeText(source)} is handed to a use that reads a wide number`, "a wide number is four limbs, and a whole number is the only narrower value that has a limb in it: " +
          "the kernel every backend widens with takes one machine word. Convert the value first, and say which of the two you meant", "", "", "");
    }
    const out = this.temporary("blaze_wide");
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    return `({ ${signed ? "blaze_i256" : "blaze_u256"} ${out}; ${RUNTIME_NAME}_${signed ? "i256_from_i64" : "u256_from_u64"}(&${out}, (${signed ? "int64_t" : "uint64_t"})(${written})); ${out}; })`;
  }

  /** A choice lowered at the type its use declares, not merely the type of its arms. */
  private selectExpression(value: SemanticValue & { k: "select" }, as: SemanticType | null, depth: number): string {
    const wanted = as ?? value.type;
    const wantedDynamic = String(fieldOf(wanted,"kind")) === "ref" && fieldOf(wanted,"of") === null && fieldOf(wanted,"name") === undefined;
    const arm = (one: SemanticValue): string => {
      if (String(fieldOf(one,"k")) === "nothing") return nothingOf(one, wanted);
      // A text is boxed only where the choice is the dynamic word. A shaped
      // reference stores a pointer, and the text the read gave is the same
      // word the other layout named a record with.
      if (wantedDynamic && (isTextType(one.type) || String(fieldOf(one,"k")) === "text")) {
        return `${RUNTIME_NAME}_box_string(${this.raw(one, depth)})`;
      }
      // An empty block has no element to read, and an arm written as `[]` may
      // carry the element type the context gave it rather than the other arm's:
      // `Array.isArray(x) ? x : []` answers the list `x` is. The block is a
      // pointer and it holds nothing, so the one cast is between two pointers
      // to zero elements.
      const values = String(fieldOf(one,"k")) === "buffer" ? fieldOf(one,"values") as SemanticValue[] : null;
      if (values !== null && values.length === 0 && fieldOf(one,"count") === null && fieldOf(one,"view") === null && isSequence(wanted)) {
        return `(${declaredType(wanted)})(uintptr_t)(${this.expression(one, wanted, depth)})`;
      }
      return this.expression(one, wanted, depth);
    };
    return `((${this.condition(value.condition, depth)}) ? ${arm(value.then)} : ${arm(value.otherwise)})`;
  }

  private raw(value: SemanticValue, depth: number): string {
    switch (String(fieldOf(value,"k"))) {
      case "const":
        // A constant states the type it is written at, and a text one is a
        // string: the numeric literal writer leaves anything that is not a
        // float as the text it was given, so a text constant came out as a
        // bare identifier the C compiler has never heard of.
        if (isTextType(fieldOf(value,"type"))) return cStringLiteral(fieldOf(value,"text"));
        if (isWideType(fieldOf(value,"type"))) return cLiteral(fieldOf(value,"text"), String(fieldOf(fieldOf(value,"type"),"kind")) === "primitive" ? fieldOf(fieldOf(value,"type"),"name") : "u256");
        return cLiteral(fieldOf(value,"text"), isNumber(fieldOf(value,"type")) && String(fieldOf(fieldOf(value,"type"),"kind")) === "primitive" ? fieldOf(fieldOf(value,"type"),"name") : "f64");
      case "bool":
        return fieldOf(value,"value") ? "1" : "0";
      case "nothing":
        // Nothing read as a value of a scalar type is that type's zero, which
        // is what a conditional arm that wrote `null` beside a number is: the
        // absence of a number is no number, and `NULL` is not one in C. A use
        // that states the type it reads the value at asks `absenceOf` in
        // `expression`; what is left here is a use that states none, and the
        // zero of the representation the value is carried in is the absence of
        // every value but a pointer, whose zero is `NULL`. A wide number is
        // four limbs, so its zero is the four limbs of nothing.
        return nothingOf(value, fieldOf(value,"type") as SemanticType);
      case "functionRef":
        return cSymbolName(String(fieldOf(value,"symbol") ?? fieldOf(value,"name")));
      case "local":
        // A boxed text slot is the cell the text is written through, and the
        // read of it is the text itself whatever type the use states: a loop
        // key read as a dynamic value is still the cell's text, and handing
        // the cell to a boxer boxed the pointer to the cell.
        if (this.boxedTexts.has(this.names.read(fieldOf(value,"name")))) {
          return `*${this.names.read(fieldOf(value,"name"))}`;
        }
        return this.names.read(fieldOf(value,"name"));
      case "text":
        return this.text(value as SemanticValue & { k: "text" }, depth);
      case "toText": {
        // A number written at a fixed count of digits, or in base sixteen, is
        // not the shortest text of it: the runtime's formatter is asked for the
        // writing the source asked for, and this backend asks for the shortest
        // one. A body that asks for the other is refused here rather than
        // written as the number without them.
        const name = this.temporary("blaze_text");
        const digits = fieldOf(value,"digits") as number | null;
        if (digits !== null) {
          const sourceType = fieldOf(fieldOf(value,"of"),"type") as SemanticType;
          const dynamicSource = String(fieldOf(sourceType,"kind")) === "ref" && fieldOf(sourceType,"of") === null && fieldOf(sourceType,"name") === undefined;
          // A power of two writes up to every bit of a double or of four
          // limbs; hex writes a quarter as many. The buffer holds the widest
          // writing the formatter can answer rather than the digits of the
          // shortest one.
          const capacity = digits < 0 ? (digits === -2 ? 1200 : (isFloat(sourceType) || dynamicSource ? 320 : 128)) : 512;
          const buffer = this.temporary("blaze_digits_buffer");
          this.pending.push(`unsigned char ${buffer}[${capacity}];`);
          const written = this.temporary("blaze_digits_written");
          this.pending.push(`size_t ${written};`);
          if (digits < 0) {
            const base = digits === -2 ? 2 : 16;
            if (isFloat(sourceType) || dynamicSource) {
              // A double is a dyadic rational, so its writing in a power of two
              // is exact and finite: the runtime writes the bits the value has,
              // with the sign, rather than a whole number it was truncated to.
              const held = dynamicSource
                ? `${RUNTIME_NAME}_to_number(${this.raw(fieldOf(value,"of"), depth)})`
                : `(double)(${this.raw(fieldOf(value,"of"), depth)})`;
              this.pending.push(
                `${written} = ${RUNTIME_NAME}_format_number_radix(${held}, ${base}u, ${buffer}, sizeof ${buffer});`,
              );
            } else {
              // A whole number in a power of two: the runtime formats four
              // limbs, so a narrower number is widened into them first. The
              // signed radix formatter writes the magnitude with the leading
              // minus a negative number carries rather than its two's
              // complement limbs.
              const signed = isWideType(sourceType)
                ? String(fieldOf(sourceType,"name")) === "i256"
                : !isUnsigned(sourceType);
              const held = this.temporary("blaze_wide_text");
              this.pending.push(`${signed ? "blaze_i256" : "blaze_u256"} ${held};`);
              if (isWideType(sourceType)) {
                this.pending.push(`${held} = ${this.raw(fieldOf(value,"of"), depth)};`);
              } else if (signed) {
                this.pending.push(`${RUNTIME_NAME}_i256_from_i64(&${held}, (int64_t)(${this.raw(fieldOf(value,"of"), depth)}));`);
              } else {
                this.pending.push(`${RUNTIME_NAME}_u256_from_u64(&${held}, (uint64_t)(${this.raw(fieldOf(value,"of"), depth)}));`);
              }
              this.pending.push(
                `${written} = ${RUNTIME_NAME}_${signed ? "format_i256_radix" : "u256_format"}(&${held}, ${base}u, ${buffer}, sizeof ${buffer});`,
              );
            }
          } else {
            // `toFixed(d)` and `toPrecision(d)` are the runtime's formatters:
            // the digits are what the source asked for and dropping them writes
            // a different number.
            const formatter = String(fieldOf(value,"precision")) === "true" ? "format_number_precision" : "format_number_fixed";
            this.pending.push(
              `${written} = ${RUNTIME_NAME}_${formatter}((double)(${this.raw(fieldOf(value,"of"), depth)}), ${digits}, ${buffer}, sizeof ${buffer});`,
            );
          }
          this.pending.push(`const char* ${name} = ${RUNTIME_NAME}_string_new(${buffer}, ${written});`);
          return name;
        }
        // A dynamic choice that has an absent arm is an optional text: the
        // conversion keeps the absence as the null pointer a text parameter
        // tests, rather than writing the number zero as the text "0".
        const operand = fieldOf(value,"of") as SemanticValue;
        const operandType = fieldOf(operand,"type") as SemanticType;
        const dynamic = String(fieldOf(operandType,"kind")) === "ref" && fieldOf(operandType,"of") === null && fieldOf(operandType,"name") === undefined;
        const optionalValue = (one: SemanticValue | undefined): boolean => {
          if (one === undefined) return false;
          const kind = String(fieldOf(one,"k"));
          if (kind === "nothing") return true;
          if (kind === "coalesce") {
            return optionalValue(fieldOf(one,"left") as SemanticValue | undefined) || optionalValue(fieldOf(one,"right") as SemanticValue | undefined);
          }
          if (kind === "select") {
            return optionalValue(fieldOf(one,"then") as SemanticValue | undefined) || optionalValue(fieldOf(one,"otherwise") as SemanticValue | undefined);
          }
          return false;
        };
        if (dynamic && (fieldOf(value,"optional") === true || optionalValue(operand))) {
          return `${RUNTIME_NAME}_to_text_or_absent(${this.expression(operand, operandType, depth)})`;
        }
        this.asText(fieldOf(value,"of"), depth, name);
        return name;
      }
      case "call":
        return this.call(fieldOf(value,"call"), depth);
      case "newObject":
        return this.buildObject(value as SemanticValue & { k: "newObject" });
      case "loadField": {
        const layout = String(fieldOf(value,"layout"));
        const field = String(fieldOf(value,"field"));
        const member = cMemberName(field);
        const object = this.objectPointer(fieldOf(value,"object") as SemanticValue, depth);
        const declared = this.declaredField(layout, field);
        const read = fieldOf(value,"type") as SemanticType;
        // A field the layout holds as the dynamic word may be a text, a list
        // or a record in the object the pointer really names. The record
        // carries its descriptor, so the read by name is what knows which;
        // reading the cast's word directly kept a list pointer in a double.
        if (declared !== null && String(fieldOf(declared,"kind")) === "ref" &&
            fieldOf(declared,"of") === null && fieldOf(declared,"name") === undefined) {
          const held = this.temporary("blaze_dynamic_object");
          return `({ struct ${layout}* ${held} = (struct ${layout}*)(uintptr_t)(${object}); ${RUNTIME_NAME}_object_get_from_handle(${RUNTIME_NAME}_handle_of_pointer((void*)(${held})), ${cStringLiteral(field)}); })`;
        }
        // A field the layout wrote at a machine whole, read by a use that says
        // it is wide, is widened by the kernel. Relabelling the read left the
        // narrow field's bytes in the wide value: `integer.low` is an `i64`
        // and the comparison beside it is `u256`, and a negative bound is its
        // sign extended over the four limbs.
        if (declared !== null && isWideType(read) && isNumber(declared) && !isWideType(declared)) {
          const wide = String(fieldOf(read,"name")) === "i256" ? "blaze_i256" : "blaze_u256";
          const out = this.temporary("blaze_wide_field");
          const held = this.temporary("blaze_field");
          if (String(fieldOf(read,"name")) === "i256") {
            return `({ ${wide} ${out}; ${RUNTIME_NAME}_i256_from_i64(&${out}, (int64_t)(((struct ${layout}*)(uintptr_t)(${object}))->${member})); ${out}; })`;
          }
          if (isInteger(declared) && !isUnsigned(declared)) {
            return `({ const int64_t ${held} = (int64_t)(((struct ${layout}*)(uintptr_t)(${object}))->${member}); const uint64_t ${out}_high = ${held} < 0 ? UINT64_MAX : 0; ${wide} ${out}; ${RUNTIME_NAME}_u256_from_u64x4(&${out}, (uint64_t)${held}, ${out}_high, ${out}_high, ${out}_high); ${out}; })`;
          }
          return `({ ${wide} ${out}; ${RUNTIME_NAME}_u256_from_u64(&${out}, (uint64_t)(((struct ${layout}*)(uintptr_t)(${object}))->${member})); ${out}; })`;
        }
        // A named reference is the pointer it names. A field the layout leaves
        // unshaped may have been written through a dynamic layout, which
        // carries the registry handle instead: the bridge answers the pointer
        // for a record handle and the word itself for a pointer. A field the
        // layout shapes as a reference already holds that pointer, and reading
        // its bits as a handle named no record at all.
        const declaredDynamic = declared === null ||
          (String(fieldOf(declared,"kind")) === "ref" && fieldOf(declared,"of") === null && fieldOf(declared,"name") === undefined);
        if (declaredDynamic && String(fieldOf(read,"kind")) === "ref" && fieldOf(read,"of") === null && fieldOf(read,"name") !== undefined) {
          const word = this.temporary("blaze_ref_word");
          return `({ double ${word}; memcpy(&${word}, &((struct ${layout}*)(uintptr_t)(${object}))->${member}, sizeof ${word}); (${declaredType(read)})(uintptr_t)${RUNTIME_NAME}_pointer_or_handle(${word}); })`;
        }
        return `((struct ${layout}*)(uintptr_t)(${object}))->${member}`;
      }
      case "global": {
        const slot = fieldOf(value, "slot");
        if (typeof slot !== "number") throw new Error(`a global without a resolved slot: ${String(fieldOf(value, "id"))}`);
        return String(slot);
      }
      case "length": {
        // An array parameter carries its length beside it, so asking for its
        // length answers that hidden parameter rather than reading a header
        // that is not there.
        if (String(fieldOf(fieldOf(value,"of"),"k")) === "local") {
          const carried = this.carriedLength(String(fieldOf(fieldOf(value,"of"),"name")));
          if (carried !== null) return carried;
        }
        if (isSequence(fieldOf(fieldOf(value,"of"),"type"))) {
          // A non-parameter array: try to settle its length at compile time.
          try {
            return this.arrayLength(fieldOf(value,"of"), depth);
          } catch {
            // Fall through to the text/array length path below.
          }
        }
        return this.length(fieldOf(value,"of"), depth);
      }
      case "element": {
        const of = fieldOf(value,"of") as SemanticValue;
        const ofType = fieldOf(of,"type") as SemanticType;
        const elementType = elementTypeOf(ofType);
        const isDynamic = String(fieldOf(ofType,"kind")) === "ref" && fieldOf(ofType,"of") === null;
        const dynamicElements = isSequence(ofType) && elementType !== null &&
          String(fieldOf(elementType,"kind")) === "ref" && fieldOf(elementType,"of") === null && fieldOf(elementType,"name") === undefined;
        const base = this.raw(of, depth);
        const localBase = String(fieldOf(of,"k")) === "local";
        const baseName = localBase ? base : this.temporary("blaze_base");
        // The call a block comes from answers the pointer the runtime
        // allocated — `char**` for a text block — while the IR names the
        // element type it is read at. The temporary is the declared pointer,
        // and binding it is the cast.
        const declaredBase = localBase ? base : `(${declaredType(ofType)})(uintptr_t)(${base})`;
        const baseDeclaration = localBase ? "" : `${declaredType(ofType)} ${baseName} = ${declaredBase}; `;
        const indexName = this.temporary("blaze_index");
        const index = this.expression(fieldOf(value,"index"), USIZE, depth);
        const indexDeclaration = `size_t ${indexName} = (size_t)(${index}); `;
        const stated = fieldOf(value,"length") as SemanticValue | undefined;
        if (isDynamic || dynamicElements) {
          let access: string;
          if (isDynamic) {
            access = `${RUNTIME_NAME}_array_get(blaze_value_from_dynamic(${baseName}), ${indexName})`;
          } else {
            const carried = String(fieldOf(of,"k")) === "local" ? this.carriedLength(String(fieldOf(of,"name"))) : null;
            const length = carried ?? (stated === undefined ? null : this.expression(stated, USIZE, depth));
            access = length === null ? `${baseName}[${indexName}]` : `(${indexName} < (size_t)(${length}) ? ${baseName}[${indexName}] : 0)`;
          }
          const held = isDynamic ? `blaze_dynamic_from_value(${access})` : access;
          const type = fieldOf(value,"type") as SemanticType;
          const read = `({ ${baseDeclaration}${indexDeclaration}${held}; })`;
          // A block of one element type holds the element in the C form that
          // type already has: a text element is the pointer to its bytes, not
          // a dynamic value to unbox. Only the runtime's array and a block of
          // dynamic elements answer a value that has to be read at the type
          // the use states.
          if (!isDynamic && !dynamicElements) return read;
          if (isTextType(type)) return `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${read}))`;
          if (isBoolean(type)) return `(${RUNTIME_NAME}_to_number(${read}) != 0.0)`;
          if (isNumber(type)) return `${RUNTIME_NAME}_to_number(${read})`;
          if ((isReference(type) && fieldOf(type,"name") !== undefined) || isSequence(type)) return `blaze_pointer_of_handle(${read})`;
          return read;
        }
        // A bounds check on an array whose length is carried (a parameter or
        // a local that holds one) keeps an out-of-range index from reading
        // past the block. The index is bound once: it may itself be a call.
        // The zero the read falls back to is the element's own, not the
        // read's: a block of records falls back to the null pointer and a
        // block of handles to the zero handle, and the two are not one
        // conditional expression.
        const carried = String(fieldOf(of,"k")) === "local" ? this.carriedLength(String(fieldOf(of,"name"))) : null;
        const length = carried ?? (stated === undefined ? null : this.expression(stated, USIZE, depth));
        const readType = fieldOf(value,"type") as SemanticType;
        if (length !== null) {
          const accessed = `({ ${baseDeclaration}${indexDeclaration}(${indexName} < (size_t)(${length}) ? ${baseName}[${indexName}] : ${absenceOf(elementType)}); })`;
          return this.elementAs(accessed, elementType, readType);
        }
        // The base may be a call the runtime answers as `void*`; the declared
        // type is what says how wide one element is. Binding it (and the index)
        // to a temporary is also what keeps a call from running twice when the
        // read is a bounds question.
        return this.elementAs(`({ ${baseDeclaration}${indexDeclaration}${baseName}[${indexName}]; })`, elementType, readType);
      }
      case "argv":
        return fieldOf(value,"index") === null
          ? `${RUNTIME_NAME}_argv_count()`
          : `${RUNTIME_NAME}_argv(${this.expression(fieldOf(value,"index"), USIZE, depth)})`;
      case "isNull": {
        // The absence is the zero of the representation the value is carried in:
        // a handle is a `double` and its absence is `0.0`, which is the value a
        // dictionary answers for a key it does not hold. A wide number is four
        // limbs, so its absence is all of them zero and the kernel compares it.
        const operand = fieldOf(value,"operand") as SemanticValue;
        const type = fieldOf(operand,"type") as SemanticType;
        if (isWideType(type)) {
          const signed = String(fieldOf(type,"name")) === "i256";
          const wide = signed ? "blaze_i256" : "blaze_u256";
          const held = this.temporary("blaze_wide_absence");
          const zero = this.temporary("blaze_wide_zero");
          return `({ ${wide} ${held} = ${this.raw(operand, depth)}; const ${wide} ${zero} = (${wide}){0x0ULL, 0x0ULL, 0x0ULL, 0x0ULL}; ${RUNTIME_NAME}_${signed ? "i256" : "u256"}_equal(&${held}, &${zero})${fieldOf(value,"negate") ? " == 0" : " != 0"}; })`;
        }
        // A dynamic value's absence is the boxed handle the language answers
        // for `undefined`, not the number zero: a JSON read that found no
        // record answers that handle, and comparing its payload with zero
        // would call it present. The empty word is still an absence, because a
        // value that was never built is no value at all.
        const dynamic = String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined;
        if (dynamic) {
          const held = this.temporary("blaze_dynamic_absence");
          const absent = `({ double ${held} = (${this.expression(operand, type, depth)}); ${held} == 0.0 || blaze_value_from_dynamic(${held}).kind == BLAZE_HANDLE_NIL; })`;
          return fieldOf(value,"negate") ? `(!${absent})` : absent;
        }
        // The operand crosses the same conversion a use makes: a call the
        // runtime answers as a handle is a pointer when its IR type names a
        // record, and comparing the raw double with NULL is not C.
        return `((${this.expression(operand, type, depth)}) ${fieldOf(value,"negate") ? "!=" : "=="} ${absenceOf(type)})`;
      }
      case "unary": {
        const operand = this.expression(fieldOf(value,"operand"), fieldOf(value,"type"), depth);
        if (String(fieldOf(value,"op")) === "not") return `((${this.condition(fieldOf(value,"operand"), depth)}) == 0)`;
        // A wide complement covers every limb, which C's `~` cannot be asked for
        // over a struct, so it is the kernel's operation rather than an operator.
        if (String(fieldOf(value,"op")) === "bitNot" && isWideType(fieldOf(value,"type"))) {
          const out = this.temporary("blaze_wide");
          const moved = this.temporary("blaze_wide");
          const signed = String(fieldOf(fieldOf(value,"type"),"kind")) === "primitive" && String(fieldOf(fieldOf(value,"type"),"name")) === "i256";
          const wide = signed ? "blaze_i256" : "blaze_u256";
          return (
            `({ ${wide} ${out}; ` +
            `${wide} ${moved} = ${this.expression(fieldOf(value,"operand"), fieldOf(value,"type"), depth)}; ` +
            `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_not(&${out}, &${moved}); ${out}; })`
          );
        }
        if (String(fieldOf(value,"op")) === "bitNot") return `(~${operand})`;
        const asAny = String(fieldOf(fieldOf(value,"type"),"kind")) === "ref" && fieldOf(fieldOf(value,"type"),"of") === null && fieldOf(fieldOf(value,"type"),"name") === undefined;
        const fromDynamic = String(fieldOf(fieldOf(fieldOf(value,"operand"),"type"),"kind")) === "ref" && fieldOf(fieldOf(fieldOf(value,"operand"),"type"),"of") === null && fieldOf(fieldOf(fieldOf(value,"operand"),"type"),"name") === undefined;
        if (asAny || fromDynamic) {
          const converted = `${RUNTIME_NAME}_to_number(${operand})`;
          return String(fieldOf(value,"op")) === "neg" ? `(-${converted})` : converted;
        }
        // The sign binds to the operand, and the whole is parenthesised so a
        // negation of a product stays a negation of the whole product.
        return `(${String(fieldOf(value,"op")) === "neg" ? "-" : "+"}${operand})`;
      }
      case "arith":
        return this.arith(value as SemanticValue & { k: "arith" }, depth);
      case "compare": {
        // A wide comparison walks limbs in the kernel. C compares a struct with
        // `==` only by identity and has no ordering at all, so the operator the
        // IR names has no spelling here.
        if (isWideType(fieldOf(value,"operand"))) {
          const left = this.temporary("blaze_wide");
          const right = this.temporary("blaze_wide");
          const signed = String(fieldOf(fieldOf(value,"operand"),"kind")) === "primitive" && String(fieldOf(fieldOf(value,"operand"),"name")) === "i256";
          const wide = signed ? "blaze_i256" : "blaze_u256";
          const kernel = String(fieldOf(value,"op")) === "eq" || String(fieldOf(value,"op")) === "ne" ? "equal" : "less";
          const test = `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_${kernel}(&${left}, &${right})`;
          const flip = (String(fieldOf(value,"op")) === "ne" || String(fieldOf(value,"op")) === "ge" || String(fieldOf(value,"op")) === "gt") ? "!" : "";
          return (
            `({ const ${wide} ${left} = ${this.expression(fieldOf(value,"left"), fieldOf(value,"operand"), depth)}; ` +
            `const ${wide} ${right} = ${this.expression(fieldOf(value,"right"), fieldOf(value,"operand"), depth)}; ` +
            `${flip}${test}; })`
          );
        }
        if (!isTextType(fieldOf(value,"operand"))) {
          return `(${this.expression(fieldOf(value,"left"), fieldOf(value,"operand"), depth)} ${cOperator(COMPARE_OPERATORS[String(fieldOf(value,"op"))])} ${this.expression(fieldOf(value,"right"), fieldOf(value,"operand"), depth)})`;
        }
        // Two strings are compared by what they say and not by where they are:
        // a string built at run time and one written out are two addresses that
        // can say the same thing, and the addresses compared as if the strings
        // did. An absent string is nothing, so it is equal to another absent
        // string and to no other, which is what the driver answers. The
        // runtime owns the texts, so the comparison is the runtime's own: the
        // WebAssembly backend calls the same service and answers the same.
        const left = this.temporary("blaze_left");
        const right = this.temporary("blaze_right");
        const operator = cOperator(COMPARE_OPERATORS[String(fieldOf(value,"op"))]);
        return (
          `({ const char* ${left} = ${this.raw(fieldOf(value,"left"), depth)}; ` +
          `const char* ${right} = ${this.raw(fieldOf(value,"right"), depth)}; ` +
          `${RUNTIME_NAME}_text_compare(${left}, ${right}) ${operator} 0; })`
        );
      }
      case "logical": {
        // The left arm decides and the value is one of the arms, which is what
        // C's own `&&` and `||` are: they return the arm that answered. It is
        // written down as the test and again as the value that answers, so it
        // is bound first.
        const arm = this.temporary("blaze_arm");
        const leftType = fieldOf(fieldOf(value,"left"),"type") as SemanticType;
        const left = this.expression(fieldOf(value,"left"), leftType, depth);
        // A number or a truth beside a text is the test, and the text is the
        // value the operator hands back, so an arm that answers is written as
        // the text of that arm. A truth that answers is the empty text where
        // it is false, so a condition written over the choice still reads the
        // false it meant.
        const tested = (one: SemanticValue): boolean =>
          isNumber(fieldOf(one,"type")) || isBoolean(fieldOf(one,"type"));
        if (isTextType(fieldOf(value,"type")) && (tested(fieldOf(value,"left")) || tested(fieldOf(value,"right")))) {
          // A conversion is bound inside the arm that reads it, so an arm the
          // short circuit skips is neither run nor converted. The deciding arm
          // is bound beside the test, and its text is made from that binding
          // rather than from the expression again: a call there runs once.
          const converted = (one: SemanticValue, read: string): string => {
            const mark = this.pending.length;
            const name = this.temporary("blaze_text");
            if (isBoolean(fieldOf(one,"type"))) {
              this.pending.push(`const char* ${name} = (${read}) ? "true" : "";`);
            } else {
              const number = this.number(read, fieldOf(one,"type") as SemanticType);
              this.pending.push(`const char* ${name} = ${fieldOf(number,"text")};`);
            }
            const lines = this.takePendingFrom(mark);
            return `({ ${lines.join(" ")} ${name}; })`;
          };
          const lazy = (build: () => string): string => {
            const mark = this.pending.length;
            const expression = build();
            const lines = this.takePendingFrom(mark);
            return lines.length === 0 ? expression : `({ ${lines.join(" ")} ${expression}; })`;
          };
          const leftValue = fieldOf(value,"left") as SemanticValue;
          const rightValue = fieldOf(value,"right") as SemanticValue;
          const first = tested(leftValue) ? converted(leftValue, arm) : arm;
          const second = tested(rightValue)
            ? lazy(() => converted(rightValue, this.raw(rightValue, depth)))
            : lazy(() => this.raw(rightValue, depth));
          return (
            `({ ${declaredType(fieldOf(fieldOf(value,"left"),"type"))} ${arm} = ${left}; ` +
            `${this.truth(arm, valueKind(fieldOf(value,"left")), fieldOf(fieldOf(value,"left"),"type"))} ? ` +
            `${String(fieldOf(value,"op")) === "and" ? second : first} : ${String(fieldOf(value,"op")) === "and" ? first : second}; })`
          );
        }
        // A text arm of an operator whose value is a text is that text, not the
        // handle a dynamic value is: `a.trim() || b` is a text the program reads
        // as one, and boxing it wrote a `double` where the other arm's
        // `const char*` belongs. The two arms are boxed only where the value is
        // the dynamic handle, as the `select` below states: an arm of another
        // type is the handle its own kind makes, and both arms have to be the
        // one word C's conditional answers.
        const whole = fieldOf(value,"type") as SemanticType;
        const carried = (written: string, type: SemanticType): string =>
          isTextType(type) && !isTextType(whole)
            ? `${RUNTIME_NAME}_box_string(${written})`
            : isNumber(type) && !isNumber(whole)
              ? `${RUNTIME_NAME}_box_number(${written})`
              : isBoolean(type) && !isBoolean(whole)
                ? `${RUNTIME_NAME}_box_bool((${written}) ? 1 : 0)`
                : written;
        const rightValue = fieldOf(value,"right") as SemanticValue;
        const right = carried(this.expression(rightValue, fieldOf(rightValue,"type") as SemanticType, depth), fieldOf(rightValue,"type") as SemanticType);
        const leftAnswer = carried(arm, fieldOf(fieldOf(value,"left"),"type") as SemanticType);
        return (
          `({ ${declaredType(fieldOf(fieldOf(value,"left"),"type"))} ${arm} = ${left}; ` +
          `${this.truth(arm, valueKind(fieldOf(value,"left")), fieldOf(fieldOf(value,"left"),"type"))} ? ` +
          `${String(fieldOf(value,"op")) === "and" ? right : leftAnswer} : ${String(fieldOf(value,"op")) === "and" ? leftAnswer : right}; })`
        );
      }
      case "coalesce": {
        if (valueKind(fieldOf(value,"left")) !== "null" && valueKind(fieldOf(value,"left")) !== "reference" && !isTextType(fieldOf(fieldOf(value,"left"),"type"))) {
          return this.raw(fieldOf(value,"left"), depth);
        }
        // The left arm is the test and is what answers when it is there, so it
        // is bound first.
        const arm = this.temporary("blaze_arm");
        const leftValue = fieldOf(value,"left") as SemanticValue;
        const leftType = String(fieldOf(leftValue,"k")) === "local"
          ? this.names.typeOf(String(fieldOf(leftValue,"name")), fieldOf(leftValue,"type") as SemanticType)
          : fieldOf(leftValue,"type") as SemanticType;
        const left = this.expression(leftValue, leftType, depth);
        return (
          `({ ${declaredType(leftType)} ${arm} = ${left}; ` +
          `(${arm}) == ${absenceOf(leftType)} ? ${this.expression(fieldOf(value,"right"), fieldOf(value,"type"), depth)} : ${String(fieldOf(leftValue,"k")) === "local" ? this.expression(leftValue, fieldOf(value,"type"), depth) : arm}; })`
        );
      }
      case "select":
        return this.selectExpression(value as SemanticValue & { k: "select" }, null, depth);

      case "buffer":
        return this.buffer(value as SemanticValue & { k: "buffer" }, depth);
      case "closure":
        return this.buildClosure(value as SemanticValue & { k: "closure" }, depth);
      case "capture":
        return this.readCapture(value as SemanticValue & { k: "capture" }, depth);
    }
    throw backendError(`unknown value kind ${String(fieldOf(value,"k"))}`, "the semantic IR states what a value is");
  }

  /**
   * The pointer a layout is read through. A reference the IR left unshaped is
   * carried as a registry handle, so reading its fields needs the pointer the
   * handle names; a shaped reference is already that pointer.
   */
  private objectPointer(value: SemanticValue, depth: number): string {
    const type = fieldOf(value,"type") as SemanticType | undefined;
    // The value is read at the type it names: a dynamic field answered at a
    // record is the pointer the record is, and raw hands back the double the
    // dynamic word is carried in.
    const raw = type === undefined ? this.raw(value, depth) : this.expression(value, type, depth);
    const dynamic = type !== undefined && String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined;
    // A shaped reference is the pointer the expression answers, and the await
    // service's record is already the view the use names. Only the unshaped
    // word is a handle to ask for the pointer.
    return dynamic ? `blaze_pointer_of_handle(${raw})` : raw;
  }

  /** A closure's block, read out of the handle a closure value is held in. */
  private closurePointer(expression: string): string {
    // A closure is handed over as a registry handle, not as the bits of its
    // address. Casting those bits back to a pointer read the code entry from a
    // registry index, which the machine then tried to call.
    return `((blaze_fn_closure_t*)blaze_pointer_of_handle(${expression}))`;
  }

  /**
   * A closure built where the source wrote the arrow.
   *
   * The block holds the address of the function that enters the arrow and, one
   * word each, the values it captured: a number as the number it is, and
   * everything else as the address of it, so a capture that is not a whole
   * number arrives as it was written.
   */
  private buildClosure(value: SemanticValue & { k: "closure" }, depth: number): string {
    this.usesClosures = true;
    this.declareClosureCode(fieldOf(value,"signature"));
    const count = (fieldOf(value,"captures") as SemanticValue[]).length;
    const room = count > 1 ? `sizeof(blaze_fn_closure_t) + ${count - 1} * sizeof(blaze_fn_capture_t)` : "sizeof(blaze_fn_closure_t)";
    const slot = this.temporary("blaze_closure");
    const lines = [
      `blaze_fn_closure_t *${slot} = (blaze_fn_closure_t*)${RUNTIME_NAME}_object_new(${room}, 16);`,
      `${slot}->code = (void*)(${cSymbolName(fieldOf(value,"code"))});`,
    ];
    (fieldOf(value,"captures") as SemanticValue[]).forEach((capture, index) => {
      lines.push(`${slot}->captured[${index}] = ${this.captureEntry(capture, depth)};`);
    });
    return `({ ${lines.join(" ")} blaze_value_ref((void*)(${slot})); })`;
  }

  /** One captured value, as the block it travels in holds it. */
  private captureEntry(capture: SemanticValue, depth: number): string {
    const type = fieldOf(capture,"type") as SemanticType;
    if (isWideType(type)) {
      // A wide number is four limbs and the block has one word. It travels as
      // the dynamic value the runtime boxes its decimal text as.
      const signed = String(fieldOf(type,"name")) === "i256";
      const wide = signed ? "blaze_i256" : "blaze_u256";
      const held = this.temporary("blaze_capture_wide");
      const box = signed ? `${RUNTIME_NAME}_box_i256_text` : `${RUNTIME_NAME}_box_u256_text`;
      return `(blaze_fn_capture_t){ .pointer = NULL, .number = ({ ${wide} ${held} = ${this.raw(capture, depth)}; ${box}(&${held}); }) }`;
    }
    if (!isCarriedAsCaptureAddress(type)) {
      return `(blaze_fn_capture_t){ .pointer = NULL, .number = (double)(${this.expression(capture, type, depth)}) }`;
    }
    // A dynamic value is a handle whose bits are the double's bits, not the
    // number those bits name. Casting the double to an integer address lost
    // the word; the bytes are carried through the pointer-shaped slot.
    const dynamic = String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined;
    if (dynamic) {
      const word = this.temporary("blaze_capture_word");
      const bits = this.temporary("blaze_capture_bits");
      return `(blaze_fn_capture_t){ .pointer = ({ double ${word} = ${this.expression(capture, type, depth)}; void* ${bits}; memcpy(&${bits}, &${word}, sizeof ${bits}); ${bits}; }), .number = 0.0 }`;
    }
    const bits = `(void*)(uintptr_t)(${this.expression(capture, type, depth)})`;
    // A buffer is one value and its length is another: the block carries the
    // length beside the pointer, so the function that enters the closure is
    // handed both.
    const length = String(fieldOf(fieldOf(capture,"type"),"kind")) === "slice" || String(fieldOf(fieldOf(capture,"type"),"kind")) === "array" || String(fieldOf(fieldOf(capture,"type"),"kind")) === "ptr"
      ? `(double)(${this.arrayLength(capture, depth)})`
      : "0.0";
    return `(blaze_fn_capture_t){ .pointer = ${bits}, .number = ${length} }`;
  }

  /** One value a closure captured, read out of the block it travels in. */
  private readCapture(value: SemanticValue & { k: "capture" }, depth: number): string {
    this.usesClosures = true;
    const block = this.closurePointer(this.raw(fieldOf(value,"closure"), depth));
    const held = `(${block}->captured[${fieldOf(value,"index")}])`;
    if (isWideType(fieldOf(value,"type"))) {
      const signed = String(fieldOf(fieldOf(value,"type"),"name")) === "i256";
      const wide = signed ? "blaze_i256" : "blaze_u256";
      const unbox = signed ? `${RUNTIME_NAME}_unbox_i256_text` : `${RUNTIME_NAME}_unbox_u256_text`;
      const out = this.temporary("blaze_capture_wide");
      return `({ ${wide} ${out}; ${unbox}(${held}.number, &${out}); ${out}; })`;
    }
    if (!isCarriedAsCaptureAddress(fieldOf(value,"type"))) return `(${held}.number)`;
    const pointer = `(${held}.pointer)`;
    if (isTextType(fieldOf(value,"type"))) return `((const char*)(uintptr_t)${pointer})`;
    if (String(fieldOf(fieldOf(value,"type"),"kind")) === "ref" && fieldOf(fieldOf(value,"type"),"of") === null && fieldOf(fieldOf(value,"type"),"name") === undefined) {
      // The capture stored the handle's bits in the pointer-shaped word.
      // Re-boxing that address as a buffer handed the closure a different
      // value; the word is the handle the source captured.
      const word = this.temporary("blaze_capture_ref");
      return `({ double ${word}; memcpy(&${word}, &${held}.pointer, sizeof ${word}); ${word}; })`;
    }
    return `((${declaredType(fieldOf(value,"type"))})(uintptr_t)${pointer})`;
  }

  /** The declaration of the function a closure is entered through. */
  private declareClosureCode(signature: FunctionSignature): void {
    const symbol = String(fieldOf(signature,"symbol"));
    if (symbol === String(fieldOf(this.fn,"symbol")) || this.externs.has(symbol)) return;
    const parameters = cParameterList(fieldOf(signature,"params") as FunctionParam[]);
    this.externs.set(
      symbol,
      `/* the function a closure of this program is entered through */\nextern ${declaredType(parseType(fieldOf(signature,"returns")))} ${cSymbolName(symbol)}(${parameters || "void"});`,
    );
  }

  /**
   * A call through a closure.
   *
   * The code the closure holds is called with the closure itself first, so the
   * function that enters it can read the values it captured, and then the
   * arguments the call wrote. The signature is the one the call states: a value
   * does not carry the types its parameters were declared with.
   */
  private closureCall(call: SemanticCall, depth: number): string {
    this.usesClosures = true;
    const through = fieldOf(call,"through") as SemanticValue;
    const args: string[] = [];
    const bindings: string[] = [];
    const types: string[] = ["double"];
    (fieldOf(call,"args") as SemanticValue[]).forEach((argument, index) => {
      const targetType = (fieldOf(call,"argTypes") as SemanticType[])[index] ?? fieldOf(argument,"type");
      // A zero-argument call is written with a nothing/void placeholder. It is
      // not an ABI parameter: C forbids void beside the closure's self argument.
      if (String(fieldOf(targetType,"kind")) === "void" && String(fieldOf(argument,"k")) === "nothing") return;
      args.push(this.expression(argument, targetType, depth));
      // A parameter named by a declaration another module holds may carry the
      // bare name here: the layout the object is is the declaration's, with
      // its own stem. The pointer crosses the closure boundary as the one
      // word any reference is, so the cast names the word and not a type of
      // the caller's table.
      const bareReference = String(fieldOf(targetType,"kind")) === "ref" &&
        fieldOf(targetType,"name") !== undefined &&
        fieldOf(this.fn,"objects")[String(fieldOf(targetType,"name"))] === undefined;
      types.push(bareReference ? "void*" : declaredType(targetType));
      if (String(fieldOf(targetType,"kind")) === "slice" || String(fieldOf(targetType,"kind")) === "array" || String(fieldOf(targetType,"kind")) === "ptr") {
        this.placeLength(argument, targetType, targetType, args, depth, bindings);
        types.push(declaredType(USIZE));
      }
    });
    const slot = this.temporary("blaze_closure");
    // A call through a field the read typed as text is a closure the pair
    // layout held one word wide: the text pointer is the handle's bits, and
    // the call reads them back as the number the runtime handed over.
    let callable = this.raw(through, depth);
    if (isTextType(fieldOf(through,"type"))) {
      const bits = this.temporary("blaze_closure_bits");
      const handle = this.temporary("blaze_closure_handle");
      callable = `({ const char* ${bits} = ${callable}; double ${handle}; memcpy(&${handle}, &${bits}, sizeof ${handle}); ${handle}; })`;
    }
    const forwarded = args.length === 0 ? "" : `, ${args.join(", ")}`;
    const declaration = `blaze_fn_closure_t *${slot} = ${this.closurePointer(callable)}; `;
    const called = `((${declaredType(fieldOf(call,"returns"))} (*)(${types.join(", ")}))${slot}->code)(blaze_value_ref((void*)(${slot}))${forwarded});`;
    return `({ ${bindings.join(" ")} ${declaration}${called} })`;
  }

  /**
   * A typed array, as the two forms it is written in.
   *
   * A count the program settled on when it runs is a block the runtime lays
   * out, exactly as it is in a program body: the count is read as a length and
   * the block is cleared, so a read of an element the program never wrote is the
   * zero the language answers it with. The elements written out are a block of
   * a length the source states, and it is the initializer list that says which
   * limb of a wide one is which.
   *
   * A view is a window of a block another name holds rather than a block of its
   * own, so the bytes it looks into belong to that name and are freed with it.
   */
  private buffer(value: SemanticValue & { k: "buffer" }, depth: number): string {
    const element = declaredType(fieldOf(value,"element"));
    if (fieldOf(value,"view") !== null) {
      const base = this.raw(fieldOf(fieldOf(value,"view"),"of"), depth);
      const offset = this.raw(fieldOf(fieldOf(value,"view"),"offset"), depth);
      const count = fieldOf(value,"count");
      const view = this.temporary(`${element}_view`);
      // A window borrows the bytes of the block it looks into. Registering its
      // exact length is what lets a layout serializer count its elements: the
      // base pointer's own registration describes the whole array instead.
      const register = count === null
        ? ""
        : ` blaze_rt_array_view(${view}, (size_t)(${this.raw(count, depth)}) * sizeof(${element}));`;
      return (
        `({ ${element}* ${view} = (${element}*)((char*)(${base}) + (size_t)(${offset}) * sizeof(${element}));` +
        `${register} ${view}; })`
      );
    }
    if (fieldOf(value,"count") !== null) {
      const count = this.raw(fieldOf(value,"count"), depth);
      const block = this.temporary(`${element}_block`);
      return (
        `({ const size_t ${block}_length = (size_t)(${count}); ` +
        `${element}* ${block} = (${element}*)${RUNTIME_NAME}_array_new(${block}_length, sizeof(${element})); ` +
        `if (${block} == NULL) ${RUNTIME_NAME}_raise("out of memory"); ${block}; })`
      );
    }
    // The elements written out, in a block the runtime hands out rather than in
    // the frame that wrote them.
    //
    // A compound literal is the shorter spelling and it is the wrong lifetime:
    // the block it makes belongs to the statement around it, so a list a caller
    // returns or a constructor stores in a field is a pointer into a frame that
    // has gone. The runtime's block is live until the program lets it go, which
    // is what a value the source may keep needs. It is cleared too, so a read
    // past the last element is the zero the language answers rather than
    // whatever the previous frame wrote there. This is the same allocation the
    // machine backend makes for a written-out list, so the two answer the same
    // program.
    const length = fieldOf(value,"length") ?? (fieldOf(value,"values") as SemanticValue[]).length;
    const block = this.temporary(`${element}_block`);
    const written = (fieldOf(value,"values") as SemanticValue[]).map(
      (one, at) => `${block}[${at}] = ${this.expression(one, fieldOf(value,"element"), depth)};`,
    );
    return (
      `({ ${element}* ${block} = (${element}*)${RUNTIME_NAME}_array_new(${length}, sizeof(${element})); ` +
      `if (${block} == NULL) ${RUNTIME_NAME}_raise("out of memory"); ${written.join(" ")} ${block}; })`
    );
  }

  private arith(value: SemanticValue & { k: "arith" }, depth: number): string {
    if (isWideType(fieldOf(value,"type"))) return this.wideArith(value, depth);
    if (String(fieldOf(value,"op")) === "arrayConcat") {
      return this.arrayConcat(fieldOf(value,"left"), fieldOf(value,"right"), fieldOf(value,"type"), depth);
    }
    if (String(fieldOf(value,"op")) === "concat") return this.concat(fieldOf(value,"left"), fieldOf(value,"right"), depth);
    const left = this.expression(fieldOf(value,"left"), fieldOf(value,"type"), depth);
    const right = this.expression(fieldOf(value,"right"), fieldOf(value,"type"), depth);
    switch (String(fieldOf(value,"op"))) {
      case "pow":
        return `pow(${left}, ${right})`;
      case "floorDiv":
        return this.floorDivide(left, right, fieldOf(value,"type"));
      case "floorMod":
        return this.floorModulo(left, right, fieldOf(value,"type"));
      case "min":
      case "max": {
        // Each arm answers twice, so both are bound: a value the IR calls is a
        // call that would otherwise run twice.
        const low = this.temporary("blaze_arm");
        const high = this.temporary("blaze_arm");
        const type = declaredType(fieldOf(value,"type"));
        // A whole number has no NaN and no signed zero, so the order answers
        // it. A float has both, and neither is answered by the order alone: the
        // language carries a NaN through rather than answering one of the arms
        // (`NaN > 1.0` is false in C, so the test alone answers 1.0 where the
        // source answers NaN), and a zero is answered by its sign — a maximum
        // is `+0` and a minimum is `-0` however the two zeros were written.
        if (isFloat(fieldOf(value,"type"))) {
          // The two arms of the order answer the unequal case, and the fixup is
          // the third: reached only when neither ordered test holds, which with
          // no NaN in either arm means the two are the same value. Two equal
          // values of one sign are a tie the fixup leaves alone, so a zero is
          // the only thing it has to recognise and the sign alone recognises
          // it: `+0.0 == -0.0`, so a difference of signs is a `+0` of a `-0` and
          // nothing else. The test for a zero that used to stand in front of
          // it therefore could not change the answer, and the unequal case does
          // not reach it.
          const ordered = String(fieldOf(value,"op")) === "min" ? "<" : ">";
          const zero = String(fieldOf(value,"op")) === "min" ? "-0.0" : "0.0";
          return (
            `({ ${type} ${low} = ${left}; ${type} ${high} = ${right}; ` +
            `isnan(${low}) || isnan(${high}) ? ${low} + ${high} : ` +
            `${low} ${ordered} ${high} ? ${low} : ${high} ${ordered} ${low} ? ${high} : ` +
            `signbit(${low}) != signbit(${high}) ? ${zero} : ${low}; })`
          );
        }
        return (
          `({ ${type} ${low} = ${left}; ${type} ${high} = ${right}; ` +
          `${low} ${String(fieldOf(value,"op")) === "min" ? "<" : ">"} ${high} ? ${low} : ${high}; })`
        );
      }
      default:
        return `(${left} ${cOperator(ARITHMETIC_OPERATORS[String(fieldOf(value,"op"))])} ${right})`;
    }
  }

  /**
   * A division whose answer is moved down one when the remainder is not zero
   * and the two sides have different signs, which is what a floor division is.
   *
   * The two sides are bound first: an operand may be a call, and one written
   * into the argument list would run once per mention rather than once per
   * operation.
   */
  private floorDivide(left: string, right: string, type: SemanticType): string {
    if (isFloat(type)) {
      return `floor((${left}) / (${right}))`;
    }
    const name = declaredType(type);
    return (
      `(({ ${name} l = (${left}); ${name} r = (${right}); ` +
      `${name} q = l / r; ${name} m = l % r; ` +
      `(m != 0 && ((m < 0) != (r < 0))) ? q - 1 : q; }))`
    );
  }

  /**
   * A remainder that takes the sign of its divisor rather than the sign of
   * its left side, which is what a floored remainder is.
   */
  private floorModulo(left: string, right: string, type: SemanticType): string {
    if (isFloat(type)) {
      return `((${left}) - floor((${left}) / (${right})) * (${right}))`;
    }
    const name = declaredType(type);
    return (
      `(({ ${name} l = (${left}); ${name} r = (${right}); ` +
      `${name} m = l % r; ` +
      `(m != 0 && ((m < 0) != (r < 0))) ? m + r : m; }))`
    );
  }

  /**
   * A wide operation as a call into the kernel.
   *
   * C has no arithmetic over a struct, so the operator the IR names cannot be
   * written down: `a + b` over two `blaze_u256` is not a C expression the
   * compiler accepts. The kernel defines each operation as a function taking
   * pointers, which is the one form every target has, so the operands are bound
   * to names first and the call is what computes the answer. Binding them is
   * not tidiness — an operand may itself be a call, and one written into the
   * argument list would run once per mention rather than once per operation.
   *
   * The shift is the one operation whose second operand is a count rather than
   * a value of the type: a `u256` shifted by a `u256` has no meaning, and the
   * count is the machine word the language would have shifted by.
   */
  private wideArith(value: SemanticValue & { k: "arith" }, depth: number): string {
    // The result is declared before the operands rather than after them: the
    // statement expression names it in the call, and a name C reads before its
    // declaration is one it has never heard of.
    if (String(fieldOf(value,"op")) === "shl" || String(fieldOf(value,"op")) === "shr") {
      // The count of a shift is the number the source wrote, which is a machine
      // number and not a whole number of the width being shifted. The IR does
      // not stop one being a whole number, and asking the writer for a scalar
      // expression of a value that is one answers `(unsigned)(size_t){...}` —
      // a compound literal where an integer belongs, which does not compile. A
      // build that stops here says what is wrong; the same request answered
      // anyway is a build that fails somewhere else entirely.
      if (isWideType(fieldOf(fieldOf(value,"right"),"type"))) {
        throw new CompilerError("SemanticIrError", "semantic-ir", `the count of a shift by ${fieldOf(value,"op")} is a ${typeText(fieldOf(fieldOf(value,"right"),"type"))}, which is a whole number rather than the number of bits to move`, "", "", "", "");
      }
      const out = this.temporary("blaze_wide");
      const moved = this.temporary("blaze_wide");
      const count = this.temporary("blaze_shift");
      const signed = String(fieldOf(fieldOf(value,"type"),"kind")) === "primitive" && String(fieldOf(fieldOf(value,"type"),"name")) === "i256";
      const wide = signed ? "blaze_i256" : "blaze_u256";
      return (
        `({ ${wide} ${out}; ` +
        `${wide} ${moved} = ${this.expression(fieldOf(value,"left"), fieldOf(value,"type"), depth)}; ` +
        `const unsigned ${count} = (unsigned)${this.expression(fieldOf(value,"right"), USIZE, depth)}; ` +
        `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_${fieldOf(value,"op")}(&${out}, &${moved}, ${count}); ${out}; })`
      );
    }
    const out = this.temporary("blaze_wide");
    const left = this.temporary("blaze_wide");
    const right = this.temporary("blaze_wide");
    const signed = String(fieldOf(fieldOf(value,"type"),"kind")) === "primitive" && String(fieldOf(fieldOf(value,"type"),"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    return (
      `({ ${wide} ${out}; ` +
      `const ${wide} ${left} = ${this.expression(fieldOf(value,"left"), fieldOf(value,"type"), depth)}; ` +
      `const ${wide} ${right} = ${this.expression(fieldOf(value,"right"), fieldOf(value,"type"), depth)}; ` +
      `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_${fieldOf(value,"op")}(&${out}, &${left}, &${right}); ${out}; })`
    );
  }

  /**
   * Whether a value's length is one the compiler can write down as it stands.
   *
   * A name carries its length beside it, an array written out is as long as the
   * values in it, a sized one says how many it holds, and a join of two is the
   * sum of theirs. Everything else — a call above all — is a value whose answer
   * is a block with a length in it and no other way to ask.
   */
  private settledLength(value: SemanticValue): boolean {
    if (String(fieldOf(value,"k")) === "local") return true;
    // A window of a block carries the count it was taken at, which is the
    // length the name bound to it is given. A window with no count reaches the
    // end of the block it looks into, which is a length this emitter cannot
    // settle: it reads the block it was taken of instead.
    if (String(fieldOf(value,"k")) === "buffer") return fieldOf(value,"view") === null || fieldOf(value,"count") !== null;
    return String(fieldOf(value,"k")) === "arith" && String(fieldOf(value,"op")) === "arrayConcat";
  }

  /**
   * The length of an array a name now holds.
   *
   * A local is bound before its length is asked for, so the answer may be read
   * out of the value itself: a block the runtime laid out records how many
   * bytes it holds, and a block of elements holds its count in those bytes. That
   * is what makes `const b = a.map(f)` a name whose `.length` answers, when the
   * call that filled it is not a value the compiler can count.
   */
  private boundLength(name: string, value: SemanticValue, type: SemanticType, depth: number): string {
    const block = (): string => {
      const element = elementTypeOf(type);
      if (element === null) return "0";
      return `(${RUNTIME_NAME}_object_size(${name}) / sizeof(${declaredType(element)}))`;
    };
    // A value whose length is written down is read for it as it stands. One
    // whose length is not — a call, whose answer is a block nothing here can
    // count — is read out of the name it was just bound to, so that the call is
    // made once rather than once for the value and again for the length.
    if (!this.settledLength(value)) return block();
    return this.arrayLength(value, depth);
  }

  /**
   * The length that travels beside an array argument.
   *
   * A length the compiler can settle on is written down. One it cannot — the
   * answer of a call, which is what a chained `a.filter(f).map(g)` hands over —
   * is read out of the block the call answered, and the argument is bound to a
   * name first so the call is made once rather than once for the value and
   * again for the length.
   */
  private placeLength(
    value: SemanticValue,
    targetType: SemanticType,
    paramType: SemanticType,
    args: string[],
    depth: number,
    bindings: string[],
  ): void {
    // The argument is written already, and it is the last one placed: a value
    // whose length is not written down is bound to a name so that the call it
    // may hold runs once rather than once for the value and again for the
    // length.
    if (!this.settledLength(value)) {
      const element = elementTypeOf(paramType);
      const bound = this.temporary("blaze_arg");
      // The binding belongs to the call it is an argument of, not to the
      // statement: a call in an arm the source may not take would run the
      // argument on a turn the program never reaches.
      bindings.push(`${declaredType(targetType)} ${bound} = ${args[args.length - 1]};`);
      args[args.length - 1] = bound;
      args.push(element === null ? "0" : `(${RUNTIME_NAME}_object_size(${bound}) / sizeof(${declaredType(element)}))`);
      return;
    }
    let length: string | null = null;
    try {
      length = this.arrayLength(value, depth);
    } catch {
      length = null;
    }
    args.push(length ?? "0");
  }

  /** The length of an array whose length the compiler can settle on. */
  private arrayLength(value: SemanticValue, depth: number): string {
    if (String(fieldOf(value,"k")) === "local") {
      const carried = this.carriedLength(String(fieldOf(value,"name")));
      if (carried !== null) return carried;
      // A name with no sidecar is a block the runtime laid out — a module
      // value, an element of a walk, a block a call answered — so the header
      // in front of it records the bytes it holds. A parameter carries its
      // length as a sidecar and never reaches this.
    }
    if (String(fieldOf(value,"k")) === "arith" && String(fieldOf(value,"op")) === "arrayConcat") {
      return `(${this.arrayLength(fieldOf(value,"left"), depth)} + ${this.arrayLength(fieldOf(value,"right"), depth)})`;
    }
    if (String(fieldOf(value,"k")) === "buffer") {
      if (fieldOf(value,"count") !== null) {
        return this.expression(fieldOf(value,"count"), USIZE, depth);
      }
      if (fieldOf(value,"view") !== null) {
        // A view's length is not carried in the IR; refuse rather than guess.
        throw backendError(
          `${fieldOf(this.fn,"symbol")} reads the length of a view, which this backend cannot settle`,
          "a view reaches a function as a window and no length arrives with it",
        );
      }
      return String(fieldOf(value,"length") ?? (fieldOf(value,"values") as SemanticValue[]).length);
    }
    // A block of elements a call answered is a block the runtime laid out, and
    // it records how many bytes it holds: how many elements that is, is the
    // answer. The value is written once, where the length is asked for.
    const element = elementTypeOf(fieldOf(value,"type"));
    if (element !== null && isSequence(fieldOf(value,"type"))) {
      return `(${RUNTIME_NAME}_object_size(${this.raw(value, depth)}) / sizeof(${declaredType(element)}))`;
    }
    throw backendError(
      `${fieldOf(this.fn,"symbol")} reads the length of an array, which this backend cannot settle`,
      "an array reaches a function as a pointer to its first element and no length arrives with it; pass the length as a parameter, as in f(a, len(a))",
    );
  }

  /** Two arrays as one, which is what `+` over two arrays is. */
  private arrayConcat(left: SemanticValue, right: SemanticValue, type: SemanticType, depth: number): string {
    const element = elementTypeOf(type);
    if (element === null) {
      throw backendError(
        `${fieldOf(this.fn,"symbol")} concatenates two arrays whose element type is not known`,
        "write the list out, as in [1, 2, 3, 4]",
      );
    }
    const elementName = declaredType(element);
    const leftName = this.temporary("blaze_concat_left");
    const rightName = this.temporary("blaze_concat_right");
    const block = this.temporary(`${elementName}_concat`);
    const lengthOf = (value: SemanticValue, name: string): string => {
      if (String(fieldOf(value,"k")) === "local") {
        const carried = this.carriedLength(String(fieldOf(value,"name")));
        if (carried !== null) return carried;
      }
      if (String(fieldOf(value,"k")) === "buffer" && fieldOf(value,"view") !== null && fieldOf(value,"count") !== null) {
        return this.expression(fieldOf(value,"count"), USIZE, depth);
      }
      if (String(fieldOf(value,"k")) === "buffer" && fieldOf(value,"view") === null && fieldOf(value,"count") === null) {
        return String(fieldOf(value,"length") ?? (fieldOf(value,"values") as SemanticValue[]).length);
      }
      return `(${RUNTIME_NAME}_object_size(${name}) / sizeof(${elementName}))`;
    };
    return (
      // Bind each operand before asking for its length. A call that builds an
      // array is one operand, not one value and a second length computation.
      `({ ${elementName}* ${leftName} = ${this.expression(left, type, depth)}; ` +
      `const size_t ${block}_llen = (size_t)(${lengthOf(left, leftName)}); ` +
      `${elementName}* ${rightName} = ${this.expression(right, type, depth)}; ` +
      `const size_t ${block}_rlen = (size_t)(${lengthOf(right, rightName)}); ` +
      `const size_t ${block}_n = ${block}_llen + ${block}_rlen; ` +
      // The runtime array allocator records the byte length in the block header,
      // so a later length of the concatenation is the length it actually has.
      `${elementName}* ${block} = (${elementName}*)${RUNTIME_NAME}_array_new(${block}_n, sizeof(${elementName})); ` +
      `if (${block} == NULL) ${RUNTIME_NAME}_raise("out of memory"); ` +
      `for (size_t ${block}_i = 0; ${block}_i < ${block}_llen; ${block}_i++) ${block}[${block}_i] = ${leftName}[${block}_i]; ` +
      `for (size_t ${block}_i = 0; ${block}_i < ${block}_rlen; ${block}_i++) ${block}[${block}_llen + ${block}_i] = ${rightName}[${block}_i]; ` +
      `${block}; })`
    );
  }

  /** Two texts as one, which is what `+` over text and `+=` into it are. */
  private concat(left: SemanticValue, right: SemanticValue, depth: number): string {
    return this.text(
      {
        k: "text",
        type: TEXT,
        parts: [
          { k: "value", of: left },
          { k: "value", of: right },
        ],
      },
      depth,
    );
  }

  private length(of: SemanticValue, depth: number): string {
    // A string the runtime allocated is as long as the header in front of it
    // says, which is two loads. A string the compiler wrote out is a C literal
    // with no header in front of it, and `blaze_rt_text_length` tells the two
    // apart by the magic word, falling back to a scan for the literal. Emitting
    // `strlen` here instead cost a walk of the whole string on every read, and
    // a read inside a loop walked it once per turn.
    //
    // A literal is measured here rather than at run time at all: the C string
    // written for it is a fixed run of bytes, so its length is a number the
    // emitter can write down, and a whole probe and scan become a literal in
    // the middle of the program.
    if (isTextType(fieldOf(of,"type"))) {
      const literal = literalText(of);
      // The C string ends at a NUL, so a literal with one in it is as long as
      // what is in front of it and no longer.
      if (literal !== null) return String(Buffer.byteLength(literal.split("\0", 1)[0], "utf8"));
      return `${RUNTIME_NAME}_text_length(${this.raw(of, depth)})`;
    }
    throw backendError(
      `${fieldOf(this.fn,"symbol")} reads the length of an array, which no C this compiler writes can answer`,
      "an array reaches a function as a pointer to its first element and no length arrives with it",
    );
  }

  /**
   * A text written to the output. A template is written a part at a time, which
   * is what a person reading the output would have done, and it is what the
   * output is: nothing holds the text but this statement, so joining the parts
   * into a managed string first is an allocation and a copy of a string whose
   * length every part already knows. The output is buffered by the runtime
   * either way, so a part written is not a write to the outside.
   *
   * A text that is a value rather than a template has nowhere to be written as
   * a value but the output, so it is written whole.
   */
  private printText(value: SemanticValue, depth: number): void {
    const parts = String(fieldOf(value,"k")) === "text" ? (fieldOf(value,"parts") as SemanticTextPart[]) : null;
    if (parts === null || parts.length === 0 || parts.every((part) => String(fieldOf(part,"k")) === "text")) {
      this.write([`${pad(depth)}${RUNTIME_NAME}_print_text(${this.expression(value, TEXT, depth)});`]);
      return;
    }
    for (const part of parts) {
      if (String(fieldOf(part,"k")) === "text") {
        this.write([
          `${pad(depth)}${RUNTIME_NAME}_print_text_n(${cStringLiteral(fieldOf(part,"text"))}, ${Buffer.byteLength(fieldOf(part,"text"), "utf8")});`,
        ]);
        continue;
      }
      const name = this.temporary("blaze_part");
      const length = this.asText(fieldOf(part,"of"), depth, name, true);
      this.write([`${pad(depth)}${RUNTIME_NAME}_print_text_n(${name}, ${length});`]);
    }
  }

  /**
   * A string, as one C string. Text the program wrote is a literal; a value
   * interpolated into it is written by the runtime, which is what writes a
   * number the way the source language writes one, so a number interpolated
   * into a string is formatted by the runtime and never by this backend.
   */
  private text(value: SemanticValue & { k: "text" }, depth: number): string {
    if ((fieldOf(value,"parts") as SemanticTextPart[]).length === 0) return '""';
    if ((fieldOf(value,"parts") as SemanticTextPart[]).every((part) => String(fieldOf(part,"k")) === "text")) {
      return (fieldOf(value,"parts") as { k: "text"; text: string; }[]).map((part) => cStringLiteral(part.text)).join("");
    }
    // Every part is bound before the string is laid out, and the parts are
    // joined by the runtime rather than copied into a buffer sized here. A
    // buffer sized from the literals beside them and a fixed room for each
    // interpolated one cut the string at the end of it, silently, and counted
    // what a literal measures in UTF-16 units where the string holds UTF-8
    // bytes. Letting the runtime join them removes both: it measures every part
    // in O(1) where the part is a managed string, and it grows a block
    // geometrically, so a string built in a loop copies its bytes a linear
    // number of times rather than a quadratic one.
    const mark = this.pending.length;
    const parts: string[] = (fieldOf(value,"parts") as SemanticTextPart[]).map(() => this.temporary("blaze_part"));
    const joined = this.temporary("blaze_text");
    for (const [index, part] of (fieldOf(value,"parts") as SemanticTextPart[]).entries()) {
      if (String(fieldOf(part,"k")) === "text") this.pending.push(`const char* ${parts[index]} = ${cStringLiteral(fieldOf(part,"text"))};`);
      else this.asText(fieldOf(part,"of"), depth, parts[index], true);
    }
    const lines: string[] = [];
    // The first part becomes the string the rest are appended to, and it is
    // handed over rather than copied. That is safe because the runtime appends
    // into a block of its own every time, so whatever is left behind is
    // untouched — and it was written as an optimisation the runtime could not
    // make: it appended *in place* when the block carried one reference, and a
    // text block always carries one because nothing ever retains or releases
    // one, so appending to a name a program still held wrote through to it.
    lines.push(`const char* ${joined} = ${parts[0]};`);
    for (const part of parts.slice(1)) {
      lines.push(`${joined} = ${RUNTIME_NAME}_string_append(${joined}, ${part});`);
    }
    lines.push(`${joined};`);
    // A part that is a whole number needed a buffer of its own, and that
    // declaration belongs inside this expression rather than above the
    // statement that holds it: the expression is the statement, and a buffer
    // declared outside it is not part of the value.
    const declared = this.takePendingFrom(mark);
    return `({ ${[...declared, ...lines].join(" ")} })`;
  }

  /**
   * A value as text, bound to `name` as a NUL terminated C string, and the C
   * expression for how many bytes it is. A number is written by the runtime's
   * formatter, so it reads the way the source language writes it; a truth and
   * an absence are the words the source prints.
   *
   * The text is bound rather than returned as an expression because the length
   * is read after it, and two arguments of one call are not ordered against
   * each other in C: a value the IR calls would run once per copy, or not at
   * all, depending on which way the compiler read them.
   */
  private asText(value: SemanticValue, depth: number, name: string, display = false): string {
    // A number written at a fixed count of digits or in base sixteen is not the
    // shortest text of it: the value expression already writes the digits the
    // source asked for, and the text it answers is what this reads.
    if (String(fieldOf(value,"k")) === "toText" && fieldOf(value,"digits") !== null) {
      const rendered = this.expression(value, TEXT, depth);
      this.pending.push(`const char* ${name} = ${rendered};`);
      return `${RUNTIME_NAME}_text_length(${name})`;
    }
    // A conversion is text by its own type, so handed whole it would be read as
    // a string that arrives without a length and measured for one. What it
    // wraps is what knows how long the text is.
    let inner = value;
    while (String(fieldOf(inner,"k")) === "toText") inner = fieldOf(inner,"of");
    value = inner;
    if (String(fieldOf(fieldOf(value,"type"),"kind")) === "ref" && fieldOf(fieldOf(value,"type"),"of") === null && fieldOf(fieldOf(value,"type"),"name") === undefined) {
      const handle = this.temporary("blaze_handle");
      this.pending.push(`double ${handle} = ${this.expression(value, fieldOf(value,"type"), depth)};`);
      this.pending.push(`const char* ${name} = ${display ? `${RUNTIME_NAME}_string_of_word` : `${RUNTIME_NAME}_text_of_word`}(${handle});`);
      return `${RUNTIME_NAME}_text_length(${name})`;
    }
    if (isTextType(fieldOf(value,"type"))) {
      this.pending.push(`const char* ${name} = ${this.raw(value, depth)};`);
      return `strlen(${name})`;
    }
    if (valueKind(value) === "null") {
      this.pending.push(`const char* ${name} = "null";`);
      return "4";
    }
    if (isBoolean(fieldOf(value,"type"))) {
      const truth = this.temporary("blaze_truth");
      this.pending.push(`const bool ${truth} = ${this.raw(value, depth)};`);
      this.pending.push(`const char* ${name} = ${truth} ? "true" : "false";`);
      return `(${truth} ? 4 : 5)`;
    }
    // A reference is no number of its own. An absent one is nothing, and the
    // word for that is what the source prints; the rest are read as the address
    // the driver prints for one, because a pointer is not a double and casting
    // it to one is not C. It is bound first, since it is read twice.
    //
    // The address is written as the whole number it is rather than handed to
    // the runtime's formatter: an address on a 64 bit machine is above 2^53,
    // which is where a double stops being able to hold every integer, so the
    // formatter wrote a number that was not the address held — the low bits
    // of it were zeros by then.
    if (isReference(fieldOf(value,"type"))) {
      const pointer = this.temporary("blaze_reference");
      this.pending.push(`const void* ${pointer} = ${this.raw(value, depth)};`);
      const address = this.number(`(uintptr_t)${pointer}`, USIZE);
      this.pending.push(`const char* ${name} = ${pointer} == NULL ? "null" : ${fieldOf(address,"text")};`);
      return `(${pointer} == NULL ? 4 : ${fieldOf(address,"length")})`;
    }
    const number = this.number(this.raw(value, depth), fieldOf(value,"type"));
    this.pending.push(`const char* ${name} = ${fieldOf(number,"text")};`);
    return fieldOf(number,"length");
  }

  /**
   * A number as text, written the way the source language writes it, and the
   * C expression for how many bytes that text is. A whole number is written as
   * the integer it is: the runtime's formatter takes a double, and a double
   * holds every `i64` only up to 2^53, so 9223372036854775807 went out as
   * 9223372036854775808 and every `u64` above 2^53 lost its last digits. A
   * float is the runtime's own.
   *
   * The length is a variable rather than an expression because both writers
   * count what they wrote as they write it: a caller that writes the number
   * out needs the count, and asking for it afterwards means measuring a buffer
   * the runtime has already been asked to measure once.
   */
  private number(read: string, type: SemanticType | null): { text: string; length: string } {
    const buffer = this.temporary("blaze_number");
    const written = this.temporary("blaze_written");
    // A wide number is four limbs and not one integer, so it is formatted by the
    // kernel that already reads one: the machine-integer path below casts it to
    // `unsigned long long`, which is a C error rather than a number, so a program
    // printing or interpolating one did not build.
    if (type !== null && isWideType(type)) {
      this.pending.push(`char ${buffer}[80];`);
      this.pending.push(`size_t ${written};`);
      // The value is bound before the kernel is handed a pointer to it, because
      // a compound literal and a call answer are rvalues and `&` of either is a C
      // error. A call that ran once per use of the value is bound for the same
      // reason the whole-number path binds it.
      const wide = this.temporary("blaze_wide_value");
      const signed = type !== null && String(fieldOf(type,"kind")) === "primitive" && String(fieldOf(type,"name")) === "i256";
      const wideType = signed ? "blaze_i256" : "blaze_u256";
      return {
        text:
          `({ ${wideType} ${wide} = ${read}; ${written} = ${RUNTIME_NAME}_${signed ? "i256" : "u256"}_format(&${wide}, 10u, ` +
          `(unsigned char*)${buffer}, sizeof ${buffer}); ${buffer}[${written}] = '\\0'; ` +
          `(const char*)${RUNTIME_NAME}_string_new((const unsigned char*)${buffer}, ${written}); })`,
        length: written,
      };
    }
    if (type !== null && isInteger(type)) {
      // A whole number is written by dividing it by ten, not by handing it to
      // snprintf: a locale-aware printf call is a dozen instructions more than
      // this loop, and it runs for every whole number a program prints or
      // interpolates.
      //
      // The digits are written by a helper this file emits, into a buffer
      // declared on the line above rather than inside the expression. That is
      // not a style choice: everything declared inside a statement expression
      // dies when it ends, so a buffer declared there and handed back out of
      // it is a dangling pointer, and the C compiler treats it as one from -O1
      // upwards. A version written as an expression printed an empty string for
      // every number too large for a double, which is the case this exists for.
      this.wholeNumbers = true;
      // The declaration carries no indentation of its own: flush adds it when
      // the line is written. The count is declared beside the buffer rather
      // than inside the expression, for the same reason the buffer is.
      this.pending.push(`char ${buffer}[24];`);
      this.pending.push(`size_t ${written};`);
      // The value is bound before it is asked anything of it, because it is
      // asked for its sign and then for its digits, and a value the IR calls is
      // a call that would otherwise run once per copy. The value is declared
      // inside the statement expression, where a temporary that dies with it
      // belongs; the buffer is the one thing that stays outside, for the reason
      // above. An unsigned value has no sign to write, and a signed one takes
      // its magnitude unsigned because the most negative i64 negates to itself
      // as a signed value and its digits would then never come out.
      const value = this.temporary("blaze_whole");
      const negative = isUnsigned(type) ? "0" : `((${value}) < 0 ? 1 : 0)`;
      const magnitude = isUnsigned(type)
        ? `(unsigned long long)(${value})`
        : `(unsigned long long)((${value}) < 0 ? 0ULL - (unsigned long long)(${value}) : (unsigned long long)(${value}))`;
      return {
        text:
          `({ ${declaredType(type)} ${value} = ${read}; ${written} = blaze_whole_text(${negative}, ${magnitude}, ${buffer}); ` +
          `(const char*)${RUNTIME_NAME}_string_new((const unsigned char*)${buffer}, ${written}); })`,
        length: written,
      };
    }
    this.pending.push(`char ${buffer}[64];`);
    this.pending.push(`size_t ${written};`);
    return {
      text:
        `({ ${written} = ${RUNTIME_NAME}_format_number((double)(${read}), ` +
        `(unsigned char*)${buffer}, sizeof ${buffer}); ${buffer}[${written}] = '\\0'; ` +
        `(const char*)${RUNTIME_NAME}_string_new((const unsigned char*)${buffer}, ${written}); })`,
      length: written,
    };
  }
}

export interface CompileFunctionRequest {
  /** The function as the IR holds it, already validated against its contract. */
  fn: SemanticFunction;
  contract: FunctionContract;
  target: TargetSpec;
  /** How the C compiler is asked to build, from the project's mode. */
  mode: BuildMode;
  /** Where the C the compiler wrote is kept, and where its object is built. */
  sourcePath: string;
  objectPath: string;
  /** Directories the C includes the runtime header from. */
  includeDirectories?: string[];
  /**
   * Where the assembly is written, when the assembly is what the build
   * delivers. The object is then made of that assembly rather than of the C a
   * second time, so the assembly delivered is the assembly the object was made
   * from, and the C compiler is asked once rather than twice.
   */
  assemblyPath?: string;
}

export interface CompileFunctionResult {
  sourcePath: string;
  objectPath: string;
  objectSizeBytes: number;
  /** The weight of what the build delivers: the C, or the assembly if it asked for one. */
  textSizeBytes: number;
  /** Where the assembly is, when one was asked for. */
  assemblyPath?: string;
}

/**
 * Builds the object of a function the compiler wrote itself, and the assembly
 * it made on the way there when the build delivers that.
 *
 * The C here is the compiler's own, written from an IR it validated, so there
 * is no text to trust and no subset to check it against: what is checked is
 * the contract — the object must define exactly the symbol the function is
 * called by, which is the one thing every backend owes the program it is
 * linked into.
 */
export async function compileFunctionC(request: CompileFunctionRequest): Promise<CompileFunctionResult> {
  const functionName = symbolOf(fieldOf(request,"contract"));
  const source = generateFunctionC(fieldOf(request,"fn"));
  await writeFile(fieldOf(request,"sourcePath"), source, "utf8");

  const toolchain = toolchainFor(fieldOf(request,"target"), undefined, undefined);
  const archFlag = cTargetOptions(fieldOf(request,"target"));
  const includes = ((fieldOf(request,"includeDirectories") as string[] | undefined) ?? []).flatMap((directory) => ["-I", directory]);
  // `-fopenmp` is asked for only when the function has a loop the compiler
  // proved its turns independent, because it is the flag that makes the pragma
  // a team of threads rather than a line the C compiler ignores.
  const threads = threadingOptionsFor(toolchain, entryIsParallel(fieldOf(fieldOf(request,"fn"),"entry")) ? ["openmp"] : []);
  // Register allocation, instruction selection and the stack are the C
  // compiler's, which is the point of the boundary: no register, offset or
  // instruction is a model's to choose, on any target. An assembly build
  // delivers what the C compiler decided rather than deciding it again.
  //
  // One pipeline runs either way. A build that delivers the assembly asks for
  // it and assembles the object from it, where the C used to be taken through
  // the whole of the optimisation twice — once for an assembly that was
  // written and never read, and once for the object. The assembly is asked for
  // without `-flto`, because under link-time optimization a `-S` writes the
  // compiler's intermediate form rather than machine code: what the build
  // delivered was a dump of what was about to be handed to the linker, and the
  // size it reported was the size of that dump.
  if (fieldOf(request,"assemblyPath") !== undefined) {
    const stop = compileCommand(toolchain, [
      "-std=c11",
      ...assemblyOptions(fieldOf(request,"mode"), fieldOf(fieldOf(fieldOf(request,"contract"),"optimize"),"primary")),
      "-S",
      ...threads,
      ...archFlag,
      ...includes,
      "-o",
      fieldOf(request,"assemblyPath"),
      fieldOf(request,"sourcePath"),
    ]);
    const stopped = run(fieldOf(stop,"command"), (fieldOf(stop,"args") as string[]), { timeoutMs: 120_000 });
    if (fieldOf(stopped, "spawnError")) {
      throw new CompilerError("TargetError", "compile", "the C compiler is not available", fieldOf(stopped,"spawnError"), "", "", "");
    }
    if (fieldOf(stopped,"code") !== 0) {
      throw new CompilerError("LinkError", "compile", `the C compiler could not stop at assembly for ${functionName}`, `${fieldOf(request,"sourcePath")}\n${String(fieldOf(stopped,"stderr")).trim()}`, "", "", "");
    }
    // The object is the assembly assembled, so the object and the delivered
    // assembly are one compilation rather than two that happen to agree.
    const assembly = assembleCommand(toolchain, fieldOf(request,"target"), fieldOf(request,"assemblyPath"), fieldOf(request,"objectPath"));
    const assembled = run(fieldOf(assembly,"command"), (fieldOf(assembly,"args") as string[]), { timeoutMs: 120_000 });
    if (fieldOf(assembled, "spawnError")) {
      throw new CompilerError("TargetError", "compile", "the assembler is not available", fieldOf(assembled,"spawnError"), "", "", "");
    }
    if (fieldOf(assembled,"code") !== 0) {
      throw new CompilerError("LinkError", "compile", `the assembler could not build the object of ${functionName}`, `${fieldOf(request,"assemblyPath")}\n${String(fieldOf(assembled,"stderr")).trim()}`, "", "", "");
    }
  } else {
    const command = compileCommand(toolchain, [
      "-std=c11",
      ...loweringOptionsFor(toolchain, fieldOf(request,"mode"), fieldOf(fieldOf(fieldOf(request,"contract"),"optimize"),"primary")),
      "-c",
      ...threads,
      ...archFlag,
      ...includes,
      "-o",
      fieldOf(request,"objectPath"),
      fieldOf(request,"sourcePath"),
    ]);
    const compiled = run(fieldOf(command,"command"), (fieldOf(command,"args") as string[]), { timeoutMs: 120_000 });
    if (fieldOf(compiled, "spawnError")) {
      throw new CompilerError("TargetError", "compile", "the C compiler is not available", fieldOf(compiled,"spawnError"), "", "", "");
    }
    if (fieldOf(compiled,"code") !== 0) {
      throw new CompilerError("LinkError", "compile", `the C compiler rejected the IR of ${functionName}`, `${fieldOf(request,"sourcePath")}\n${String(fieldOf(compiled,"stderr")).trim()}`, "", "", "");
    }
  }

  const elfName = cSymbolName(functionName);
  const info = inspectObject(fieldOf(request,"objectPath"), elfName, undefined, toolchain);
  if ((fieldOf(info,"defined") as string[]).length !== 1 || String((fieldOf(info,"defined") as string[])[0]) !== elfName) {
    throw backendError(
      `the C of ${functionName} defines [${(fieldOf(info,"defined") as string[]).join(", ")}] instead of only "${elfName}"`,
      `the object must define exactly the symbol the program calls: ${declaredType(parseType(fieldOf(fieldOf(fieldOf(request,"contract"),"function"),"returns")))} ${elfName}(...)`,
    );
  }

  const delivered = fieldOf(request,"assemblyPath") ?? fieldOf(request,"sourcePath");
  return {
    sourcePath: fieldOf(request,"sourcePath"),
    objectPath: fieldOf(request,"objectPath"),
    objectSizeBytes: fieldOf((await stat(fieldOf(request,"objectPath"))),"size"),
    textSizeBytes: fieldOf((await stat(delivered)),"size"),
    ...(fieldOf(request,"assemblyPath") === undefined ? {} : { assemblyPath: fieldOf(request,"assemblyPath") }),
  };
}

