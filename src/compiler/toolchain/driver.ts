/**
 * The program driver, in C.
 *
 * A program build delivers a binary, not a harness: the statements of the
 * entry module are run by this driver, which the compiler writes from the
 * semantic IR (see core/semantic-ir.ts) and links with the objects of the
 * functions the program compiled. The walk over the program is shared with the
 * Nim host (see program-emit.ts); what is here is how C spells it.
 *
 * The driver owns everything a contract cannot state: what a program prints,
 * what it allocates, and the strings and arithmetic it builds on the way.
 */

import { writeFile } from "../core/platform.ts";
import { contractText, parseType, typeToString } from "../semantics/contract.ts";
import { slotType } from "../core/semantic-ir.ts";
import { rulesFor, type TextStyle } from "../semantics/language.ts";
import { CompilerError } from "../core/errors.ts";
import { run } from "../core/process.ts";
import { cDeclarationType, cObjectDeclarations } from "./linker.ts";
import { generateProgramSource, type ProgramTarget } from "./program-emit.ts";
import type { SemanticProgram } from "../semantics/ir-resolve.ts";
import {
  isBoolean,
  isCarriedAsAddress,
  isFloat,
  isNumber,
  isReference,
  isTextType,
  isUnsigned,
  isWideType,
  type CaptureRef,
  type SemanticCall,
  type SemanticReduction,
  type SemanticType,
  type SemanticValue,
  type ValueKind,
} from "../core/semantic-ir.ts";
import type { BackendKind, BuildMode, FunctionSignature, Objective, Runner, TargetSpec } from "../core/types.ts";
import { cTargetOptions, type Threading } from "../core/target.ts";
import { compileCommand, linkOptionsFor, threadingOptionsFor, toolchainForTarget } from "../core/toolchain.ts";
import { RUNTIME_NAME, RUNTIME_SYMBOLS } from "../runtime/abi.ts";

import { C_KEYWORDS, cEscape, cHeaderNames, cLiteral, cMemberName, cOperator, cStringLiteral, cSymbolName } from "./c-names.ts";

/** The operator C spells for the one the source used. */

/** The helpers a program needs that the runtime does not provide. */
const DRIVER_HELPERS = `/* One value a callback captured, carried to it as it was captured: a
   reference or a string as the address of it, and a number as the number it
   is. A number carried as an address was rounded to a whole number on the
   way, so a callback that captured 1.5 was given 1. */
typedef struct blaze_capture_s {
  void* pointer;
  double number;
} blaze_capture_t;

/* A string the program built, held as a NUL terminated managed value. */
static const char* program_string(const char* text, size_t length) {
  const char* copy = (const char*)${RUNTIME_NAME}_string_new((const unsigned char*)text, length);
  if (copy == NULL) program_fail("out of memory");
  return copy;
}

static const char* program_concat(const char* left, const char* right) {
  const char* joined = ${RUNTIME_NAME}_string_append(left, right);
  if (joined == NULL) program_fail("out of memory");
  return joined;
}

/* The length of any string, managed or a literal the compiler wrote out. A
   managed string is measured from the header in front of it in O(1); the
   runtime measures a literal by scanning it, which is what it has to do. */
static size_t program_string_length(const char* text) {
  return ${RUNTIME_NAME}_text_length(text);
}


static bool program_string_equal(const char* left, const char* right) {
  if (left == NULL || right == NULL) return left == right;
  return strcmp(left, right) == 0;
}

static int program_string_compare(const char* left, const char* right) {
  if (left == NULL || right == NULL) return left == right ? 0 : (left == NULL ? -1 : 1);
  return strcmp(left, right);
}

static void program_print_string(const char* text) {
  if (text != NULL) fwrite(text, 1, ${RUNTIME_NAME}_text_length(text), stdout);
}

/* A number as the language writes it, which is what a string interpolates. */
static const char* program_number_text(double value) {
  char text[64];
  const size_t written = ${RUNTIME_NAME}_format_number(value, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* A wide number as the language writes it, which is every limb of it in
   decimal: four limbs and no machine register, so the runtime's own formatter
   is what writes it. */
static void program_print_wide(const blaze_u256* value) {
  ${RUNTIME_NAME}_print_u256(value);
}

/* The same number as text, for a string that interpolates it or for the length
   a caller measures. */
static const char* program_wide_text(const blaze_u256* value) {
  char text[80];
  const size_t written = ${RUNTIME_NAME}_u256_format(value, 10, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* The same number in a radix the source names, which is what x.toString(16)
   and x.toString(2) are: sixteen is the hexadecimal form and two the binary
   one. The buffer holds every bit a wide number has, since base two writes
   one character for each of them. */
static const char* program_wide_radix_text(const blaze_u256* value, unsigned base) {
  char text[512];
  const size_t written = ${RUNTIME_NAME}_u256_format(value, base, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* The signed wide number in the radix, with the leading minus a negative value
   carries rather than the two's complement limbs. */
static const char* program_signed_wide_radix_text(const blaze_i256* value, unsigned base) {
  char text[512];
  const size_t written = ${RUNTIME_NAME}_format_i256_radix(value, base, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* A double in the radix the source names. The value is exact in a power of
   two, so the writing is the bits it has, sign and point included. */
static const char* program_number_radix(double value, unsigned base) {
  char text[1200];
  const size_t written = ${RUNTIME_NAME}_format_number_radix(value, base, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* A number written at a fixed number of digits after the point, which is what
   x.toFixed(d) is: the same digits every time, rounded at the last of them,
   and never the exponent form the shortest writing falls back on.

   The runtime writes it rather than this driver repeating it, because the two
   have to agree exactly and one of them is the machine backend's: the C
   library this would otherwise call breaks a tie to even, and the language
   writes one away from zero, so (2.5).toFixed(0) is 3 here and 2 there until
   both ask the same function. */
static const char* program_number_fixed(double value, int digits) {
  char text[512];
  const size_t written = ${RUNTIME_NAME}_format_number_fixed(value, digits, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* A number written at a count of significant digits, which is what
   x.toPrecision(p) is: p digits from the first one that is not zero, in full
   unless the decimal exponent is below -6 or at least p.

   The runtime writes it for the same reason the fixed form is written there:
   the host and a compiled function have to answer the same text. */
static const char* program_number_precision(double value, int digits) {
  char text[512];
  const size_t written = ${RUNTIME_NAME}_format_number_precision(value, digits, (unsigned char*)text, sizeof text);
  return program_string(text, written);
}

/* A whole number written out, without the locale-aware formatting snprintf
   does for it. A double holds every i64 only up to 2^53, so a 64 bit integer is
   written by dividing by ten rather than by handing it to a printf. */
static const char* program_integer_text(long long value) {
  char text[24];
  char digits[24];
  int count = 0;
  unsigned long long magnitude = value < 0
    ? 0ULL - (unsigned long long)value
    : (unsigned long long)value;
  do {
    digits[count++] = (char)('0' + (int)(magnitude % 10));
    magnitude /= 10;
  } while (magnitude > 0);
  int used = 0;
  if (value < 0) text[used++] = '-';
  while (count > 0) text[used++] = digits[--count];
  text[used] = '\\0';
  return program_string(text, (size_t)used);
}

/* The language carries a NaN through, so a value that is not a number is
   answered with, and a tie is answered by the sign of the zero it is: a
   maximum is +0 and a minimum is -0 however the two zeros were written, which
   is the one thing fmax and fmin do not do. */
static double program_max(double left, double right) {
  if (isnan(left) || isnan(right)) return left + right;
  if (left > right) return left;
  if (right > left) return right;
  return left == 0.0 && (signbit(left) || signbit(right)) ? 0.0 : left;
}

static double program_min(double left, double right) {
  if (isnan(left) || isnan(right)) return left + right;
  if (left < right) return left;
  if (right < left) return right;
  return left == 0.0 && (signbit(left) || signbit(right)) ? -0.0 : left;
}

/* A half is rounded up, as the language rounds it, and a value that rounds to
   zero from below keeps its sign, which is what the source prints. */
static double program_round(double value) {
  const double rounded = floor(value + 0.5);
  return rounded == 0.0 && value < 0.0 ? -0.0 : rounded;
}

static const char* program_unsigned_text(unsigned long long value) {
  char text[24];
  char digits[24];
  int count = 0;
  do {
    digits[count++] = (char)('0' + (int)(value % 10));
    value /= 10;
  } while (value > 0);
  int used = 0;
  while (count > 0) text[used++] = digits[--count];
  text[used] = '\\0';
  return program_string(text, (size_t)used);
}
`;

const DRIVER_PRELUDE = `/* Generated by the blaze compiler from a program. Do not edit. */
#include <ctype.h>
#include <stdbool.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>

#include "${RUNTIME_NAME}.h"

/* One command line argument as the number the source reads it as. The source
   reads an argument the way the language reads a string as a number: the
   spaces around it are not part of it, a base written before the digits is
   read in that base, and an argument that is not a number at all is NaN
   rather than a zero the source never wrote. */
static double program_number_of(const char* text) {
  const char* start = text;
  while (isspace((unsigned char)*start)) start += 1;
  const char* end = start + strlen(start);
  while (end > start && isspace((unsigned char)end[-1])) end -= 1;
  if (end == start) return 0.0;

  /* A base written before the digits is read in that base, one digit at a
     time, rather than left to whatever the C library makes of it: 0b101 is
     five, 0o17 is fifteen, and a prefix with no digits behind it is not a
     number. A base is never written behind a sign, so the base is looked for
     before one is taken off, and a signed argument that is based is not a
     number at all. */
  int base = 0;
  if (end - start > 2 && start[0] == '0') {
    if (start[1] == 'x' || start[1] == 'X') base = 16;
    else if (start[1] == 'o' || start[1] == 'O') base = 8;
    else if (start[1] == 'b' || start[1] == 'B') base = 2;
  }
  if (base != 0) {
    double value = 0.0;
    for (const char* digit = start + 2; digit < end; digit += 1) {
      const int letter = (unsigned char)*digit;
      const int place = letter >= '0' && letter <= '9' ? letter - '0'
        : letter >= 'a' && letter <= 'z' ? letter - 'a' + 10
        : letter >= 'A' && letter <= 'Z' ? letter - 'A' + 10
        : -1;
      if (place < 0 || place >= base) return NAN;
      value = value * (double)base + (double)place;
    }
    return value;
  }

  /* What is left is a decimal, which is the one form a sign is written in front
     of, and the one word a decimal may spell. */
  bool negative = false;
  const char* digits = start;
  if (*digits == '+' || *digits == '-') {
    negative = *digits == '-';
    digits += 1;
  }
  if (digits == end) return NAN;
  if (end - digits == 8 && memcmp(digits, "Infinity", 8) == 0) return negative ? -INFINITY : INFINITY;

  /* strtod also reads inf, nan and a base before the digits, none of which the
     language reads as a number, so an argument it would answer that the source
     would not is NaN rather than handed to it. */
  if (*digits != '.' && (*digits < '0' || *digits > '9')) return NAN;
  if (*digits == '0' && digits + 1 < end && strchr("xXoObB", digits[1]) != NULL) return NAN;
  char* stop = NULL;
  const double value = strtod(digits, &stop);
  if (stop != end) return NAN;
  return negative ? -value : value;
}

static void program_fail(const char* message) {
  fprintf(stderr, "program: %s\\n", message);
  exit(2);
}

${DRIVER_HELPERS}`;

/**
 * The names C reserves, the names the headers the driver includes define, and
 * the names the driver itself holds. The driver declares a source name under
 * a C name of its own, and one that has already been taken is a diagnostic
 * the C compiler raises. The helper names are taken from the driver as it is
 * written, so adding one cannot leave the list behind.
 */
const RESERVED: Record<string, true> = {
  ...C_KEYWORDS,
  ...cHeaderNames(),
  // The entry point the driver is, and the names in its scope.
  main: true,
  argc: true,
  argv: true,
  arguments: true,
  ...Object.fromEntries(
    [...`${DRIVER_PRELUDE}`.matchAll(/program_[a-z0-9_]+/g)].map((match) => [match[0], true as const]),
  ),
  // The names the driver's own statement expressions bind. They are written
  // down here rather than counted from the source, and a program is free to
  // call a variable either of them: the `blaze_truth` in a float condition
  // shadows a source `blaze_truth` inside the condition, and the source then
  // reads the uninitialised temporary instead of its own value.
  blaze_truth: true,
  blaze_dynamic_null: true,
  // An object built as a value is named `blaze_object_1` and up, so the whole
  // family is kept rather than the two the first builds happen to use.
  ...Object.fromEntries(
    [...Array(64).keys()].map((index) => [`blaze_object_${index + 1}`, true as const]),
  ),
  // Every entry point of the runtime the driver links against.
  ...RUNTIME_SYMBOLS,
};

/**
 * The C a value is declared as. A string is a C string, and a value of no
 * type is one too: the contract type language has no string type of its own.
 */
function declaredType(type: SemanticType | null): string {
  if (type === null || isTextType(type)) return "const char*";
  return cDeclarationType(type);
}

function driverError(message: string, detail?: string): CompilerError {
  return new CompilerError("LinkError", "link", message, detail, "", "", "");
}

/**
 * The text of a value that is written out in full, or null when it is built
 * at run time.
 *
 * A string the program wrote out is a string it knows before it runs, so the
 * driver may write it out as a literal rather than build it.
 */
function writtenTextOf(value: SemanticValue): string | null {
  if (String(fieldOf(value,"k")) !== "text") return null;
  let text = "";
  for (const part of fieldOf(value,"parts") as { k?: string; text?: string }[]) {
    if (String(fieldOf(part,"k")) !== "text") return null;
    text += String(fieldOf(part,"text"));
  }
  return text;
}

/** One NUL-terminated piece of a runtime layout descriptor. */
function descriptorPart(text: string): string {
  const literal = cStringLiteral(text);
  return `${literal.slice(0, -1)}\\0"`;
}


/* The kernel each operation over a wide number is one call of, by the name the
   runtime gives it. The kernel carries four limbs and answers addition,
   subtraction, a product, a quotient and a remainder, the shifts and the bitwise
   operators, and the driver says so rather than writing a C operator the
   compiler would reject. */
const WIDE_KERNELS: Record<string, string> = {
  add: "add",
  sub: "sub",
  mul: "mul",
  div: "div",
  mod: "mod",
  shl: "shl",
  shr: "shr",
  and: "and",
  or: "or",
  xor: "xor",
};

/** The C driver of one program. */
/**
 * The host services the compiler's adapter asks for, as the call each one is.
 *
 * The driver writes a Nim host program, and the entries are the runtime's own:
 * a name the frontend writes is the entry it lowers to, with the flag a write
 * takes beside the two texts it is handed.
 */
/**
 * The host services the compiler's adapter asks for, as the call each one is.
 *
 * The driver writes a Nim host program, and the entries are the runtime's own:
 * a name the frontend writes is the entry it lowers to, with the flag a write
 * takes beside the two texts it is handed.
 *
 * A function rather than a table of arrows: a compiled function owns no module
 * object, and a table of closures read by name is one it cannot carry.
 */
function hostCall(name: string, argument: (index: number) => string): string | null {
  if (name === "fs.readFileSync") return `${RUNTIME_NAME}_file_read(${argument(0)}, ${argument(1)})`;
  if (name === "fs.writeFileSync") return `${RUNTIME_NAME}_file_write(${argument(0)}, ${argument(1)}, 0.0)`;
  if (name === "fs.appendFileSync") return `${RUNTIME_NAME}_file_write(${argument(0)}, ${argument(1)}, 1.0)`;
  if (name === "fs.existsSync") return `${RUNTIME_NAME}_file_exists(${argument(0)})`;
  if (name === "fs.fileSizeSync") return `${RUNTIME_NAME}_file_size(${argument(0)})`;
  if (name === "fs.fileKindSync") return `${RUNTIME_NAME}_file_kind(${argument(0)})`;
  if (name === "fs.mkdirSync") return `${RUNTIME_NAME}_dir_make(${argument(0)}, ${argument(1)})`;
  if (name === "fs.rmSync") return `${RUNTIME_NAME}_file_remove(${argument(0)}, ${argument(1)})`;
  if (name === "fs.renameSync") return `${RUNTIME_NAME}_file_rename(${argument(0)}, ${argument(1)})`;
  if (name === "fs.copyFileSync") return `${RUNTIME_NAME}_file_copy(${argument(0)}, ${argument(1)})`;
  if (name === "fs.dirCountSync") return `${RUNTIME_NAME}_dir_count(${argument(0)})`;
  if (name === "fs.dirNameSync") return `${RUNTIME_NAME}_dir_name(${argument(0)}, ${argument(1)})`;
  if (name === "fs.dirIsDirSync") return `${RUNTIME_NAME}_dir_is_dir(${argument(0)}, ${argument(1)})`;
  if (name === "process.cwd") return `${RUNTIME_NAME}_current_dir()`;
  if (name === "process.pid") return `${RUNTIME_NAME}_process_id()`;
  if (name === "os.tmpdir") return `${RUNTIME_NAME}_temp_dir()`;
  if (name === "os.platform") return `${RUNTIME_NAME}_host_platform()`;
  if (name === "os.arch") return `${RUNTIME_NAME}_host_arch()`;
  if (name === "crypto.randomUUID") return `${RUNTIME_NAME}_random_uuid()`;
  if (name === "fs.fsyncPath") return `${RUNTIME_NAME}_file_sync(${argument(0)})`;
  if (name === "timers.sleepMs") return `(${RUNTIME_NAME}_sleep_ms(${argument(0)}), 1.0)`;
  if (name === "exec.new") return `${RUNTIME_NAME}_command_new()`;
  if (name === "exec.arg") return `${RUNTIME_NAME}_command_arg(${argument(0)}, ${argument(1)})`;
  if (name === "exec.cwd") return `${RUNTIME_NAME}_command_cwd(${argument(0)}, ${argument(1)})`;
  if (name === "exec.env") return `${RUNTIME_NAME}_command_env(${argument(0)}, ${argument(1)}, ${argument(2)})`;
  if (name === "exec.input") return `${RUNTIME_NAME}_command_input(${argument(0)}, ${argument(1)})`;
  if (name === "exec.run") return `${RUNTIME_NAME}_command_run(${argument(0)}, ${argument(1)})`;
  if (name === "exec.signal") return `${RUNTIME_NAME}_command_signal(${argument(0)})`;
  if (name === "exec.errno") return `${RUNTIME_NAME}_command_errno(${argument(0)})`;
  if (name === "exec.timedOut") return `${RUNTIME_NAME}_command_timed_out(${argument(0)})`;
  if (name === "exec.stdout") return `${RUNTIME_NAME}_command_stdout(${argument(0)})`;
  if (name === "exec.stderr") return `${RUNTIME_NAME}_command_stderr(${argument(0)})`;
  if (name === "exec.free") return `(${RUNTIME_NAME}_command_free(${argument(0)}), 1.0)`;
  if (name === "env.count") return `${RUNTIME_NAME}_env_count()`;
  if (name === "env.at") return `${RUNTIME_NAME}_env_at(${argument(0)})`;
  if (name === "os.cpuCount") return `${RUNTIME_NAME}_cpu_count()`;
  return null;
}

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

/** One field of a value that states a list. */
function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value as unknown[] : [];
}

class CDriver implements ProgramTarget {
  /** The objects built so far, so each one built as a value is named apart. */
  private builds = 0;
  /** True when the program uses the HTTP runtime, so the driver includes its header. */
  private readonly includeHttpHeader: boolean;
  /** True when the program uses SQLite, so the driver includes its header. */
  private readonly includeSqliteHeader: boolean;
  /** True when the program uses Triton, so the driver includes its header. */
  private readonly includeTritonHeader: boolean = false;
  /**
   * The backend the functions of the program were lowered by.
   *
   * A handler the runtime calls is handed the request and the response as two
   * addresses, and a function of the program is handed them the way the
   * backend that compiled it carries a reference: as the address itself, or as
   * the double a program holds one in. The bridge between the two is written
   * here, and which of the two it is depends on this.
   */
  private readonly lowering: BackendKind;
  /**
   * The symbols of the functions the program declares for itself. They are
   * written as functions of the driver's own file, so a name the source gave
   * one of them is a name nothing else in the program can hold: a program may
   * call a function `send`, and the C library has one of that name.
   */
  private own = new Set<string>();
  /**
   * The symbols of the functions the program declares for itself that this file
   * does not write down: they were lowered by the machine backend into objects
   * the driver links beside itself, so what this file writes of them is the
   * declaration the linker needs and nothing else.
   */
  private loweredElsewhere: ReadonlySet<string>;
  /**
   * The symbols of the bodies this file does define and an object of the
   * program calls. A call from another object resolves only to a definition
   * the linker can see, so a body among these is written out with external
   * linkage: it is `static` in the source program's sense, but the file it
   * lives in is not the only file of the program.
   */
  private readonly sharedWithObjects: ReadonlySet<string>;
  /** The layouts the program builds, used to describe records for the runtime. */
  private objects: SemanticProgram["objects"] = {};
  /** The style a value is written as text in, which is the language's. */
  private readonly style: TextStyle;

  constructor(
    includeHttpHeader: boolean = false,
    lowering: BackendKind = "c",
    includeSqliteHeader: boolean = false,
    style: TextStyle = "javascript",
    loweredElsewhere: ReadonlySet<string> = new Set(),
    sharedWithObjects: ReadonlySet<string> = new Set(),
  ) {
    this.includeHttpHeader = includeHttpHeader;
    this.lowering = lowering;
    this.includeSqliteHeader = includeSqliteHeader;
    this.loweredElsewhere = loweredElsewhere;
    this.sharedWithObjects = sharedWithObjects;
    this.style = style;
  }
  prelude(program: SemanticProgram): string {
    this.objects = fieldOf(program,"objects") as SemanticProgram["objects"];
    const objects = cObjectDeclarations(this.objects);
    // The functions the program declares for itself are written out in this
    // file, so they are not declared here: what is declared is what the program
    // calls of the objects the build linked beside it.
    const bodies = fieldOf(program,"bodies") as { symbol: string; name: string; params: unknown[]; returns: unknown }[];
    const symbols: string[] = [];
    for (const body of bodies) symbols.push(String(fieldOf(body,"symbol")));
    this.own = new Set(symbols);
    const functions = fieldOf(program,"functions") as { symbol: string }[];
    const own = this.own;
    const declarations = functions
      .filter((signature) => !own.has(String(fieldOf(signature,"symbol"))))
      .map((signature) => this.declaration(signature as never))
      .join("\n");
    // A body the machine backend lowered is linked beside this file, so what
    // the driver holds of it is the declaration a call needs: the lowering
    // that wrote the object took its signature from the IR, and the call the
    // driver makes is the one the convention answers.
    const loweredElsewhere = this.loweredElsewhere;
    const lowered = bodies
      .filter((body) => loweredElsewhere.has(String(fieldOf(body,"symbol"))))
      .map((body) => {
        const params: { name: string; type: string }[] = [];
        for (const param of fieldOf(body,"params") as { name: string }[]) {
          params.push({ name: String(fieldOf(param,"name")), type: contractText(slotType(param as never)) });
        }
        return this.declaration({
          name: String(fieldOf(body,"name")),
          symbol: String(fieldOf(body,"symbol")),
          params,
          returns: contractText(fieldOf(body,"returns") as never),
        });
      })
      .join("\n");
    const httpHeader = this.includeHttpHeader ? '#include "blaze_http.h"\n' : "";
    const httpDefault = this.includeHttpHeader ? "extern void blaze_http_default_handler(void *, void *);\nextern void blaze_http_server_start_background(void *);\nextern void *blaze_http_server_held(void);\nextern void blaze_http_server_join(void);\n" : "";
    const sqliteHeader = this.includeSqliteHeader ? '#include "blaze_sqlite.h"\n' : "";
    const tritonHeader = this.includeTritonHeader ? '#include "blaze_triton.h"\nstatic double blaze_triton_block_index = 0.0;\n' : "";
    const bridges = this.bridges(program);
    return `${DRIVER_PRELUDE}
${httpHeader}${httpDefault}${sqliteHeader}${tritonHeader}${objects === "" ? "" : `${objects}\n`}${declarations}${lowered === "" ? "" : `\n${lowered}`}${bridges === "" ? "" : `\n${bridges}`}`;
  }

  /**
   * The bridge between the runtime and a handler the program registered.
   *
   * The runtime calls a handler with the request and the response and nothing
   * else, and a handler of another file of the program is compiled on its own:
   * the driver links it and hands the runtime its address. The two are
   * written in different ways, so the bridge is written here: it takes the
   * two addresses the runtime has and hands them over the way the backend
   * that compiled the handler carries a reference.
   */
  private bridges(program: SemanticProgram): string {
    const writtenHandlers = fieldOf(program,"httpHandlers");
    const handlers: string[] = Array.isArray(writtenHandlers) ? writtenHandlers as string[] : [];
    if (handlers.length === 0) return "";
    const lines: string[] = [];
    for (const symbol of handlers) {
      const functions = fieldOf(program,"functions") as { symbol: string; params: { name: string; type: string }[] }[];
      const signature = functions.find((one) => String(fieldOf(one,"symbol")) === symbol);
      if (signature === undefined) continue;
      if ((fieldOf(signature,"params") as unknown[]).length !== 2) {
        throw driverError(
          `${symbol} is registered as an HTTP handler`,
          `a handler is called with the request and the response, and ${symbol} takes ${(fieldOf(signature,"params") as unknown[]).length} argument(s)`,
        );
      }
      for (const param of fieldOf(signature,"params") as { name: string; type: string }[]) {
        const type = parseType(String(fieldOf(param,"type")));
        if (String(fieldOf(type,"kind")) !== "ref") {
          throw driverError(
            `${symbol} is registered as an HTTP handler`,
            `a handler is given the request and the response as references, and ${String(fieldOf(param,"name"))} is a ${typeToString(type)}`,
          );
        }
      }
      const name = this.bridgeName(symbol);
      // A reference is the address itself in the machine backend, and the
      // double a program holds one in in the C backend.
      // The adapter hands raw request and response pointers; a C handler takes
      // them as the bits of a double. They are not runtime blocks, so wrapping
      // them as values asked the registry for a header they do not have.
      const request = this.lowering === "machine" ? "request" : "(double)(uintptr_t)request";
      const response = this.lowering === "machine" ? "response" : "(double)(uintptr_t)response";
      lines.push(
        `/* The bridge between the runtime and ${symbol}, which is called with the request and the response. */`,
        `static void ${name}(void *request, void *response) {`,
        `  ${cSymbolName(symbol)}(${request}, ${response});`,
        `}`,
        "",
      );
    }
    return lines.join("\n");
  }

  /** The name the bridge to a handler of another file is written under. */
  private bridgeName(symbol: string): string {
    return `blaze_http_bridge_${cSymbolName(symbol)}`;
  }

  /** A function a program calls, declared as the driver links it. */
  private declaration(signature: FunctionSignature): string {
    // Every function the program was built from is declared here, because the
    // body being written calls some of them and a declaration costs nothing for
    // the ones it does not. A function that hands back a buffer is one of those:
    // the declaration is the same, and what a program cannot do is carry the
    // length of the array it answers, which is refused where such a call is
    // written rather than where every call of every function is declared.
    const returns = parseType(String(fieldOf(signature,"returns")));
    // The machine backend hands every reference back in a register as the
    // pointer it is; the C backend hands an unshaped one back as a double.
    const dynamicReturn = String(fieldOf(returns,"kind")) === "ref" && fieldOf(returns,"of") === null && fieldOf(returns,"name") === undefined;
    const returnType = this.lowering === "machine" && String(fieldOf(returns,"kind")) === "ref" && !dynamicReturn ? "void*" : cDeclarationType(returns);
    // A parameter name is source text that has to survive being a C
    // identifier, and a program is free to call a parameter `double`. An
    // extern declaration only needs the names to be well formed, so they are
    // escaped the same way every other name the driver writes is.
    // The driver calls functions the compiler already built; their parameter
    // types are fixed by those builds, and an `any` parameter may be carried as
    // either a double or a pointer depending on how the body reads it. An
    // empty parameter list leaves the call to the definition, so the link does
    // not depend on a type the driver has to guess.
    return `extern ${returnType} ${cSymbolName(String(fieldOf(signature,"symbol")))}();`;
  }

  openFunction(signature: FunctionSignature, parameters: { name: string; type: string }[]): string[] {
    // A function the program declares is a C function of its own: it is called
    // by name from the body that runs and from the other functions, and what it
    // hands back is what its own body settled.
    //
    // A function the program declares for itself is a function of this file and
    // of no other: the name the source gave it is a name nothing else in the
    // program holds, so a program may call a function `send` and the C library
    // may have one of that name.
    const returns = cDeclarationType(parseType(String(fieldOf(signature,"returns"))));
    const given = parameters
      .map((param) => {
        // A string the program passes by value is a C string, and a string it
        // writes through is the cell that holds it.
        const paramType = String(fieldOf(param,"type"));
        const paramName = String(fieldOf(param,"name"));
        if (paramType === "boxedtext") return `char ** ${paramName}`;
        if (paramType === "text") return `const char * ${paramName}`;
        return `${cDeclarationType(parseType(paramType))} ${paramName}`;
      })
      .join(", ");
    const own = this.own.has(String(fieldOf(signature,"symbol"))) && !this.sharedWithObjects.has(String(fieldOf(signature,"symbol"))) ? "static " : "";
    return [`${own}${returns} ${cSymbolName(String(fieldOf(signature,"symbol")))}(${given || "void"}) {`];
  }

  closeFunction(releases: readonly string[], returned: boolean): string[] {
    // What the body allocated is freed before it returns, in the reverse of the
    // order the body took it. A body that returns a value has already written
    // its `return`, and the releases that follow it would be dead code — the
    // returned value is owned by the caller, and any other local reference was
    // released when it was last reassigned. A body that falls off the end
    // releases what it holds and then returns nothing.
    return returned
      ? ["}", ""]
      : [...releases, "return;", "}", ""];
  }

  returnValue(value: string): string {
    return `return ${value};`;
  }

  returnNothing(): string {
    return "return;";
  }

  openProgram(): string[] {
    return [
      "",
      "int main(int argc, char** argv) {",
      "  /* The driver is the host program: the runtime lives for the whole run. */",
      `  ${RUNTIME_NAME}_initialize();`,
      "  /* The program is given the arguments it was started with, as the numbers",
      "     the source reads them as: an argument that is not a number is NaN. */",
      "  double arguments[argc > 1 ? argc - 1 : 1];",
      "  for (int index = 1; index < argc; index += 1) arguments[index - 1] = program_number_of(argv[index]);",
      `  ${RUNTIME_NAME}_arguments_set(arguments, (size_t)(argc > 1 ? argc - 1 : 0));`,
      `  ${RUNTIME_NAME}_host_arguments_set((const char*)(argv + 1), (size_t)(argc > 1 ? argc - 1 : 0));`,
    ];
  }

  closeProgram(releases: readonly string[]): string[] {
    // The status is the program's own: `process.exitCode` written by the
    // source is the status the command leaves with.
    return [...releases, `${RUNTIME_NAME}_finalize();`, `return (int)${RUNTIME_NAME}_exit_code();`, "}"];
  }

  epilogue(): string[] {
    return [];
  }

  type(type: SemanticType): string {
    return declaredType(type);
  }

  cast(type: SemanticType, expression: string): string {
    return `(${declaredType(type)})(${expression})`;
  }

  asLength(expression: string, type: SemanticType): string {
    // The value is bound because it is read twice and a value the IR calls is a
    // call: `blaze_rt_argv(0)` allocates what the argument was and reads it a
    // second time out of nothing. A NaN is no count and is zero, which is what
    // the language reads a length that is not a number as. The conversion is at
    // the width the IR reads the value at, so a `u32` truncates at thirty-two
    // bits rather than counting in sixty-four and being narrowed afterwards.
    return `({ double program_count = (${expression}); (${declaredType(type)})(program_count != program_count ? 0.0 : program_count); })`;
  }

  literal(text: string, type: string): string {
    return cLiteral(text, type);
  }

  declare(name: string, type: SemanticType | null, value: string): string {
    return `${declaredType(type)} ${name} = ${value};`;
  }

  allocate(name: string, element: SemanticType, length: number, values: string[]): string[] {
    const written = declaredType(element);
    // array_new lays down a managed array header even for no elements, so an
    // empty list has a live pointer, a zero length, and a registry kind the JSON
    // writer can recognize.
    // The block is cleared, and the program may read past what it filled: a
    // `while (a[i])` loop over a typed array runs until the read comes back
    // false, and a cleared block is what makes that read false rather than
    // whatever the allocator handed back. The source language gives the same
    // answer because a read past a typed array is undefined and the language
    // answers it as nothing, and a zeroed block is the one way to agree with
    // that without a bounds check the IR holds no length to write.
    return [
      `const size_t ${name}_length = ${length};`,
      `${written}* ${name} = (${written}*)${RUNTIME_NAME}_array_new(${length}, sizeof(${written}));`,
      `if (${name} == NULL) program_fail("out of memory");`,
      ...values.map((text, index) => `${name}[${index}] = ${text};`),
    ];
  }

  sized(name: string, element: SemanticType, count: string): string[] {
    // A block of a count the program settled on when it ran. The count is read
    // as a length and the block is cleared, so a read of an element the program
    // never wrote is the zero the language answers it with. A block of no
    // elements asks for no payload, so the header records no element's worth
    // and a length read from it is zero.
    const written = declaredType(element);
    return [
      `const size_t ${name}_length = (size_t)(${count});`,
      `${written}* ${name} = (${written}*)${RUNTIME_NAME}_array_new(${name}_length, sizeof(${written}));`,
      `if (${name} == NULL) program_fail("out of memory");`,
    ];
  }

  view(name: string, element: SemanticType, base: string, offset: string, count: string): string[] {
    // A window of a block the program laid out: the same bytes read as the
    // element of the view, from the byte offset the view starts at. The block
    // is not freed here: it belongs to the name the program gave it, which was
    // declared before this one, and what a block frees is freed after every
    // window taken of it.
    const written = declaredType(element);
    return [
      `const size_t ${name}_length = (size_t)(${count});`,
      `${written}* ${name} = (${written}*)((unsigned char*)(${base}) + (size_t)(${offset}));`,
      // A window borrows its bytes, but JSON counts the elements the view
      // reaches rather than the whole block behind it.
      `${RUNTIME_NAME}_array_view(${name}, ${name}_length * sizeof(${written}));`,
    ];
  }

  fill(name: string, index: string, element: SemanticType, value: string): string[] {
    const written = declaredType(element);
    return [`for (size_t ${index} = 0; ${index} < ${name}_length; ${index} += 1) ${name}[${index}] = (${written})(${value});`];
  }

  alias(name: string, element: SemanticType, source: string, length: string): string[] {
    const written = declaredType(element);
    return [`const size_t ${name}_length = ${length};`, `${written}* ${name} = ${source};`];
  }

  sequence(name: string, element: SemanticType, pointer: string): string[] {
    // A list a call answered: the block is the one the call handed back, and
    // the length is the one its header carries — the call states a pointer and
    // no count, and a module function lays its answer down at the bytes its
    // header measures.
    const written = declaredType(element);
    return [
      `${written}* ${name} = (${written}*)(${pointer});`,
      `const size_t ${name}_length = (size_t)(${RUNTIME_NAME}_object_size(${name}) / sizeof(${written}));`,
    ];
  }

  sequenceLength(pointer: string, element: SemanticType): string {
    const written = declaredType(element);
    return `(size_t)(${RUNTIME_NAME}_object_size(${pointer}) / sizeof(${written}))`;
  }

  element(buffer: string, index: string): string {
    return `${buffer}[${index}]`;
  }

  assign(name: string, operator: string, value: string, type: SemanticType | null): string {
    // A string grows: `+=` is a new value rather than an addition in place.
    if ((type === null || isTextType(type)) && operator === "+=") return `${name} = program_concat(${name}, ${value});`;
    // C has no `**=`: a power is libm's `pow`. And no `>>>=`: the unsigned
    // right shift is `>>=` over an unsigned type, which is what the binary
    // form already lowers to.
    if (operator === "**=") return `${name} = pow(${name}, ${value});`;
    if (operator === ">>>=") return `${name} >>= ${value};`;
    // A plain assignment over a reference releases the value the name held
    // before the new one takes its place, so the old object is not leaked.
    // The new value is computed first (it may read the name), then the name is
    // overwritten, then the old object is released. A self-assignment (`x = x`)
    // releases nothing: the name keeps the same object.
    if (operator === "=" && type !== null && isReference(type) && name !== value) {
      // A value the runtime holds (`ref<any>`) is a handle rather than an
      // object the program laid out: nothing releases it, and a promise is a
      // handle the runtime owns for the life of the run.
      if (String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) return `${name} = ${value};`;
      const old = `blaze_old_${this.builds += 1}`;
      return `{ void* ${old} = ${name}; ${name} = ${value}; ${RUNTIME_NAME}_release(${old}); }`;
    }
    return `${name} ${operator} ${value};`;
  }

  elementAssign(buffer: string, index: string, operator: string, value: string): string {
    if (operator === "**=") return `{ double blaze_pow = ${buffer}[${index}]; ${buffer}[${index}] = pow(blaze_pow, ${value}); }`;
    if (operator === ">>>=") return `${buffer}[${index}] >>= ${value};`;
    return `${buffer}[${index}] ${operator} ${value};`;
  }

  update(name: string, operator: string, prefix: boolean): string {
    return `${prefix ? operator : ""}${name}${prefix ? "" : operator};`;
  }

  release(name: string): string {
    return `${RUNTIME_NAME}_release(${name});`;
  }

  retain(value: string): string {
    return `${RUNTIME_NAME}_retain(${value});`;
  }

  field(object: string, layout: string, field: string): string {
    if (layout === "JSON") {
      // A field of a dynamic object is a value the runtime holds, and the IR
      // reads it as the number it is: the runtime answers the handle of the
      // value, and the handle is a small number of its own.
      return `${RUNTIME_NAME}_to_number(${RUNTIME_NAME}_json_get(${object}, "${field}"))`;
    }
    // A reference is held as a pointer, and a pointer has no fields, so the
    // layout the access names is what the field is read through. The member is
    // spelled the way `cObjectDeclarations` declared it, because a field the
    // source called `long` is declared as `long_` and reading it as `long` is
    // C the compiler refuses.
    return `((struct ${layout}*)${object})->${cMemberName(field)}`;
  }

  assignField(object: string, layout: string, field: string, value: string): string {
    return `((struct ${layout}*)${object})->${cMemberName(field)} = ${value};`;
  }

  buildObject(layout: string, fields: { field: string; name?: string; value: string }[]): string {
    // An object is one value the program holds, so it is allocated and filled
    // where it is written, and a value may not be a statement. C has no way to
    // bind a temporary inside an expression, so this is a statement
    // expression: a GNU extension, which this driver needs because it builds
    // with gcc, and the only form that keeps the object inside the arm of a
    // conditional it was written in. A backend that must speak standard C
    // instead writes the arms of such a conditional as control flow and joins
    // them on a name, which is the same program with more lines.
    const name = `blaze_object_${(this.builds += 1)}`;
    const layoutEntry = this.objects[layout];
    const layoutFields = layoutEntry === undefined
      ? []
      : fieldOf(layoutEntry, "fields") as { name: string; type: string; offset: number }[];
    const written = fields.map((one: { field: string; name?: string; value: string }) => {
      const sourceName = String(fieldOf(one, "name") ?? fieldOf(one, "field"));
      const found = layoutFields.find((field) => String(fieldOf(field, "name")) === sourceName);
      // An unshaped reference field is a double handle in C. A raw NULL is a
      // pointer and neither fits that field nor names the runtime's null box.
      const value = found !== undefined && String(fieldOf(found, "type")) === "ref<any>" && fieldOf(one, "value") === "NULL"
        ? `${RUNTIME_NAME}_box_null()`
        : fieldOf(one, "value");
      return `((struct ${layout}*)${name})->${cMemberName(String(fieldOf(one,"field")))} = ${value};`;
    });
    // The runtime walks this descriptor when it serializes the record. Describe
    // only fields the literal actually wrote, in literal (source) order: an
    // optional field stays absent, and key order does not become layout order.
    let describe = "";
    if (layoutEntry !== undefined) {
      const parts: string[] = [];
      for (const one of fields) {
        const sourceName = String(fieldOf(one, "name") ?? fieldOf(one, "field"));
        const found = layoutFields.find((field) => String(fieldOf(field, "name")) === sourceName);
        if (found === undefined) {
          throw driverError(`the object layout ${layout} does not hold the field ${sourceName}`);
        }
        parts.push(descriptorPart(sourceName), descriptorPart(String(fieldOf(found, "offset"))), descriptorPart(String(fieldOf(found, "type"))));
      }
      parts.push(descriptorPart(""));
      describe = ` ${RUNTIME_NAME}_object_describe(${name}, ${parts.join(" ")});`;
    }
    return `({ struct ${layout}* ${name} = (struct ${layout}*)${RUNTIME_NAME}_object_new(sizeof(struct ${layout}), _Alignof(struct ${layout}));${describe} ${written.join(" ")} ${name}; })`;
  }

  raise(message: string): string {
    return `${RUNTIME_NAME}_raise(${message});`;
  }

  condition(expression: string, kind: ValueKind, type: SemanticType | null): string {
    // A string holds when it has text in it, and an object holds when it is
    // there at all: an empty string is false, as it is in the language.
    if (kind === "text") return `(${expression})[0] != '\\0'`;
    if (kind === "reference") {
      if (type !== null && String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) {
        return `((${expression}) == (${expression}) && (${expression}) != 0)`;
      }
      return `(${expression}) != NULL`;
    }
    if (kind === "boolean") return `(${expression})`;
    // A value that is not a number holds nothing, and `NaN != 0` is true in C,
    // so the test asks for a number that is a number. The value is bound
    // because it is read twice and a value the IR calls is a call.
    if (isFloat(type)) {
      return `({ double blaze_truth = (${expression}); blaze_truth == blaze_truth && blaze_truth != 0; })`;
    }
    return `(${expression}) != 0`;
  }

  openBlock(): string {
    return "{";
  }

  closeBody(): string {
    return "}";
  }

  emptyBody(): null {
    return null;
  }

  openIf(condition: string): string {
    return `if (${condition}) {`;
  }

  // The walk closes the arm's body before it asks for the else header, so
  // this opens the else body rather than closing the arm a second time.
  openElse(): string {
    return "else {";
  }

  openWhile(condition: string): string {
    return `while (${condition}) {`;
  }

  openDo(_condition: string): string[] {
    return ["do {"];
  }

  closeDo(condition: string): string[] {
    return [`} while (${condition});`];
  }

  openFor(
    variable: string,
    type: SemanticType,
    from: string,
    to: string,
    inclusive: boolean,
    down: boolean,
    step: string | null,
  ): string[] {
    const bound = down ? (inclusive ? ">=" : ">") : inclusive ? "<=" : "<";
    const move = step === null ? `${variable}${down ? "--" : "++"}` : `${variable} += ${step}`;
    return [`for (${declaredType(type)} ${variable} = ${from}; ${variable} ${bound} ${to}; ${move}) {`];
  }

  openForOf(index: string, variable: string, type: SemanticType, buffer: string, length: string): string[] {
    return [
      `for (size_t ${index} = 0; ${index} < (${length}); ${index} += 1) {`,
      `  const ${declaredType(type)} ${variable} = ${buffer}[${index}];`,
    ];
  }

  /**
   * A loop the compiler proved has turns that do not depend on each other is
   * handed to OpenMP. Everything the body reads and does not write is shared
   * and read-only by that proof, and the index the turns run on is private to
   * whichever turn is running it, which is what the pragma says.
   *
   * An accumulator the turns combine is named on the pragma as well, and that
   * is what the clause is for: without it every turn writes the one accumulator
   * the turns share and the updates are lost to each other. OpenMP gives each
   * turn a total of its own and combines them at the end, which is the same
   * number as a turn writing the accumulator, because `semantics/parallel.ts`
   * proved the values combined are whole numbers.
   */
  parallelDirective(reductions: readonly SemanticReduction[]): string[] {
    if (reductions.length === 0) return ["#pragma omp parallel for"];
    const clauses = reductions.map((reduction: { op: string; name: string }) => `reduction(${String(fieldOf(reduction,"op"))}:${String(fieldOf(reduction,"name"))})`);
    return [`#pragma omp parallel for ${clauses.join(" ")}`];
  }

  breakLine(): string {
    return "break;";
  }

  continueLine(): string {
    return "continue;";
  }

  conditional(condition: string, then: string, otherwise: string): string {
    return `((${condition}) ? (${then}) : (${otherwise}))`;
  }

  bound(name: string, type: SemanticType, value: string, expression: string): string {
    return `({ ${declaredType(type)} ${name} = ${value}; ${expression}; })`;
  }

  discard(expression: string, _returnsNothing: boolean): string {
    return `${expression};`;
  }

  print(
    value: string,
    type: SemanticType | null,
    kind: ValueKind,
    bigint: boolean,
    style: TextStyle,
  ): string[] {
    if (kind === "text") return [`program_print_string(${value});`];
    // A null and a boolean are written the way the language writes them, and
    // the language is what says which.
    if (kind === "null") return [`program_print_string("${style === "python" ? "None" : "null"}");`];
    if (kind === "boolean") {
      const yes = style === "python" ? "True" : "true";
      const no = style === "python" ? "False" : "false";
      return [`fputs((${value}) ? "${yes}" : "${no}", stdout);`];
    }
    // A wide number is four limbs and no machine register, so it is never cast
    // to a scalar: `printf("%llu", (unsigned long long)(a_u256))` is C the
    // compiler rejects as "aggregate value used where an integer was
    // expected", and the build failed at the link rather than at the print.
    // The value is written into a temporary first, because the formatter wants
    // its address and a call is not an lvalue: `&(f(x))` is C the compiler
    // rejects as "lvalue required as unary '&' operand".
    //
    // The `n` is what says the source wrote this value as a bigint, so it
    // follows the value rather than the type: a wide number the source wrote as
    // a number prints its digits and one it wrote as a bigint prints them with
    // the marker, which is what the source this program is checked against
    // prints. The language has no `u256`, so the type alone cannot say.
    if (type !== null && isWideType(type)) {
      const printed = `({ blaze_u256 blaze_wide_value = ${value}; program_print_wide(&blaze_wide_value);`;
      return [bigint ? `${printed} fputc('n', stdout); });` : `${printed} });`];
    }
    // A bigint is written with the `n` after it that says which of the two it is,
    // and it is the same sixty-four bit whole number either way — so the format
    // is the whole number's and the suffix is part of it. The marker is the
    // word one language prints and the other has no word for.
    if (bigint) {
      return style === "python"
        ? [`printf("%lld", (long long)(${value}));`]
        : [`printf("%lldn", (long long)(${value}));`];
    }
    if (type !== null && isFloat(type)) return [`${RUNTIME_NAME}_print_number((double)(${value}));`];
    const format = type !== null && isUnsigned(type) ? "%llu" : "%lld";
    const cast = type !== null && isUnsigned(type) ? "unsigned long long" : "long long";
    return [`printf("${format}", (${cast})(${value}));`];
  }

  newline(): string {
    return `fputc('\\n', stdout);`;
  }

  call(call: SemanticCall, argumentsText: string[]): string {
    // A call in a function's stored definition names its callee but need not
    // carry the resolved signature, so the symbol the driver writes comes from
    // the signature when one is present and from the name otherwise.
    const symbol = fieldOf(fieldOf(call,"signature"),"symbol") ?? fieldOf(call,"callee");
    return `${cSymbolName(String(symbol))}(${argumentsText.join(", ")})`;
  }

  builtin(call: SemanticCall, argumentsText: string[], expression: (value: SemanticValue, as?: SemanticType | null) => string): string {
    const argument = (index: number): string => argumentsText[index] ?? "0.0";
    // The host services the compiler's adapter asks for: the name is the
    // builtin the frontend writes and the call is the runtime entry it names.
    const callee = String(fieldOf(call,"callee"));
    const callArgs = fieldOf(call,"args") as any[];
    const host = hostCall(callee, argument);
    if (host !== null) return host;
    switch (callee) {
      case "Math.abs":
        return `fabs(${argument(0)})`;
      case "Math.sqrt":
        return `sqrt(${argument(0)})`;
      case "Math.floor":
        return `floor(${argument(0)})`;
      case "Math.ceil":
        return `ceil(${argument(0)})`;
      case "Math.round":
        return `program_round(${argument(0)})`;
      case "Math.trunc":
        return `trunc(${argument(0)})`;
      case "Math.fround":
        return `((double)(float)(${argument(0)}))`;
      case "Math.random":
        return `${RUNTIME_NAME}_random()`;
      // The pending failure of a call, which a `try` block reads: the failure
      // is cleared before the body runs, and the arm runs when one is pending.
      case "blaze_error_clear":
        return `(blaze_error_clear(), 0.0)`;
      case "blaze_had_error":
        return `(blaze_had_error())`;
      case "blaze_last_error":
        // The message of the failure is a text, and a program holds a text as
        // the pointer to it.
        return `blaze_last_error()`;
      // The whole numbers: a magnitude, a smaller, a larger, and the three
      // roundings that answer a whole number. The compiler's `Math` builtins
      // answer a fraction, and a whole number is written as one, so each of
      // these is the fraction one cast to the whole number it is.
      //
      // The operands are bound first: an argument may be a call, and one
      // written into the argument list would run once per mention rather than
      // once per operation.
      case "whole.abs": {
        const value = argument(0);
        return `({ long long blaze_operand = (long long)(${value}); (long long)(blaze_operand < 0 ? -blaze_operand : blaze_operand); })`;
      }
      case "whole.min": {
        const left = argument(0);
        const right = argument(1);
        return `({ long long blaze_left = (long long)(${left}); long long blaze_right = (long long)(${right}); (long long)(blaze_left < blaze_right ? blaze_left : blaze_right); })`;
      }
      case "whole.max": {
        const left = argument(0);
        const right = argument(1);
        return `({ long long blaze_left = (long long)(${left}); long long blaze_right = (long long)(${right}); (long long)(blaze_left > blaze_right ? blaze_left : blaze_right); })`;
      }
      case "whole.floor":
        return `((long long)floor(${argument(0)}))`;
      case "whole.ceil":
        return `((long long)ceil(${argument(0)}))`;
      case "whole.trunc":
        return `((long long)trunc(${argument(0)}))`;
      case "sharedBlock":
        return `${RUNTIME_NAME}_allocate((size_t)(${argument(0)}))`;
      case "u256_from_u64x2": {
        const out = "blaze_wide";
        return `({ ${RUNTIME_NAME}_u256 ${out}; ${RUNTIME_NAME}_u256_from_u64x2(&${out}, ${argument(0)}, ${argument(1)}); ${out}; })`;
      }
      case "u256_from_u64x4": {
        const out = "blaze_wide";
        return `({ ${RUNTIME_NAME}_u256 ${out}; ${RUNTIME_NAME}_u256_from_u64x4(&${out}, ${argument(0)}, ${argument(1)}, ${argument(2)}, ${argument(3)}); ${out}; })`;
      }
      // The three modular operations: each is the kernel that reduces without
      // an intermediate the width cannot hold. A program body writes one where
      // the IR fused a wide `%` over an operation.
      case "u256_add_mod":
        return this.wideAddMod(argument(0), argument(1), argument(2), fieldOf(call,"returns") as SemanticType);
      case "u256_sub_mod":
        return this.wideSubMod(argument(0), argument(1), argument(2), fieldOf(call,"returns") as SemanticType);
      case "u256_mul_mod":
        return this.wideMulMod(argument(0), argument(1), argument(2), fieldOf(call,"returns") as SemanticType);
      case "parseInt": {
        // A text argument is the number its text states, so the runtime boxes
        // the pointer it carries and reads the number out of it; a dynamic
        // value is already the number it holds, and a number is itself.
        const raw = argument(0);
        const callArgs = fieldOf(call,"args") as { type: SemanticType }[];
        const firstArgument = callArgs[0];
        const textArgument = firstArgument !== undefined && isTextType(fieldOf(firstArgument,"type") as SemanticType);
        const value = textArgument ? `${RUNTIME_NAME}_box_string(${raw})` : raw;
        return `${RUNTIME_NAME}_to_number(${value})`;
      }
      case "Number.parseInt": {
        return `${RUNTIME_NAME}_parse_int(${argument(0)}, ${argument(1)})`;
      }
      case "String.fromCodePoint": {
        return `${RUNTIME_NAME}_from_code_point(${argument(0)})`;
      }
      // `Number(value)` is the whole of what a value is: a string is the
      // number its text states, a dynamic value is the number it holds, and a
      // number is itself.
      case "Number": {
        const raw = argument(0);
        // A text value is the pointer to the bytes it names, and the runtime
        // reads the number out of a box; a dynamic value is already a box.
        const numberArgs = fieldOf(call,"args") as { type: SemanticType }[];
        const numberFirst = numberArgs[0];
        const numberText = numberFirst !== undefined && isTextType(fieldOf(numberFirst,"type") as SemanticType);
        // A text crosses the call as its box, and the number reader reads the
        // number out of boxed text: boxing the box again hands it a double
        // where it takes the bytes.
        const textRaw = numberText && numberFirst !== undefined
          ? expression(numberFirst as SemanticValue, { kind: "text" } as SemanticType)
          : raw;
        const value = numberText ? `${RUNTIME_NAME}_box_string(${textRaw})` : raw;
        return `${RUNTIME_NAME}_to_number(${value})`;
      }
      // A text value crosses the dynamic wall as the pointer it is, written
      // into a double, because the ABI carries a double there: the runtime
      // reads the raw string out of it again. A dynamic value is already the
      // double it is handed over as.
      case "JSON.parse": {
        const jsonArgument = callArgs[0] as { type: SemanticType; k?: string } | undefined;
        const jsonText = jsonArgument !== undefined &&
          (isTextType(fieldOf(jsonArgument,"type") as SemanticType) || String(fieldOf(jsonArgument,"k")) === "text");
        // The argument is the bytes the parser reads, not the dynamic word a
        // text crosses a parameter of no type as: reading the boxed word as a
        // C string handed the parser the box's payload.
        return jsonText && jsonArgument !== undefined
          ? `blaze_dynamic_from_value(${RUNTIME_NAME}_json_parse(blaze_value_c_text(${expression(jsonArgument as SemanticValue, { kind: "text" } as SemanticType)})))`
          : `blaze_dynamic_from_value(${RUNTIME_NAME}_json_parse(blaze_value_from_dynamic(${argument(0)})))`;
      }
      // One field of a dynamic object, by its name. The object is the handle
      // it is carried in, and the field is the text it is spelled with.
      case "JSON.get":
        return `${RUNTIME_NAME}_json_get(${argument(0)}, ${argument(1)})`;
      // The name `typeof` answers for a value the read could not type.
      case "JSON.typeof":
        return `${RUNTIME_NAME}_type_of(blaze_value_from_dynamic(${argument(0)}))`;
      // Whether a value the read could not type is an array: the runtime holds
      // the kind, and answers one for the array it holds and nothing otherwise.
      case "blaze_rt_is_array":
        return `${RUNTIME_NAME}_is_array(blaze_value_from_dynamic(${argument(0)}))`;
      // A module-level number lives in a cell the runtime holds. The program
      // body writes the cell a function reads, so both forms cross the same
      // tagged-value boundary the module-function lowering uses.
      case "blaze_rt_global_get":
        return `blaze_number_of_value(blaze_rt_global_get(${argument(0)}))`;
      case "blaze_rt_global_set":
        return `blaze_number_of_value(blaze_rt_global_set(${argument(0)}, blaze_value_number(${argument(1)})))`;
      case "JSON.stringify.pretty": {
        // The frontend lowers the three-argument spelling to the value and its
        // indent. Records and dynamic values already cross as one handle; a
        // primitive is boxed here once before the runtime walks it.
        const value = callArgs[0] as SemanticValue | undefined;
        return `${RUNTIME_NAME}_json_object(${this.jsonHandle(value, argument(0))}, ${argument(1)})`;
      }
      case "JSON.stringify": {
        const stringifyArgument = callArgs[0] as SemanticValue | undefined;
        const stringifyType = stringifyArgument === undefined ? null : fieldOf(stringifyArgument,"type") as SemanticType;
        const kind = stringifyArgument === undefined ? "" : String(fieldOf(stringifyArgument,"k"));
        const promised = stringifyArgument !== undefined && kind === "call" &&
          String(fieldOf(fieldOf(stringifyArgument,"call"),"callee")) === "Promise.await.value";
        const named = stringifyType !== null && isReference(stringifyType) && fieldOf(stringifyType,"name") !== undefined;
        const dynamic = stringifyType !== null && String(fieldOf(stringifyType,"kind")) === "ref" &&
          fieldOf(stringifyType,"of") === null && fieldOf(stringifyType,"name") === undefined;
        // A record may have arrived through an await or a dynamic read, where
        // its static type no longer names the layout. json_object resolves the
        // handle back to the record and falls back to a dynamic primitive.
        if (promised || named || (dynamic && kind !== "nothing")) {
          return `${RUNTIME_NAME}_json_object(${argument(0)}, 0.0)`;
        }
        const value = argument(0);
        // Text crosses as its raw pointer. Box those bytes as a dynamic text
        // value, not as a pointer handle: blaze_value_from_text would receive a
        // boxed double (or an unregistered C literal) instead of text storage.
        const textPointer = stringifyArgument !== undefined
          ? expression(stringifyArgument, { kind: "text" } as SemanticType)
          : value;
        const tagged = stringifyType !== null && isTextType(stringifyType)
          ? `blaze_value_from_dynamic(${RUNTIME_NAME}_box_string(${textPointer}))`
          : kind === "nothing"
            ? `blaze_value_from_dynamic(${RUNTIME_NAME}_box_null())`
            : stringifyType !== null && isBoolean(stringifyType)
              ? `blaze_value_from_dynamic(${RUNTIME_NAME}_box_bool((int)(${value})))`
              : stringifyType !== null && isNumber(stringifyType)
                ? `blaze_value_from_dynamic(${RUNTIME_NAME}_box_number(${value}))`
                : `blaze_value_from_dynamic(${value})`;
        return `${RUNTIME_NAME}_to_text(${RUNTIME_NAME}_json_stringify_value(${tagged}))`;
      }
      // The text the program reads apart. A text argument is the pointer to
      // the bytes it names; anything else is what the runtime renders it as,
      // which is the wall a dynamic value crosses by.
      case "text.codePointAt": {
        return `${RUNTIME_NAME}_text_code_point_at(${argument(0)}, ${argument(1)})`;
      }
      case "text.indexOf": {
        const left = argument(0);
        const right = argument(1);
        return `((double)${RUNTIME_NAME}_text_index_of(${left}, ${right}))`;
      }
      case "text.slice": {
        // A slice written with one index runs to the end, which the runtime
        // reads as a stop it can never reach: a stop below zero counts back
        // from the end, so the end itself is the number a stop stops at.
        const stop = callArgs.length > 2 ? `(long long)(${argument(2)})` : "9223372036854775807LL";
        return `${RUNTIME_NAME}_text_slice(${argument(0)}, (long long)(${argument(1)}), ${stop})`;
      }
      case "text.trim":
        return `${RUNTIME_NAME}_text_trim(${argument(0)})`;
      case "text.trimStart":
        return `${RUNTIME_NAME}_text_trim_start(${argument(0)})`;
      case "text.trimEnd":
        return `${RUNTIME_NAME}_text_trim_end(${argument(0)})`;
      case "text.toLowerCase":
        return `${RUNTIME_NAME}_text_lower(${argument(0)})`;
      case "text.toUpperCase":
        return `${RUNTIME_NAME}_text_upper(${argument(0)})`;
      case "crypto.createHash":
        return `blaze_dynamic_from_value(${RUNTIME_NAME}_md5_create())`;
      // The frontend names the SHA-256 hasher the compiler fingerprints with,
      // and the digest is the text the runtime holds a handle for.
      case "blaze_rt_sha256_create":
        return `blaze_dynamic_from_value(${RUNTIME_NAME}_sha256_create())`;
      case "blaze_rt_sha256_update":
        return `blaze_dynamic_from_value(${RUNTIME_NAME}_sha256_update(blaze_value_from_dynamic(${argument(0)}), ${argument(1)}))`;
      case "blaze_rt_sha256_digest":
        return `${RUNTIME_NAME}_to_text(${RUNTIME_NAME}_sha256_digest(blaze_value_from_dynamic(${argument(0)})))`;
      case "blaze_rt_own_key":
        return `${RUNTIME_NAME}_own_key(blaze_value_from_dynamic(${argument(0)}), ${argument(1)})`;
      case "fs.readFileSync":
        return `${RUNTIME_NAME}_file_read(${argument(0)}, ${argument(1)})`;
      case "envGet":
        return `${RUNTIME_NAME}_env_get(${argument(0)})`;
      case "readTextFile":
        return `${RUNTIME_NAME}_file_read_text(${argument(0)}, ${argument(1)})`;
      case "syncFile":
        return `${RUNTIME_NAME}_file_sync(${argument(0)})`;
      case "hostPlatformName":
        return `${RUNTIME_NAME}_host_platform()`;
      case "hostArchName":
        return `${RUNTIME_NAME}_host_architecture()`;
      case "runCommand":
        return `${RUNTIME_NAME}_process_run(${argument(0)}, ${argument(1)}, ${argument(2)}, ${argument(3)})`;
      case "streamIsTTY":
        return `${RUNTIME_NAME}_stream_is_tty(${argument(0)})`;
      case "setExitCode":
        return `(${RUNTIME_NAME}_set_exit_code(${argument(0)}), 0.0)`;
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
        return `(${RUNTIME_NAME}_sleep_ms(${argument(0)}), 0.0)`;
      case "removePath":
        return `${RUNTIME_NAME}_path_remove(${argument(0)}, ${argument(1)})`;
      case "appendPath":
        return `${RUNTIME_NAME}_file_append(${argument(0)}, ${argument(1)})`;
      case "copyPath":
        return `${RUNTIME_NAME}_file_copy(${argument(0)}, ${argument(1)})`;
      case "makeDir":
        return `${RUNTIME_NAME}_dir_make(${argument(0)}, 1.0)`;
      case "renamePath":
        return `${RUNTIME_NAME}_path_rename(${argument(0)}, ${argument(1)})`;
      case "dirList":
        return `${RUNTIME_NAME}_dir_list(${argument(0)})`;
      case "pathKind":
        return `${RUNTIME_NAME}_path_kind(${argument(0)})`;
      case "fileSize":
        return `${RUNTIME_NAME}_file_size(${argument(0)})`;
      case "fs.existsSync":
        return `(${RUNTIME_NAME}_path_exists(${argument(0)}) != 0.0 ? 1.0 : 0.0)`;
      case "fs.writeFileSync":
        // The write answers the bytes written, which a statement drops: the
        // runtime writes the file and the expression is zero.
        return `(${RUNTIME_NAME}_file_write(${argument(0)}, ${argument(1)}, 0.0), 0.0)`;
      // `process.env.NAME`: the runtime reads the variable by its name and
      // hands back the text it is set to, empty where it is not set at all.
      case "process.env":
        return `${RUNTIME_NAME}_env_get(${argument(0)})`;
      case "process.stderr.write":
        // The error stream is the runtime's own: the text is written there and
        // the call answers nothing, which the statement around it discards.
        return `(${RUNTIME_NAME}_print_error_text(${argument(0)}), 0.0)`;
      case "stdoutWrite":
        return `(${RUNTIME_NAME}_print_text(${argument(0)}), 0.0)`;
      case "hostArgumentCount":
        return `${RUNTIME_NAME}_host_argument_count()`;
      case "hostArgument":
        return `${RUNTIME_NAME}_host_argument(${argument(0)})`;
      case "posix.dirname":
        return `${RUNTIME_NAME}_path_dirname(${argument(0)})`;
      case "posix.normalize":
        return `${RUNTIME_NAME}_path_normalize(${argument(0)})`;
      case "posix.join":
        return `${RUNTIME_NAME}_path_join(${argument(0)}, ${argument(1)})`;
      case "hasher.update":
        return `blaze_dynamic_from_value(${RUNTIME_NAME}_md5_update(blaze_value_from_dynamic(${argument(0)}), ${RUNTIME_NAME}_to_text(${argument(1)})))`;
      case "hasher.update.digest":
        return `${RUNTIME_NAME}_md5_digest(blaze_value_from_dynamic(${argument(0)}))`;
      case "array.new":
        return `${RUNTIME_NAME}_dyn_array_new()`;
      case "array.push":
        // A dynamic array and the value pushed into it are double handles in
        // generated C; the runtime reads both as tagged values.
        return `${RUNTIME_NAME}_array_push(blaze_value_from_dynamic(${argument(0)}), blaze_value_from_dynamic(${argument(1)}))`;
      case "array.get":
        return `blaze_dynamic_from_value(${RUNTIME_NAME}_array_get(blaze_value_from_dynamic(${argument(0)}), ${argument(1)}))`;
      case "array.length":
        // A dynamic value is a double handle in generated C, and what it holds
        // need not be an array: a parsed JSON object counts its fields. The
        // general length answers for every shape the runtime holds, and the
        // handle has to cross into a BlazeValue before the runtime reads it.
        return `${RUNTIME_NAME}_length(blaze_value_from_dynamic(${argument(0)}))`;
      // A set and a map are one handle on the runtime's dictionary: the value a
      // set holds is the number one, and the key of either is the text it was
      // written with.
      case "blaze_rt_dict_new":
        return `${RUNTIME_NAME}_dict_new()`;
      case "blaze_rt_dict_set": {
        const stored = callArgs[2] as SemanticValue | undefined;
        const storedType = stored === undefined ? null : fieldOf(stored,"type") as SemanticType;
        // A named reference is already the handle the dictionary stores. The
        // setter that takes references keeps it; boxing it here would say the
        // handle's bits are a pointer.
        if (storedType !== null && isReference(storedType) && fieldOf(storedType,"name") !== undefined) {
          return `${RUNTIME_NAME}_dict_set_ref(blaze_value_from_dynamic(${argument(0)}), ${argument(1)}, ${argument(2)})`;
        }
        return `${RUNTIME_NAME}_dict_set(blaze_value_from_dynamic(${argument(0)}), ${argument(1)}, ${argument(2)})`;
      }
      case "blaze_rt_dict_has":
        return `${RUNTIME_NAME}_dict_has(blaze_value_from_dynamic(${argument(0)}), ${argument(1)})`;
      case "blaze_rt_dict_delete":
        return `${RUNTIME_NAME}_dict_delete(blaze_value_from_dynamic(${argument(0)}), ${argument(1)})`;
      case "blaze_rt_dict_len":
        return `${RUNTIME_NAME}_dict_len(blaze_value_from_dynamic(${argument(0)}))`;
      case "blaze_rt_dict_set_text":
        return `${RUNTIME_NAME}_dict_set_text(blaze_value_from_dynamic(${argument(0)}), ${argument(1)}, ${argument(2)})`;
      case "blaze_rt_dict_set_ref":
        return `${RUNTIME_NAME}_dict_set_ref(blaze_value_from_dynamic(${argument(0)}), ${argument(1)}, ${argument(2)})`;
      case "blaze_rt_json_field_key":
        return `${RUNTIME_NAME}_json_field_key(${argument(0)}, ${argument(1)})`;
      case "blaze_rt_json_field_value":
        return `${RUNTIME_NAME}_json_field_value(${argument(0)}, ${argument(1)})`;
      case "blaze_rt_dict_get":
        return `${RUNTIME_NAME}_dict_get(blaze_value_from_dynamic(${argument(0)}), ${argument(1)})`;
      case "map.values":
        return `${RUNTIME_NAME}_dict_values(blaze_value_from_dynamic(${argument(0)}))`;
      case "array.copy":
        return `${RUNTIME_NAME}_array_copy(${argument(0)})`;
      case "array.join":
        return `${RUNTIME_NAME}_array_join(${argument(0)}, ${argument(1)})`;
      case "http.serve":
        return `({ void *blaze_http_srv = blaze_http_server_new(NULL, (uint16_t)${argument(0)}); blaze_http_route_register(blaze_http_srv, "*", "*", blaze_http_default_handler); blaze_http_server_run(blaze_http_srv); })`;
      case "http.serveSettings":
        return `({ void *blaze_http_srv = blaze_http_server_new_settings(NULL, (uint16_t)${argument(0)}, (intptr_t)${argument(1)}, (size_t)${argument(2)}, (size_t)${argument(3)}, (uint8_t)${argument(4)}, (int)${argument(5)}, (int)${argument(6)}); blaze_http_route_register(blaze_http_srv, "*", "*", blaze_http_default_handler); blaze_http_server_run(blaze_http_srv); })`;
      case "http.serveTls":
        return `({ void *blaze_http_srv = blaze_http_server_new_tls(NULL, (uint16_t)${argument(0)}, ${argument(1)}, ${argument(2)}); blaze_http_route_register(blaze_http_srv, "*", "*", blaze_http_default_handler); blaze_http_server_run(blaze_http_srv); })`;
      case "http.createServer": {
        const cb = callArgs[0];
        let trampoline = "0.0";
        const cbKind = cb === undefined ? "" : String(fieldOf(cb,"k"));
        const cbSymbol = cb === undefined ? undefined : fieldOf(cb,"symbol");
        const cbName = cb === undefined ? "" : String(fieldOf(cb,"name"));
        if (cb !== undefined && cbKind === "functionRef" && cbSymbol !== undefined) {
          // A handler of another file of the program: the driver links it and
          // hands the runtime the bridge it wrote for it, which is what the
          // runtime calls.
          trampoline = `(double)(uintptr_t) ${this.bridgeName(String(cbSymbol))}`;
        } else if (cb !== undefined && cbKind === "functionRef" && typeof fieldOf(cb,"name") === "string") {
          // A handler the program wrote where the call is made is an arrow, and
          // one it named is called through a trampoline of its own: what calls
          // it is not a program, and passes it two values.
          trampoline = cbName.startsWith("__arrow_")
            ? `(double)(uintptr_t) __arrow_trampoline_${cbName.slice("__arrow_".length)}`
            : `(double)(uintptr_t) __callback_${cbName}`;
          // The runtime calls the handler with the request and the response
          // and nothing else, so the names the handler captured are left where
          // the trampoline reads them from.
          const rawCaptures = cb === undefined ? undefined : fieldOf(cb,"captures");
          const captures: any[] = Array.isArray(rawCaptures) ? rawCaptures as any[] : [];
          if (captures.length > 0) {
            const held = captures.map(
              (capture: any, index: number) => `blaze_capture_${cbName}_${index} = ${this.captureEntry(capture)}`,
            );
            trampoline = `(${held.join(", ")}, ${trampoline})`;
          }
        }
        return trampoline;
      }
      case "res.writeHead": {
        const status = callArgs[1] as { k?: string; text?: string } | undefined;
        const statusText = status !== undefined && String(fieldOf(status,"k")) === "const"
          ? String(fieldOf(status,"text"))
          : argument(1);
        return `(blaze_http_resp_status((void*) (uintptr_t) ${argument(0)}, (uint16_t) ${statusText}), 0.0)`;
      }
      case "res.setHeader": {
        /* The name and the value are text: a header is written out as the two
           lines it is, and a program that writes one writes text. */
        const name = this.requestBody(callArgs[1], expression);
        const value = this.requestBody(callArgs[2], expression);
        return `(blaze_http_resp_header((void*) (uintptr_t) ${argument(0)}, (const char *) ${name}, (const char *) ${value}), 0.0)`;
      }
      case "req.path":
      case "req.method": {
        /* The path and the method are borrowed from the request, so they are
           copied into a managed string: the program holds the copy, and the
           request keeps its own. */
        const which = callee === "req.path" ? "blaze_http_req_path" : "blaze_http_req_method";
        return `({ const char *blaze_http_request_text = ${which}((void*) (uintptr_t) ${argument(0)});` +
          ` blaze_value_ref((void*)(${RUNTIME_NAME}_string_new((const unsigned char *) blaze_http_request_text, ${RUNTIME_NAME}_text_length(blaze_http_request_text)))); })`;
      }
      case "http.sseSubscribe": {
        /* The response becomes an event stream: the connection stays open, and
           the events published afterwards are written to it. The call answers
           whether the connection became one. */
        return `(double)blaze_http_sse_subscribe((void*) (uintptr_t) ${argument(0)})`;
      }
      case "http.ssePublish": {
        /* The event is held in a temporary: it is passed to the runtime and
           measured there, and an expression that is computed twice is computed
           twice. */
        const text = this.requestBody(callArgs[0], expression);
        return `({ const char *blaze_http_sse_text = (const char *) ${text};` +
          ` (double)blaze_http_sse_publish(blaze_http_sse_text, strlen(blaze_http_sse_text)); })`;
      }
      case "http.sseCount": {
        return `(double)blaze_http_sse_count()`;
      }
      case "performance.now": {
        /* The clock is monotonic, so a duration measured over it is a
           duration and not the difference of two readings of a clock that can
           be moved. */
        return `${RUNTIME_NAME}_monotonic_ms()`;
      }
      /* ------------------------------------------------------------------ */
      /* The SQLite facility.                                                 */
      /* ------------------------------------------------------------------ */
      case "sqlite.open": {
        /* The path is text, so a number written where a path belongs is the
           text of that number and not a number the library cannot read. */
        const path = this.requestBody(callArgs[0], expression);
        return `blaze_sqlite_open(${path})`;
      }
      case "sqlite.close": {
        return `(blaze_sqlite_close(${argument(0)}), 0.0)`;
      }
      case "sqlite.exec": {
        const sql = this.requestBody(callArgs[1], expression);
        return `blaze_sqlite_exec(${argument(0)}, ${sql})`;
      }
      case "sqlite.prepare": {
        const sql = this.requestBody(callArgs[1], expression);
        return `blaze_sqlite_prepare(${argument(0)}, ${sql})`;
      }
      case "sqlite.bindText": {
        const value = this.requestBody(callArgs[2], expression);
        return `(blaze_sqlite_bind_text(${argument(0)}, ${argument(1)}, ${value}), 0.0)`;
      }
      case "sqlite.bindNumber": {
        return `(blaze_sqlite_bind_number(${argument(0)}, ${argument(1)}, ${argument(2)}), 0.0)`;
      }
      case "sqlite.bindNull": {
        return `(blaze_sqlite_bind_null(${argument(0)}, ${argument(1)}), 0.0)`;
      }
      case "sqlite.step": {
        return `blaze_sqlite_step(${argument(0)})`;
      }
      case "sqlite.columnCount": {
        return `blaze_sqlite_column_count(${argument(0)})`;
      }
      case "sqlite.columnType": {
        return `blaze_sqlite_column_type(${argument(0)}, ${argument(1)})`;
      }
      case "sqlite.columnNumber": {
        return `blaze_sqlite_column_number(${argument(0)}, ${argument(1)})`;
      }
      case "sqlite.columnText": {
        /* The text is copied into the runtime's own text by the adapter, so
           the program holds it after the statement is stepped again. It is
           carried as the pointer it is, the way the runtime carries a string
           in a number. */
        return `({ const char *blaze_sqlite_text = blaze_sqlite_column_text(${argument(0)}, ${argument(1)}); blaze_value_ref((void*)(blaze_sqlite_text)); })`;
      }
      case "sqlite.finalize": {
        return `(blaze_sqlite_finalize(${argument(0)}), 0.0)`;
      }
      case "sqlite.changes": {
        return `blaze_sqlite_changes(${argument(0)})`;
      }
      case "sqlite.lastInsertRowid": {
        return `blaze_sqlite_last_insert_rowid(${argument(0)})`;
      }
      case "sqlite.error": {
        return `({ const char *blaze_sqlite_message = blaze_sqlite_error(${argument(0)}); blaze_value_ref((void*)(blaze_sqlite_message)); })`;
      }
      case "res.end": {
        const body = callArgs[1];
        // `res.end()` ends the response with no body at all, which is how a
        // 204 is answered. The text the runtime is handed is the empty one,
        // not the zero argument a missing call argument would be read as.
        const bodyExpr = body === undefined ? '""' : argument(1);
        /* Convert any Blaze value to its text form so JSON.stringify results
           (boxed dynamic values) and raw strings both reach the wire as bytes.
           A number is written as the language writes it, and only a value the
           runtime holds is rendered by the runtime: a number the program holds
           is not a handle the runtime knows. */
        const bodyType = body === undefined ? null : fieldOf(body,"type") as SemanticType;
        const bodyPtr = body === undefined || bodyType === null
          ? bodyExpr
          : (String(fieldOf(bodyType,"kind")) === "ptr" || String(fieldOf(bodyType,"kind")) === "text")
            ? bodyExpr
            : this.toText(bodyExpr, bodyType, null, this.style);
        /* Hold the body pointer in a temporary so it is evaluated once: it is
           both passed to blaze_http_resp_body and measured with strlen, and a
           complex expression (such as program_number_text) would otherwise be
           computed twice, allocating a managed string each time. The temporary
           is a statement, so the whole call is written as a statement
           expression: a declaration is not an expression, and a comma
           expression cannot hold one. */
        return `({ const char *blaze_http_resp_body_text = (const char *) ${bodyPtr};` +
          ` blaze_http_resp_body((void*) (uintptr_t) ${argument(0)}, (const unsigned char*) blaze_http_resp_body_text, strlen(blaze_http_resp_body_text));` +
          ` blaze_http_resp_complete((void*) (uintptr_t) ${argument(0)}); 0.0; })`;
      }
      case "server.close": {
        /* Stop the server `server.listen` last created. The listener passed in
           is the callback, not the handle, so the handle is read from the one the
           adapter holds. A null handle is ignored by the adapter. */
        return `(blaze_http_server_stop(blaze_http_server_held()), 0.0)`;
      }
      case "server.listen": {
        const cb = callArgs[3];
        let invoke = `${argument(3)}()`;
        const rawCaptures = cb === undefined ? undefined : fieldOf(cb,"captures");
        if (cb !== undefined && String(fieldOf(cb,"k")) === "functionRef" && Array.isArray(rawCaptures) && rawCaptures.length > 0) {
          const captures = rawCaptures as CaptureRef[];
          invoke = this.capturedInvoke(String(fieldOf(cb,"name")), captures);
        }
        const handler = `((void(*)(void*, void*)) (uintptr_t) ${argument(0)})`;
        /* blaze_http_server_new binds the listening socket before it returns, so
           the listener is ready when the callback runs. The host is the second
           argument of the call the program wrote, and an empty one — or the
           host of a server the program did not name — listens on every
           address, IPv6 and IPv4 alike. The event loop runs on a detached
           background thread, so server.listen returns and the callback —
           and anything after it, such as server.close — can run without
           deadlocking against a server that never started. */
        const hostValue = callArgs[2] as SemanticValue | undefined;
        const host = hostValue === undefined ? "NULL" : expression(hostValue, { kind: "text" } as SemanticType);
        return `({ void *blaze_http_srv = blaze_http_server_new(${host}, (uint16_t)${argument(1)}); blaze_http_route_register(blaze_http_srv, "*", "*", ${handler} == 0 ? blaze_http_default_handler : ${handler}); blaze_http_server_start_background(blaze_http_srv); ${invoke}; blaze_http_server_join(); 0.0; })`;
      }
      case "Promise": {
        const cb = callArgs[0];
        let invoke = `${argument(0)}()`;
        if (cb !== undefined && String(fieldOf(cb,"k")) === "functionRef") {
          const name = String(fieldOf(cb,"name"));
          const rawCaptures = fieldOf(cb,"captures");
          const captures = Array.isArray(rawCaptures) ? rawCaptures as CaptureRef[] : [];
          invoke = this.capturedInvoke(name, captures);
        }
        return `({ BlazeValue blaze_promise = blaze_promise_new(); blaze_current_promise = blaze_promise; ${invoke}; blaze_current_promise = blaze_value_null(); blaze_dynamic_from_value(blaze_promise); })`;
      }
      case "Promise.await":
      case "Promise.await.whole":
      case "Promise.await.text":
      case "Promise.await.bool":
      case "Promise.await.value":
      case "Promise.await.nothing": {
        // What is awaited is a promise when it is one, and the promise a
        // program made is settled by the time it is read. The callee the
        // resolver chose says which value is read out of it: a string, a
        // truth, a number, a value the runtime holds, or nothing at all.
        if (callee === "Promise.await.text") return `blaze_promise_await_text(blaze_value_from_dynamic(${argument(0)}))`;
        if (callee === "Promise.await.whole") return `(long long)blaze_promise_await(blaze_value_from_dynamic(${argument(0)}))`;
        if (callee === "Promise.await.bool") return `(blaze_promise_await(blaze_value_from_dynamic(${argument(0)})) != 0.0)`;
        if (callee === "Promise.await.value") return `blaze_dynamic_from_value(blaze_promise_await_value(blaze_value_from_dynamic(${argument(0)})))`;
        if (callee === "Promise.await.nothing") return `(blaze_promise_await_nothing(blaze_value_from_dynamic(${argument(0)})), 0.0)`;
        // A value that is not a promise is the value itself: awaiting a number
        // is the number, and awaiting a function that hands back nothing is
        // nothing.
        const awaited = callArgs[0];
        const kind = awaited === undefined
          ? null
          : String(fieldOf(awaited,"k")) === "call"
            ? fieldOf(fieldOf(awaited,"call"),"returns") as SemanticType
            : fieldOf(awaited,"type") as SemanticType;
        if (kind !== null && String(fieldOf(kind,"kind")) === "void") {
          // What is awaited is a call that hands back nothing: the call still
          // runs, and what the statement answers is nothing.
          return `(${argument(0)}, 0.0)`;
        }
        if (kind !== null && isNumber(kind)) return argument(0);
        return `blaze_promise_await(blaze_value_from_dynamic(${argument(0)}))`;
      }
      case "Promise.resolve":
        return `blaze_dynamic_from_value(blaze_promise_resolved_number(${argument(0)}))`;
      case "Promise.resolve.text":
        return `blaze_dynamic_from_value(blaze_promise_resolved_text(${argument(0)}))`;
      case "Promise.resolve.bool":
        return `blaze_dynamic_from_value(blaze_promise_resolved_number((${argument(0)}) ? 1.0 : 0.0))`;
      case "Promise.resolve.value":
        return `blaze_dynamic_from_value(blaze_promise_resolved_value(${argument(0)}))`;
      case "Promise.resolve.nothing":
        return `blaze_dynamic_from_value(blaze_promise_resolved_null())`;
      case "Promise.settle":
        return `blaze_dynamic_from_value(blaze_promise_settled_number(${argument(0)}))`;
      case "Promise.settle.text":
        return `blaze_dynamic_from_value(blaze_promise_settled_text(${argument(0)}))`;
      case "Promise.settle.bool":
        return `blaze_dynamic_from_value(blaze_promise_settled_number((${argument(0)}) ? 1.0 : 0.0))`;
      case "Promise.settle.value":
        return `blaze_dynamic_from_value(blaze_promise_settled_value(${argument(0)}))`;
      case "Promise.settle.nothing":
        return `blaze_dynamic_from_value(blaze_promise_settled_null())`;
      case "Promise.failed":
        return `blaze_promise_failed(blaze_value_from_dynamic(${argument(0)}))`;
      case "Promise.message":
        return `({ const char* blaze_message = blaze_promise_message(blaze_value_from_dynamic(${argument(0)})); blaze_error_clear(); blaze_message; })`;
      case "Promise.reject": {
        const arg = callArgs[0];
        const argType = arg === undefined ? null : fieldOf(arg,"type") as SemanticType;
        const argKind = arg === undefined ? "" : String(fieldOf(arg,"k"));
        const text = arg === undefined || argType === null
          ? `""`
          : (argKind === "text" || argKind === "const" || isTextType(argType))
            ? argument(0)
            : this.toText(argument(0), argType, null, this.style);
        return `blaze_dynamic_from_value(blaze_promise_rejected(${text}))`;
      }
      case "resolve":
      case "onFulfilled":
      case "__promise_resolve":
      case ".promise.resolve": {
        const arg = callArgs[0] as { type?: SemanticType; k?: string } | undefined;
        const argType = arg === undefined ? null : fieldOf(arg,"type") as SemanticType;
        const argKind = arg === undefined ? "" : String(fieldOf(arg,"k"));
        if (argType !== null && isTextType(argType)) {
          return `(blaze_promise_resolve_current_text(${argument(0)}), 0.0)`;
        }
        if (arg !== undefined && argKind === "nothing") {
          return `(blaze_promise_resolve_current_null(), 0.0)`;
        }
        if (argType !== null && String(fieldOf(argType,"kind")) === "ref") {
          const value = argument(0);
          const held = fieldOf(argType,"name") !== undefined ? `blaze_value_ref((void*)(${value}))` : value;
          return `(blaze_promise_resolve_current_value(${held}), 0.0)`;
        }
        return `(blaze_promise_resolve_current(${argument(0)}), 0.0)`;
      }
      case "reject":
      case "onRejected":
      case "__promise_reject":
      case ".promise.reject": {
        const arg = callArgs[0] as { type?: SemanticType; k?: string } | undefined;
        const argType = arg === undefined ? null : fieldOf(arg,"type") as SemanticType;
        const argKind = arg === undefined ? "" : String(fieldOf(arg,"k"));
        // The message of a failure is the text of what was handed to it: a
        // string is the text it is, and a number the program holds is written
        // as the language writes it rather than read as a handle.
        const text = argType === null || argKind === "text" || argKind === "const" || isTextType(argType)
          ? argument(0)
          : this.toText(argument(0), argType, null, this.style);
        return `(blaze_promise_reject(blaze_current_promise, ${text}), 0.0)`;
      }
      case "require":
        // The module a program requires is a namespace the compiler reads the
        // calls of out of, so the value the require answers is nothing: what
        // the program does with it is the calls it names.
        return "0.0";
      case "req.on":
      case "res.on": {
        const owner = argument(0);
        /* A client response is the request handle itself: the response the
           callback is given reads the buffered body through the handle. */
        const clientResponse = callee === "res.on";
        const event = callArgs[1] as { k?: string; text?: string; parts?: unknown[] } | undefined;
        const eventKind = event === undefined ? "" : String(fieldOf(event,"k"));
        const eventParts: unknown[] = event === undefined ? [] : fieldOf(event,"parts") as unknown[];
        let eventName = "";
        if (eventKind === "const") {
          eventName = String(fieldOf(event,"text")).replace(/^"|"$/g, "");
        } else if (eventKind === "text" && eventParts.length === 1 &&
                   String(fieldOf(eventParts[0],"k")) === "text") {
          eventName = String(fieldOf(eventParts[0],"text"));
        }
        /* The "error" event of a buffered client request happens at req.end,
           when the request cannot be made, so the handler is bound to the
           request when it is written and the adapter calls it there; nothing
           fires here. */
        if (eventName === "error") {
          const bound = this.callbackRef(callArgs[2], "an event the request carries a listener for");
          return `({ ${bound.bundle.declaration} blaze_http_client_watch((void *)(uintptr_t)${owner}, 1, ${bound.trampoline}, ${bound.bundle.name}, ${bound.bundle.bytes}); 1.0; })`;
        }
        const cb = callArgs[2];
        let invoke = "0.0";
        const cbKind = cb === undefined ? "" : String(fieldOf(cb,"k"));
        const cbName = cb === undefined ? "" : String(fieldOf(cb,"name"));
        const rawCaptures = cb === undefined ? undefined : fieldOf(cb,"captures");
        if (cb !== undefined && cbKind === "functionRef" && typeof fieldOf(cb,"name") === "string" && cbName.startsWith("__arrow_")) {
          const trampoline = `__arrow_trampoline_${cbName.slice("__arrow_".length)}`;
          const captures = Array.isArray(rawCaptures) ? rawCaptures as any[] : [];
          /* The request and response bodies are already buffered by the facil.io
             adapter, so "data" and "end" fire where they are written. Pass the
             value the callback's first parameter names (the chunk for "data"),
             and the bundle of the captured locals beside it, so boxed captures
             stay shared. */
          let args: string[] = [];
          if (eventName === "data") {
            if (clientResponse) {
              /* The response the request the program asked for is in the
                 handle the callback was given; read it out of the handle. */
              args.push(
                `(void *)(uintptr_t)({ size_t blaze_http_len = 0; const char *blaze_http_body = blaze_http_client_resp_body((void *)(uintptr_t)${owner}, &blaze_http_len); blaze_value_ref((void*)(blaze_rt_string_new((const unsigned char *)blaze_http_body, blaze_http_len))); })`,
              );
            } else {
              /* The server side reads the request the peer sent. */
              args.push(
                `(void *)(uintptr_t)({ size_t blaze_http_len = 0; const char *blaze_http_body = blaze_http_req_body((void *)(uintptr_t)${owner}, &blaze_http_len); blaze_value_ref((void*)(blaze_rt_string_new((const unsigned char *)blaze_http_body, blaze_http_len))); })`,
              );
            }
          }
          // A capture is the value the arrow was bound with, read as the
          // pointer the trampoline receives it as. What calls the trampoline
          // is given one value, so the captures travel beside it, in a bundle
          // the trampoline reads them out of.
          const bundle = this.captureBundle(captures);
          const event = args.length > 0 ? args[0] : "(void*)0";
          const trampCall = `${trampoline}(${event}, ${bundle.name})`;
          invoke = `({ ${bundle.declaration} ${trampCall}; 1.0; })`;
        }
        return invoke;
      }
      case "req.text": {
        /* Read the buffered request body and return it as a Blaze string. */
        return `({ size_t blaze_http_len = 0; const char *blaze_http_body = blaze_http_req_body((void *)(uintptr_t)${argument(0)}, &blaze_http_len); blaze_value_ref((void*)(blaze_rt_string_new((const unsigned char *)blaze_http_body, blaze_http_len))); })`;
      }
      case "req.header": {
        /* Read one header of the request, as a Blaze string. The runtime
           searches the headers case-insensitively, so the name the source
           spells is the name the header is found by, whatever the peer put
           on the wire. The value is copied into a managed string, the way
           req.path is: the request keeps its own, and the program holds the
           copy it read. */
        const name = this.requestBody(callArgs[1], expression);
        return `({ const char *blaze_http_request_text = blaze_http_req_header((void *)(uintptr_t)${argument(0)}, ${name});` +
          ` blaze_value_ref((void*)(${RUNTIME_NAME}_string_new((const unsigned char *) blaze_http_request_text, ${RUNTIME_NAME}_text_length(blaze_http_request_text)))); })`;
      }
      case "req.end":
        /* Client-side: the buffered request is sent here, and every handler the
           callback of the `http.request` call left on it fires as the response
           arrives. A server-side request ends with res.end instead. */
        return `({ void *blaze_http_resp = blaze_http_client_end((void *)(uintptr_t)${argument(0)}); (void)blaze_http_resp; 1.0; })`;
      case "req.write": {
        /* Client-side: the body bytes of the buffered request are appended here
           and sent by req.end. A server-side request reads its body with
           req.on and req.text instead. The body is bound to a name of its own
           because one statement expression cannot be written out twice: the
           value a call computes is built once and read twice. */
        const body = `const char *blaze_http_body = ${this.requestBody(callArgs[1], expression)};`;
        return `({ ${body} blaze_http_client_write((void *)(uintptr_t)${argument(0)}, (const unsigned char *)blaze_http_body, strlen(blaze_http_body)); 1.0; })`;
      }
      case "tasks.push":
        return RUNTIME_NAME + "_array_push(" + argument(0) + ", " + argument(1) + ")";
      case "fetch":
      case "http.request": {
        // `http.request(url, method, headers, body)` performs one request here;
        // `http.request(url, options, callback)` opens a buffered request whose
        // handlers the callback registers fire when req.end sends it.
        if (callArgs.length === 3) return this.bufferedRequest(call, expression);
        const urlArg = argument(0);
        const methodArg = argument(1);
        const headersArg = argument(2);
        const bodyArg = argument(3);
        const isRaw = (k: string) => k === "ptr" || k === "text";
        const argumentKind = (index: number): string => {
          const value = callArgs[index] as { type?: SemanticType } | undefined;
          if (value === undefined) return "";
          const type = fieldOf(value,"type") as SemanticType | undefined;
          return type === undefined ? "" : String(fieldOf(type,"kind"));
        };
        const urlKind = argumentKind(0);
        const methodKind = argumentKind(1);
        const headersKind = argumentKind(2);
        const bodyKind = argumentKind(3);
        const urlExpr = isRaw(urlKind) ? (urlKind === "ptr" ? `(const char*)(uintptr_t)${urlArg}` : urlArg) : `blaze_rt_to_text(blaze_value_from_dynamic(${urlArg}))`;
        const methodExpr = isRaw(methodKind) ? (methodKind === "ptr" ? `(const char*)(uintptr_t)${methodArg}` : methodArg) : `blaze_rt_to_text(blaze_value_from_dynamic(${methodArg}))`;
        const headersExpr = isRaw(headersKind) ? (headersKind === "ptr" ? `(const char*)(uintptr_t)${headersArg}` : headersArg) : `blaze_rt_to_text(blaze_value_from_dynamic(${headersArg}))`;
        const bodyExpr = isRaw(bodyKind) ? (bodyKind === "ptr" ? `(const char*)(uintptr_t)${bodyArg}` : bodyArg) : `blaze_rt_to_text(blaze_value_from_dynamic(${bodyArg}))`;
        const bodyLen = `strlen(${bodyExpr})`;
        return `({ size_t blaze_http_len = 0; const char *blaze_http_body = blaze_http_client_request(${urlExpr}, ${methodExpr}, ${headersExpr}, (const unsigned char*)${bodyExpr}, ${bodyLen}, 10000, &blaze_http_len); blaze_value_ref((void*)(blaze_rt_string_new((const unsigned char*)blaze_http_body, blaze_http_len))); })`;
      }
      default:
        throw driverError(`the driver cannot write down ${callee}`);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* The callback form of the client                                          */
  /* ------------------------------------------------------------------------ */

  /**
   * The body of one buffered client request an `http.request(url, options,
   * callback)` call opens. The options the source wrote are read off the
   * literal, and the callback is bound to the handle so the adapter calls it
   * with the response once req.end has sent the request.
   */
  private bufferedRequest(call: SemanticCall, expression: (value: SemanticValue, as?: SemanticType | null) => string): string {
    const callArgs = fieldOf(call,"args") as SemanticValue[];
    const options = callArgs[1];
    if (String(fieldOf(options,"k")) !== "newObject") {
      throw driverError(
        "http.request is given the request an object literal asks for",
        "as in http.request(url, { method: \"POST\", headers: { ... } }, (res) => { ... })",
      );
    }
    const optionsFields = fieldOf(options,"fields") as { name: string; value: SemanticValue }[];
    const method = optionsFields.find((field) => String(fieldOf(field,"name")) === "method");
    const headers = optionsFields.find((field) => String(fieldOf(field,"name")) === "headers");
    const lines: string[] = [
      `void *blaze_http_req = blaze_http_client_open(${this.requestBody(callArgs[0], expression)});`,
      method === undefined ? "void" : `blaze_http_client_method(blaze_http_req, ${this.requestBody(fieldOf(method,"value") as SemanticValue, expression)});`,
    ];
    if (headers !== undefined) {
      const headerValue = fieldOf(headers,"value") as SemanticValue;
      if (String(fieldOf(headerValue,"k")) !== "newObject") {
        throw driverError(
          "http.request is given the headers it asks for as an object literal",
          "as in { method: \"POST\", headers: { \"content-type\": \"application/json\" } }",
        );
      }
      for (const field of fieldOf(headerValue,"fields") as { name: string; value: SemanticValue }[]) {
        lines.push(`blaze_http_client_header(blaze_http_req, ${this.headerLine(String(fieldOf(field,"name")), fieldOf(field,"value") as SemanticValue, expression)});`);
      }
    }
    const bound = this.callbackRef(callArgs[2], "a response, the one the callback of the request it opens reads");
    lines.push(`${bound.bundle.declaration}`);
    lines.push(`blaze_http_client_watch(blaze_http_req, 0, ${bound.trampoline}, ${bound.bundle.name}, ${bound.bundle.bytes});`);
    // The request is an opaque adapter pointer held for the length of this one
    // expression: the client that ends it takes the same pointer back. It is
    // not a runtime block, so boxing it as a value would replace the pointer
    // with a handle and hand the client an address it never allocated.
    lines.push("(double)(uintptr_t)blaze_http_req;");
    return `({ ${lines.join(" ")} })`;
  }

  /**
   * The text of a value an HTTP call reads as bytes. A program string is
   * already the pointer the adapter writes the request out of; a dynamic one
   * is rendered by the runtime first.
   */
  private requestBody(value: SemanticValue, expression: (value: SemanticValue, as?: SemanticType | null) => string): string {
    const valueType = fieldOf(value,"type") as SemanticType;
    const kind = String(fieldOf(value,"k"));
    const text = expression(value, valueType);
    if (kind === "const" || kind === "text" || isTextType(valueType)) return text;
    // A value the runtime holds is rendered by the runtime, and a number the
    // program holds is written as the language writes it: the runtime's
    // handles are small numbers, and a number the program holds is one of them.
    return this.toText(text, valueType, null, this.style);
  }

  /** One header line an options object named, as `name: value`. */
  private headerLine(name: string, value: SemanticValue, expression: (value: SemanticValue, as?: SemanticType | null) => string): string {
    const valueType = fieldOf(value,"type") as SemanticType;
    const kind = String(fieldOf(value,"k"));
    if (kind !== "const" && kind !== "text" && !isTextType(valueType)) {
      throw driverError(
        `the header "${name}" is not a string the compiler can read`,
        "an options object carries the headers a request is written with as strings",
      );
    }
    const prefix = `${name}: `;
    // A header whose value is written out is one string, and a string written
    // out is not built at run time: the name and the value are joined here
    // rather than by the program, so the request carries a literal rather than
    // a concatenation of two of them.
    const written = writtenTextOf(value);
    if (written !== null) return this.stringLiteral(prefix + written);
    return this.stringConcat(this.stringLiteral(prefix), expression(value, valueType));
  }

  /** A value as the one dynamic handle the JSON runtime reads. */
  private jsonHandle(value: SemanticValue | undefined, text: string): string {
    const type = value === undefined ? null : fieldOf(value,"type") as SemanticType;
    const kind = value === undefined ? "" : String(fieldOf(value,"k"));
    if (type !== null && isTextType(type)) return `${RUNTIME_NAME}_box_string(${text})`;
    if (kind === "nothing") return `${RUNTIME_NAME}_box_null()`;
    if (type !== null && isBoolean(type)) return `${RUNTIME_NAME}_box_bool((int)(${text}))`;
    if (type !== null && isNumber(type)) return `${RUNTIME_NAME}_box_number(${text})`;
    // Named records were boxed at the call boundary, and dynamic values already
    // are handles. Neither is boxed a second time here.
    return text;
  }

  /**
   * The trampoline of a function reference an HTTP call is given, and the
   * bundle of the values it captured. A capture is the value it was bound
   * with, so the adapter carries the pointer to it and nothing changes between
   * the registration and the firing of the handler.
   */
  private callbackRef(
    value: SemanticValue,
    what: string,
  ): { trampoline: string; bundle: { declaration: string; name: string; bytes: string } } {
    const valueKind = String(fieldOf(value,"k"));
    const valueName = String(fieldOf(value,"name"));
    if (value === undefined || valueKind !== "functionRef" || typeof fieldOf(value,"name") !== "string" || !valueName.startsWith("__arrow_")) {
      throw driverError(
        `http requests hand ${what} an arrow written where the call is made`,
        "the callback of an http.request, or the listener an event is given, is a function the program lowered",
      );
    }
    const trampoline = `__arrow_trampoline_${valueName.slice("__arrow_".length)}`;
    const rawCaptures = fieldOf(value,"captures");
    const captures = Array.isArray(rawCaptures) ? rawCaptures as CaptureRef[] : [];
    const bundle = this.captureBundle(captures);
    return { trampoline: `(void *)${trampoline}`, bundle };
  }

  /**
   * The bundle of the values a callback captured: an array of them, one entry
   * for each and in the order the program captured them. The trampoline the
   * callback is called through reads them out of it, so a callback that
   * captured nothing is given no bundle at all.
   */
  private captureBundle(captures: readonly CaptureRef[]): { declaration: string; name: string; bytes: string } {
    if (captures.length === 0) return { declaration: "", name: "NULL", bytes: "0" };
    const entries = captures.map((capture) => this.captureEntry(capture)).join(", ");
    return {
      declaration: `blaze_capture_t blaze_http_caps[${captures.length}] = { ${entries} };`,
      name: "blaze_http_caps",
      bytes: "sizeof(blaze_http_caps)",
    };
  }

  /** A direct call of a lifted function, with the hidden length each array capture carries. */
  private capturedInvoke(name: string, captures: readonly CaptureRef[]): string {
    const args: string[] = [];
    for (const capture of captures) {
      const captureName = String(fieldOf(capture,"name"));
      const kind = String(fieldOf(fieldOf(capture,"type") as SemanticType,"kind"));
      args.push(captureName);
      if (kind === "slice" || kind === "array" || kind === "ptr") args.push(`${captureName}_length`);
    }
    return `${cSymbolName(name)}(${args.join(", ")})`;
  }

  /**
   * One captured value, as it is written into the bundle it is carried in.
   *
   * A number is carried as the number it is and a reference as the address of
   * it, so a number that is not a whole number arrives as it was written. A
   * number carried as an address was rounded to a whole number on the way.
   */
  private captureEntry(capture: CaptureRef): string {
    const captureType = fieldOf(capture,"type") as SemanticType;
    const captureName = String(fieldOf(capture,"name"));
    if (isCarriedAsAddress(captureType)) {
      // A buffer is carried as the address of its first element, and it also
      // carries its length in the number beside it: an array parameter of a
      // compiled function is handed its length as the argument after the
      // pointer, and the trampoline that calls the function reads it from here.
      const captureKind = String(fieldOf(captureType,"kind"));
      const carriesLength = captureKind === "slice" || captureKind === "array" || captureKind === "ptr";
      const length = carriesLength ? `(double)(${captureName}_length)` : "0.0";
      return `(blaze_capture_t){ .pointer = (void *)(uintptr_t)(${captureName}), .number = ${length} }`;
    }
    return `(blaze_capture_t){ .pointer = NULL, .number = (double)(${captureName}) }`;
  }

  argument(type: SemanticType, expression: string): string {
    const kind = String(fieldOf(type,"kind"));
    if (kind === "ptr" || kind === "slice" || kind === "array") {
      return `(${cDeclarationType(fieldOf(type,"of") as SemanticType)}*)(${expression})`;
    }
    return expression;
  }

  handle(expression: string): string {
    // Both backends carry an unshaped reference as the double handle the ABI
    // uses. The machine backend keeps those bits in a general register inside
    // its own functions, but at the C boundary they arrive in XMM0 as a double,
    // exactly as they do for a C-lowered function.
    return `blaze_value_ref((void*)(${expression}))`;
  }

  functionReference(expression: string): string {
    return `(int64_t)(uintptr_t)(${expression})`;
  }

  shaped(type: SemanticType, expression: string): string {
    return this.lowering === "machine" ? expression : `(${declaredType(type)})blaze_pointer_of_handle(${expression})`;
  }

  argvCount(): string {
    // The runtime already counts where the program runs and the file it runs,
    // so this is the length of process.argv as node reports it. Python counts
    // the file alone, so the length of its command line is one less.
    return this.style === "python"
      ? `(${RUNTIME_NAME}_argv_count() - 1)`
      : `${RUNTIME_NAME}_argv_count()`;
  }

  argv(index: string): string {
    return `${RUNTIME_NAME}_argv((size_t)(${index}))`;
  }

  min(left: string, right: string): string {
    return `program_min(${left}, ${right})`;
  }

  max(left: string, right: string): string {
    return `program_max(${left}, ${right})`;
  }

  stringLiteral(text: string): string {
    return cStringLiteral(text);
  }

  stringConcat(left: string, right: string): string {
    return `program_concat(${left}, ${right})`;
  }

  stringLength(value: string): string {
    return `program_string_length(${value})`;
  }

  stringEqual(left: string, right: string): string {
    return `program_string_equal(${left}, ${right})`;
  }

  stringCompare(left: string, right: string): string {
    return `program_string_compare(${left}, ${right})`;
  }

  toText(value: string, type: SemanticType, digits: number | null, style: TextStyle, precision = false): string {
    // A string is the text it is: it is already the bytes it names, and the
    // runtime is not asked to render it again.
    if (isTextType(type)) return value;
    // A reference to nothing has no number of its own, and the word for it is
    // what the language prints: casting it to a number hands out the zero the
    // source never printed.
    if (String(fieldOf(type,"kind")) === "void") {
      // Nothing has no number of its own, and the word for it is what the
      // language prints: casting it to a number hands out the zero the source
      // never printed.
      return `"${style === "python" ? "None" : "null"}"`;
    }
    if (String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) {
      // A dynamic value is a double handle in generated C; the runtime renders
      // the value it holds from a BlazeValue.
      return `${RUNTIME_NAME}_to_text(blaze_value_from_dynamic(${value}))`;
    }
    if (String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null) {
      return `(${value} == NULL ? "null" : program_integer_text((long long)(${value})))`;
    }
    if (isBoolean(type)) {
      // A boolean is written the way the language writes it, and the language
      // is what says which.
      const yes = style === "python" ? "True" : "true";
      const no = style === "python" ? "False" : "false";
      return `(${value} ? "${yes}" : "${no}")`;
    }
    // A number written at a count of significant digits is written by the
    // runtime as the language writes it: the digits the source asked for, in
    // full or in exponential form, whichever the language chooses.
    if (precision && digits !== null) return `program_number_precision((double)(${value}), ${digits})`;
    // A number written at a fixed number of digits is written at them whatever
    // it is: `(-0.0004).toFixed(2)` is `-0.00` and not the zero the shortest
    // writing gives it.
    if (digits !== null && digits < 0) {
      // A negative digit count marks a whole number written in a radix the
      // source names: sixteen for `x.toString(16)` and two for
      // `x.toString(2)`. The value keeps its width either way.
      const base = digits === -2 ? 2 : 16;
      if (isWideType(type)) {
        return String(fieldOf(type,"name")) === "i256"
          ? `({ blaze_i256 blaze_wide_value = ${value}; program_signed_wide_radix_text(&blaze_wide_value, ${base}u); })`
          : `({ blaze_u256 blaze_wide_value = ${value}; program_wide_radix_text(&blaze_wide_value, ${base}u); })`;
      }
      if (isFloat(type)) return `program_number_radix((double)(${value}), ${base}u)`;
      // A narrow whole number is widened into the four limbs the runtime's
      // formatter reads, and the signed formatter keeps its leading minus.
      return isUnsigned(type)
        ? `({ blaze_u256 blaze_wide_value; ${RUNTIME_NAME}_u256_from_u64(&blaze_wide_value, (uint64_t)(${value})); program_wide_radix_text(&blaze_wide_value, ${base}u); })`
        : `({ blaze_i256 blaze_wide_value; ${RUNTIME_NAME}_i256_from_i64(&blaze_wide_value, (int64_t)(${value})); program_signed_wide_radix_text(&blaze_wide_value, ${base}u); })`;
    }
    if (digits !== null) return `program_number_fixed((double)(${value}), ${digits})`;
    if (isFloat(type)) return `program_number_text((double)(${value}))`;
    if (isWideType(type)) return `({ blaze_u256 blaze_wide_value = ${value}; program_wide_text(&blaze_wide_value); })`;
    return isUnsigned(type)
      ? `program_unsigned_text((unsigned long long)(${value}))`
      : `program_integer_text((long long)(${value}))`;
  }

  isNull(value: string, negate: boolean, type: SemanticType | null = null): string {
    if (type !== null && String(fieldOf(type,"kind")) === "ref" && fieldOf(type,"of") === null && fieldOf(type,"name") === undefined) {
      const held = `({ double blaze_dynamic_null = (${value}); blaze_dynamic_null == 0.0 || blaze_value_from_dynamic(blaze_dynamic_null).kind == BLAZE_HANDLE_NIL; })`;
      return negate ? `(!${held})` : held;
    }
    return `((${value}) ${negate ? "!=" : "=="} NULL)`;
  }

  nullLiteral(): string {
    return "NULL";
  }

  modulo(left: string, right: string): string {
    return `((${left}) % (${right}))`;
  }

  floorDivide(left: string, right: string, type: SemanticType): string {
    if (isFloat(type)) return `floor((${left}) / (${right}))`;
    // The two sides are bound first: an operand may be a call, and one written
    // into the argument list would run once per mention rather than once per
    // operation.
    const name = this.type(type);
    return (
      `(({ ${name} l = (${left}); ${name} r = (${right}); ` +
      `${name} q = l / r; ${name} m = l % r; ` +
      `(m != 0 && ((m < 0) != (r < 0))) ? q - 1 : q; }))`
    );
  }

  floorModulo(left: string, right: string, type: SemanticType): string {
    if (isFloat(type)) return `((${left}) - floor((${left}) / (${right})) * (${right}))`;
    const name = this.type(type);
    return (
      `(({ ${name} l = (${left}); ${name} r = (${right}); ` +
      `${name} m = l % r; ` +
      `(m != 0 && ((m < 0) != (r < 0))) ? m + r : m; }))`
    );
  }

  power(left: string, right: string): string {
    return `pow((${left}), (${right}))`;
  }

  bitwiseNot(value: string): string {
    return `(~(${value}))`;
  }

  logicalNot(value: string): string {
    return `!(${value})`;
  }

  wideBinary(op: string, left: string, right: string, as: SemanticType): string {
    // The kernel is the one copy of the carry and borrow propagation every
    // backend shares, so a wide operation in a program body is the same call a
    // compiled function makes.
    const kernel = WIDE_KERNELS[op];
    if (kernel === undefined) {
      throw driverError(`a wide number has no ${op}, and the kernel has no answer for it`);
    }
    // The kernel reads the number through a pointer, so it is bound to a name of
    // its own first. An operand that is an operation is a compound literal in C,
    // and there is no address to take of one.
    const out = `blaze_wide_${(this.builds += 1)}`;
    const first = `blaze_wide_left_${this.builds}`;
    // A shift is the one operation whose second side is a count of bits rather
    // than a number of the type: the kernel declares it `unsigned`, and the count
    // is the machine word the source wrote the shift by, so it is bound as one
    // rather than as four limbs a kernel would take a pointer to.
    const counted = op === "shl" || op === "shr";
    const second = `blaze_wide_${counted ? "count" : "right"}_${(this.builds += 1)}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    const declared = counted ? `const unsigned ${second} = (unsigned)(${right});` : `const ${wide} ${second} = ${right};`;
    const given = counted ? second : `&${second}`;
    return (
      `({ ${wide} ${out}; ` +
      `const ${wide} ${first} = ${left}; ` +
      `${declared} ` +
      `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_${kernel}(&${out}, &${first}, ${given}); ${out}; })`
    );
  }

  wideMulMod(left: string, right: string, modulus: string, as: SemanticType): string {
    const out = `blaze_wide_${(this.builds += 1)}`;
    const first = `blaze_wide_left_${this.builds}`;
    const second = `blaze_wide_right_${(this.builds += 1)}`;
    const mod = `blaze_wide_mod_${(this.builds += 1)}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    return `({ ${wide} ${out}; const ${wide} ${first} = ${left}; const ${wide} ${second} = ${right}; const ${wide} ${mod} = ${modulus}; ${RUNTIME_NAME}_u256_mul_mod(&${out}, &${first}, &${second}, &${mod}); ${out}; })`;
  }

  wideAddMod(left: string, right: string, modulus: string, as: SemanticType): string {
    const out = `blaze_wide_${(this.builds += 1)}`;
    const first = `blaze_wide_left_${this.builds}`;
    const second = `blaze_wide_right_${(this.builds += 1)}`;
    const mod = `blaze_wide_mod_${(this.builds += 1)}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    return `({ ${wide} ${out}; const ${wide} ${first} = ${left}; const ${wide} ${second} = ${right}; const ${wide} ${mod} = ${modulus}; ${RUNTIME_NAME}_u256_add_mod(&${out}, &${first}, &${second}, &${mod}); ${out}; })`;
  }

  wideSubMod(left: string, right: string, modulus: string, as: SemanticType): string {
    const out = `blaze_wide_${(this.builds += 1)}`;
    const first = `blaze_wide_left_${this.builds}`;
    const second = `blaze_wide_right_${(this.builds += 1)}`;
    const mod = `blaze_wide_mod_${(this.builds += 1)}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    return `({ ${wide} ${out}; const ${wide} ${first} = ${left}; const ${wide} ${second} = ${right}; const ${wide} ${mod} = ${modulus}; ${RUNTIME_NAME}_u256_sub_mod(&${out}, &${first}, &${second}, &${mod}); ${out}; })`;
  }

  widen(value: string, as: SemanticType): string {
    // A whole number widened into a wide number is the word it is in the low
    // limb and nothing above it, which is the one copy of that every backend
    // shares. A cast from a scalar to a struct is not C at all. Widening into
    // the signed wide number sign-extends; widening into the unsigned one
    // zero-extends.
    const out = `blaze_wide_${(this.builds += 1)}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    return `({ ${signed ? "blaze_i256" : "blaze_u256"} ${out}; ${RUNTIME_NAME}_${signed ? "i256_from_i64" : "u256_from_u64"}(&${out}, (${signed ? "int64_t" : "uint64_t"})(${value})); ${out}; })`;
  }

  wideCompare(op: string, left: string, right: string, as: SemanticType): string {
    // The kernel walks the four limbs from the top down, so a pair of wide
    // numbers is ordered by a call rather than by an operator C does not have.
    // The signed kernel orders by sign first; the unsigned one by magnitude.
    const kernel = op === "eq" || op === "ne" ? "equal" : "less";
    const first = `blaze_wide_left_${(this.builds += 1)}`;
    const second = `blaze_wide_right_${(this.builds += 1)}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    const test = `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_${kernel}(&${first}, &${second})`;
    // `gt` and `le` swap the operands: `a > b` is `b < a`, `a <= b` is `!(b < a)`.
    // `ge` and `ne` flip the sense: `a >= b` is `!(a < b)`, `a != b` is `!(a == b)`.
    const flip = op === "ne" || op === "ge" || op === "le" ? "!" : "";
    const swap = op === "gt" || op === "le";
    return (
      `({ const ${wide} ${first} = ${swap ? right : left}; ` +
      `const ${wide} ${second} = ${swap ? left : right}; ${flip}${test}; })`
    );
  }

  wideUnary(op: string, operand: string, as: SemanticType): string {
    // A complement is the only one of its operations a wide number has: the
    // answer of a negation is below zero, and the validator refuses that before
    // it ever reaches a driver. The signed wide number does hold below zero, so
    // `neg` of an `i256` is answered by the kernel too; for now only the
    // complement reaches here, and it is the same bits either way.
    if (op !== "bitNot") {
      throw driverError(`a wide number has no ${op}, and the kernel has no answer for it`);
    }
    const out = `blaze_wide_${(this.builds += 1)}`;
    const moved = `blaze_wide_moved_${this.builds}`;
    const signed = String(fieldOf(as,"kind")) === "primitive" && String(fieldOf(as,"name")) === "i256";
    const wide = signed ? "blaze_i256" : "blaze_u256";
    return (
      `({ ${wide} ${out}; const ${wide} ${moved} = ${operand}; ` +
      `${RUNTIME_NAME}_${signed ? "i256" : "u256"}_not(&${out}, &${moved}); ${out}; })`
    );
  }

  operator(op: string): string {
    try {
      return cOperator(op);
    } catch {
      throw driverError(`the driver cannot write ${op} down`);
    }
  }

  escape(name: string): string {
    return cEscape(name, RESERVED);
  }
}

/** Emits the C driver for a program. The driver is compiler code. */
export function generateProgramDriver(
  program: SemanticProgram,
  includeHttpHeader: boolean = false,
  lowering: BackendKind = "c",
  includeSqliteHeader: boolean = false,
  loweredElsewhere: ReadonlySet<string> = new Set(),
  sharedWithObjects: ReadonlySet<string> = new Set(),
): string {
  return generateProgramSource(
    program,
    new CDriver(
      includeHttpHeader,
      lowering,
      includeSqliteHeader,
      fieldOf(rulesFor(String(fieldOf(program,"language"))),"style") as TextStyle,
      loweredElsewhere,
      sharedWithObjects,
    ),
    loweredElsewhere,
  );
}

export interface ProgramDriverRequest {
  /** How the C compiler is asked to build, from the project's mode. */
  mode: BuildMode;
  /**
   * What the program is built for, which decides the level of the link. With
   * `-flto` on it, gcc rebuilds every object of the program with the options of
   * this command, so a link that dropped the objective would deliver the
   * program at a level none of its objects were compiled at.
   */
  objective?: Objective;
  /** The machine the program is built for, which every object beside it agrees on. */
  target: TargetSpec;
  program: SemanticProgram;
  /** Directory the driver is written and linked in. */
  workDirectory: string;
  /** Object of every function of the program, in the order they compile. */
  objectPaths: string[];
  /** The compiler runtime object, when the build links one. */
  runtimeObjectPath?: string;
  /**
   * True when any object of the program, or the driver itself, carries a loop
   * the compiler proved its turns independent. It is what asks for threads at
   * the link: an object compiled with a pragma in it needs the runtime that
   * serves the pragma, and a program with no such object does not link one.
   */
  threads?: readonly Threading[];
  /** True when the program uses the HTTP runtime, so the driver includes its header. */
  includeHttpHeader?: boolean;
  /**
   * True when the HTTP runtime the program links speaks TLS, so the driver
   * links the TLS libraries beside it.
   */
  tls?: boolean;
  /**
   * The backend the functions of the program were lowered by. The driver
   * writes the bridge between the runtime and a handler the program
   * registered, and how a reference is carried is what the backend decides.
   */
  lowering?: BackendKind;
  /**
   * The symbols of the functions the program declares for itself that the
   * machine backend lowered into objects the driver links beside itself. The
   * driver declares them and calls them; it writes no definition of them,
   * because the one the object carries is the one the program runs.
   */
  loweredBodies?: readonly string[];
  /**
   * The symbols of the bodies that stayed in the driver and are called by an
   * object the machine backend wrote. The driver defines them, but the call
   * comes from another object file, so the definition the linker resolves to
   * is written with external linkage rather than as a function of this file.
   */
  sharedBodies?: readonly string[];
  /** True when the program uses SQLite, so the driver includes its header. */
  includeSqliteHeader?: boolean;
  /**
   * The objects of the libraries the program links beside the runtime: the
   * SQLite library, when the program uses SQLite.
   */
  libraryObjectPaths?: readonly string[];
  outputPath: string;
}

/** Writes and links the C driver. What it links is what the build verified. */
export async function buildProgramDriver(request: ProgramDriverRequest): Promise<Runner> {
  const workDirectory = String(fieldOf(request,"workDirectory"));
  const outputPath = String(fieldOf(request,"outputPath"));
  const program = fieldOf(request,"program");
  const target = fieldOf(request,"target") as TargetSpec;
  const driverPath = `${workDirectory}/program.c`;
  const lowered = new Set<string>();
  for (const body of listOf(fieldOf(request,"loweredBodies"))) lowered.add(String(body));
  const shared = new Set<string>();
  for (const body of listOf(fieldOf(request,"sharedBodies"))) shared.add(String(body));
  await writeFile(
    driverPath,
    generateProgramDriver(
      program as never,
      fieldOf(request,"includeHttpHeader"),
      String(fieldOf(request,"lowering") ?? "c") as BackendKind,
      fieldOf(request,"includeSqliteHeader"),
      lowered,
      shared,
    ),
    "utf8",
  );
  const inputs: string[] = [driverPath];
  for (const objectPath of fieldOf(request,"objectPaths") as string[]) inputs.push(objectPath);
  const runtimeObjectPath = fieldOf(request,"runtimeObjectPath") as string | undefined;
  if (runtimeObjectPath !== undefined) inputs.push(runtimeObjectPath);
  // A library the program uses is linked beside the runtime: it is a library
  // the program links, not a host the program runs on.
  for (const objectPath of listOf(fieldOf(request,"libraryObjectPaths"))) inputs.push(String(objectPath));
  // A program computes with the maths library, so the driver links it.
  // The driver holds the program's own top-level statements, so it is tuned
  // for the same machine as every function it links, which is what a caller
  // naming a cpu asked for and what an unnamed one would not get otherwise.
  //
  // The TLS libraries are linked only for a runtime that speaks TLS: a
  // program that serves plain HTTP carries no TLS library, so it neither
  // loads one before it runs nor carries one in its binary.
  const tlsLibraries = fieldOf(request,"tls") ? ["-lssl", "-lcrypto"] : [];
  // QNX keeps its socket calls in libsocket. Only the HTTP runtime asks for
  // them; a program without a server links no socket library.
  const socketLibraries = fieldOf(request,"includeHttpHeader") && String(fieldOf(target,"os")) === "qnx" ? ["-lsocket"] : [];
  const toolchain = toolchainForTarget(target);
  const linkOptions: string[] = ["-std=c11"];
  for (const option of linkOptionsFor(toolchain, String(fieldOf(request,"mode")) as never, fieldOf(request,"objective") as never)) linkOptions.push(option);
  for (const option of cTargetOptions(target)) linkOptions.push(option);
  for (const option of threadingOptionsFor(toolchain, listOf(fieldOf(request,"threads")) as never)) linkOptions.push(option);
  linkOptions.push("-o", outputPath);
  for (const input of inputs) linkOptions.push(input);
  linkOptions.push("-lm");
  if (runtimeObjectPath !== undefined) {
    linkOptions.push("-pthread");
    for (const library of tlsLibraries) linkOptions.push(library);
    for (const library of socketLibraries) linkOptions.push(library);
  }
  const command = compileCommand(toolchain, linkOptions);
  const result = run(String(fieldOf(command,"command")), fieldOf(command,"args") as readonly string[], { timeoutMs: 120_000 });
  if (fieldOf(result, "spawnError")) {
    throw driverError("the C compiler is not available", String(fieldOf(result,"spawnError")));
  }
  if (Number(fieldOf(result,"code")) !== 0) {
    throw driverError("the program driver did not link", `${fieldOf(result,"command")}\n${String(fieldOf(result,"stderr")).trim()}`);
  }
  return { command: outputPath, args: [] };
}