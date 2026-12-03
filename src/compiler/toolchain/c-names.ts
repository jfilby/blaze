import { CompilerError } from "../core/errors.ts";
/**
 * The C names a generated source cannot use for something of its own.
 *
 * Every C source the compiler writes puts a name the program chose into a
 * namespace the generated code already occupies: a parameter, a local, a field.
 * The generated side wins, because it is the side that has to be right, so a
 * name that is already taken is written down under a C name of its own instead.
 * The tables here say what is taken, and `cEscape` does the renaming, so the
 * driver and the test harness do it the same way.
 */

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

/** The keywords C reserves, complete: a generated source that writes a name down needs one. */
export const C_KEYWORDS: Record<string, true> = {
  // GNU C spellings accepted by the generated source's C compilers.
  asm: true,
  __asm: true,
  __asm__: true,
  __attribute: true,
  __attribute__: true,
  _Alignas: true,
  _Alignof: true,
  _Atomic: true,
  _Bool: true,
  _Complex: true,
  _Generic: true,
  _Imaginary: true,
  _Noreturn: true,
  _Static_assert: true,
  _Thread_local: true,
  auto: true,
  break: true,
  case: true,
  char: true,
  const: true,
  continue: true,
  default: true,
  do: true,
  double: true,
  else: true,
  enum: true,
  extern: true,
  float: true,
  for: true,
  goto: true,
  if: true,
  inline: true,
  int: true,
  long: true,
  register: true,
  restrict: true,
  return: true,
  short: true,
  signed: true,
  sizeof: true,
  static: true,
  struct: true,
  switch: true,
  typedef: true,
  union: true,
  unsigned: true,
  void: true,
  volatile: true,
  while: true,
};

/** The bit widths the <stdint.h> limit and type macros are named after. */
const STDINT_WIDTHS: readonly number[] = [8, 16, 32, 64];

/**
 * The identifiers the standard headers a generated source includes define.
 * `bool` is the `_Bool` of <stdbool.h> and `size_t` is a typedef, and either
 * one is a diagnostic the C compiler raises on source that runs.
 */
export function cHeaderNames(): Record<string, true> {
  const names: Record<string, true> = {};
  const take = (taken: readonly string[]): void => {
    for (const name of taken) names[name] = true;
  };
  // <stdbool.h>, and the typedefs of <stddef.h> and <stdint.h>.
  take(["bool", "true", "false", "__bool_true_false_are_defined"]);
  take(["size_t", "ssize_t", "ptrdiff_t", "wchar_t", "max_align_t", "nullptr_t"]);
  take(["intmax_t", "uintmax_t", "intptr_t", "uintptr_t"]);
  take(["div_t", "ldiv_t", "lldiv_t", "float_t", "double_t", "sig_atomic_t"]);
  // <stdio.h>, <stdlib.h> and <string.h>.
  take(["NULL", "EOF", "stdin", "stdout", "stderr"]);
  take(["BUFSIZ", "FILENAME_MAX", "FOPEN_MAX", "TMP_MAX", "L_tmpnam"]);
  take(["SEEK_SET", "SEEK_CUR", "SEEK_END", "_IOFBF", "_IOLBF", "_IONBF"]);
  take(["EXIT_SUCCESS", "EXIT_FAILURE", "RAND_MAX", "MB_CUR_MAX"]);
  // Functions declared by the standard headers included in generated C. A
  // program function called rename must not redeclare libc's rename with a
  // different return type.
  take([
    "remove", "rename", "tmpfile", "tmpnam", "fclose", "fflush", "fopen", "freopen", "setbuf", "setvbuf",
    "fprintf", "fscanf", "printf", "scanf", "snprintf", "sprintf", "sscanf", "vfprintf", "vfscanf", "vprintf", "vscanf", "vsnprintf", "vsprintf", "vsscanf",
    "fgetc", "fgets", "fputc", "fputs", "getc", "getchar", "putc", "putchar", "puts", "ungetc", "fread", "fwrite",
    "fgetpos", "fseek", "fsetpos", "ftell", "rewind", "clearerr", "feof", "ferror", "perror",
    "atof", "atoi", "atol", "atoll", "strtod", "strtof", "strtold", "strtol", "strtoll", "strtoul", "strtoull",
    "rand", "srand", "calloc", "free", "malloc", "realloc", "aligned_alloc", "abort", "atexit", "at_quick_exit", "exit", "quick_exit", "_Exit", "getenv", "system",
    "bsearch", "qsort", "abs", "labs", "llabs", "div", "ldiv", "lldiv", "mblen", "mbtowc", "wctomb", "mbstowcs", "wcstombs",
    "memcpy", "memmove", "strcpy", "strncpy", "strcat", "strncat", "memcmp", "strcmp", "strcoll", "strncmp", "strxfrm",
    "memchr", "strchr", "strcspn", "strpbrk", "strrchr", "strspn", "strstr", "strtok", "memset", "strerror", "strlen",
    "acos", "asin", "atan", "atan2", "cos", "sin", "tan", "acosh", "asinh", "atanh", "cosh", "sinh", "tanh",
    "exp", "exp2", "expm1", "frexp", "ilogb", "ldexp", "log", "log10", "log1p", "log2", "logb", "modf", "scalbn", "scalbln",
    "ceil", "fabs", "floor", "fmod", "trunc", "round", "lround", "llround", "nearbyint", "rint", "lrint", "llrint",
    "copysign", "nan", "nextafter", "nexttoward", "fdim", "fmax", "fmin", "fma", "pow", "sqrt", "cbrt", "hypot",
    "erf", "erfc", "lgamma", "tgamma", "isgreater", "isgreaterequal", "isless", "islessequal", "islessgreater", "isunordered",
    "fpclassify", "isfinite", "isinf", "isnan", "isnormal", "signbit",
  ]);
  // <ctype.h>, and the pthread declarations used by the runtime and driver.
  take([
    "isalnum", "isalpha", "isascii", "isblank", "iscntrl", "isdigit", "isgraph", "islower", "isprint", "ispunct", "isspace", "isupper", "isxdigit",
    "toascii", "tolower", "toupper",
  ]);
  take([
    "pthread_t", "pthread_attr_t", "pthread_mutex_t", "pthread_cond_t", "pthread_once_t", "pthread_rwlock_t", "pthread_key_t",
    "pthread_create", "pthread_join", "pthread_self", "pthread_mutex_init", "pthread_mutex_destroy", "pthread_mutex_lock", "pthread_mutex_unlock",
    "pthread_cond_init", "pthread_cond_destroy", "pthread_cond_wait", "pthread_cond_timedwait", "pthread_cond_signal", "pthread_cond_broadcast",
    "PTHREAD_MUTEX_INITIALIZER", "PTHREAD_COND_INITIALIZER", "PTHREAD_ONCE_INIT",
  ]);
  // The POSIX headers the runtime includes. A program function keeps its
  // source spelling unless it is in this table, and the runtime calls these by
  // their bare names: `stat`, `open` and `read` are the calls the runtime makes
  // while running the host services a program asks for. A source function
  // called `stat` that kept its name would take the runtime's `stat` call at
  // link time, so the file service would call the source function and the
  // source function the file service.
  take([
    // <unistd.h>
    "_exit", "access", "alarm", "chdir", "chown", "close", "dup", "dup2",
    "environ", "execl", "execle", "execlp", "execv", "execve", "execvp",
    "fchdir", "fchown", "fdatasync", "fork", "fpathconf", "fsync", "ftruncate",
    "getcwd", "getegid", "geteuid", "getgid", "getgroups", "gethostname",
    "getlogin", "getlogin_r", "getopt", "getopt_long", "getopt_long_only",
    "getpgid", "getpid", "getppid", "getsid", "getuid", "isatty", "lchown",
    "link", "linkat", "lockf", "lseek", "pathconf", "pause", "pipe", "pipe2",
    "pread", "pwrite", "read", "readlink", "readlinkat", "rmdir", "setegid",
    "seteuid", "setgid", "sethostname", "setpgid", "setpgrp", "setsid",
    "setuid", "sleep", "symlink", "symlinkat", "sync", "syncfs", "sysconf",
    "tcgetpgrp", "tcsetpgrp", "truncate", "ttyname", "ttyname_r", "unlink",
    "unlinkat", "usleep", "vfork", "write",
    // <sys/stat.h>
    "chmod", "fchmod", "fchmodat", "fstat", "fstatat", "futimens", "lstat",
    "mkdir", "mkdirat", "mkfifo", "mkfifoat", "mknod", "mknodat", "stat",
    "statx", "umask", "utimensat",
    // <dirent.h>
    "alphasort", "closedir", "dirfd", "fdopendir", "opendir", "readdir",
    "readdir_r", "rewinddir", "scandir", "seekdir", "telldir", "versionsort",
    // <fcntl.h>
    "creat", "fallocate", "fcntl", "flock", "open", "openat", "posix_fadvise",
    "posix_fallocate", "splice", "tee", "vmsplice", "copy_file_range",
    // <poll.h>
    "poll", "ppoll",
    // <signal.h>
    "bsd_signal", "gsignal", "kill", "killpg", "psiginfo", "psignal", "raise",
    "sigaction", "sigaddset", "sigaltstack", "sigblock", "sigdelset",
    "sigemptyset", "sigfillset", "sighold", "sigignore", "siginterrupt",
    "sigismember", "sigpause", "sigpending", "sigprocmask", "sigqueue",
    "sigrelse", "sigset", "sigsetmask", "sigstack", "sigsuspend", "sigtimedwait",
    "sigvec", "sigwait", "sigwaitinfo", "ssignal", "sysv_signal",
    // <sys/wait.h>
    "wait", "wait3", "wait4", "waitid", "waitpid",
    // <time.h>
    "asctime", "asctime_r", "clock", "clock_getcpuclockid", "clock_getres",
    "clock_gettime", "clock_nanosleep", "clock_settime", "ctime", "ctime_r",
    "difftime", "gmtime", "gmtime_r", "localtime", "localtime_r", "mktime",
    "nanosleep", "strftime", "strptime", "time", "timegm", "timelocal",
    "timespec_get", "timespec_getres", "timer_create", "timer_delete",
    "timer_getoverrun", "timer_gettime", "timer_settime", "tzset",
    // <stdlib.h> and <string.h> POSIX additions
    "drand48", "erand48", "initstate", "jrand48", "lrand48", "mkdtemp",
    "mkstemp", "mkstemps", "mrand48", "nrand48", "putenv", "random", "realpath",
    "setenv", "setstate", "srand48", "srandom", "strdup", "strndup", "unsetenv",
  ]);
  // <math.h>.
  take(["M_E", "M_LOG2E", "M_LOG10E", "M_LN2", "M_LN10", "M_PI", "M_PI_2", "M_PI_4"]);
  take(["M_1_PI", "M_2_PI", "M_2_SQRTPI", "M_SQRT2", "M_SQRT1_2"]);
  take(["INFINITY", "NAN", "HUGE_VAL", "HUGE_VALF", "HUGE_VALL"]);
  take(["FP_NAN", "FP_INFINITE", "FP_ZERO", "FP_SUBNORMAL", "FP_NORMAL", "MATH_ERRNO", "MATH_ERREXCEPT"]);
  // <stdint.h>: the limits that do not follow the width, and the families
  // that are named after it.
  take(["SIZE_MAX", "PTRDIFF_MIN", "PTRDIFF_MAX", "INTPTR_MIN", "INTPTR_MAX", "UINTPTR_MAX"]);
  take(["INTMAX_MIN", "INTMAX_MAX", "UINTMAX_MAX", "SIG_ATOMIC_MIN", "SIG_ATOMIC_MAX"]);
  take(["WCHAR_MIN", "WCHAR_MAX", "WINT_MIN", "WINT_MAX"]);
  for (const width of STDINT_WIDTHS) {
    take([
      `int${width}_t`,
      `uint${width}_t`,
      `int_least${width}_t`,
      `uint_least${width}_t`,
      `int_fast${width}_t`,
      `uint_fast${width}_t`,
      `INT${width}_MIN`,
      `INT${width}_MAX`,
      `UINT${width}_MAX`,
      `INT${width}_C`,
      `UINT${width}_C`,
      `INT_LEAST${width}_MIN`,
      `INT_LEAST${width}_MAX`,
      `UINT_LEAST${width}_MIN`,
      `UINT_LEAST${width}_MAX`,
      `INT_FAST${width}_MIN`,
      `INT_FAST${width}_MAX`,
      `UINT_FAST${width}_MIN`,
      `UINT_FAST${width}_MAX`,
    ]);
  }
  return names;
}

/**
 * The names the standard headers define as macros, which is the smaller half
 * of what they define and the half that matters in a struct.
 *
 * A struct member is in a namespace of its own, so a member named after a
 * typedef is C the compiler takes: `struct { double size_t; }` declares a
 * member and shadows nothing. A macro is not a name at all, it is a
 * substitution the preprocessor makes in the token stream, so `double bool;`
 * becomes `double _Bool;` and the C compiler turns the declaration away.
 */
export function cMacroNames(): Record<string, true> {
  const names: Record<string, true> = {};
  const take = (taken: readonly string[]): void => {
    for (const name of taken) names[name] = true;
  };
  // <stdbool.h> defines all of these.
  take(["bool", "true", "false", "__bool_true_false_are_defined"]);
  // <stdio.h>, <stdlib.h> and <math.h>.
  take(["NULL", "EOF", "stdin", "stdout", "stderr"]);
  take(["BUFSIZ", "FILENAME_MAX", "FOPEN_MAX", "TMP_MAX", "L_tmpnam"]);
  take(["SEEK_SET", "SEEK_CUR", "SEEK_END", "_IOFBF", "_IOLBF", "_IONBF"]);
  take(["EXIT_SUCCESS", "EXIT_FAILURE", "RAND_MAX", "MB_CUR_MAX"]);
  take(["PTHREAD_MUTEX_INITIALIZER", "PTHREAD_COND_INITIALIZER", "PTHREAD_ONCE_INIT"]);
  take(["M_E", "M_LOG2E", "M_LOG10E", "M_LN2", "M_LN10", "M_PI", "M_PI_2", "M_PI_4"]);
  take(["M_1_PI", "M_2_PI", "M_2_SQRTPI", "M_SQRT2", "M_SQRT1_2"]);
  take(["INFINITY", "NAN", "HUGE_VAL", "HUGE_VALF", "HUGE_VALL"]);
  take(["FP_NAN", "FP_INFINITE", "FP_ZERO", "FP_SUBNORMAL", "FP_NORMAL", "MATH_ERRNO", "MATH_ERREXCEPT"]);
  take(["fpclassify", "isfinite", "isinf", "isnan", "isnormal", "signbit"]);
  // <stdint.h>: the limits are macros and the width-named types are typedefs.
  take(["SIZE_MAX", "PTRDIFF_MIN", "PTRDIFF_MAX", "INTPTR_MIN", "INTPTR_MAX", "UINTPTR_MAX"]);
  take(["INTMAX_MIN", "INTMAX_MAX", "UINTMAX_MAX", "SIG_ATOMIC_MIN", "SIG_ATOMIC_MAX"]);
  take(["WCHAR_MIN", "WCHAR_MAX", "WINT_MIN", "WINT_MAX"]);
  for (const width of STDINT_WIDTHS) {
    take([
      `INT${width}_MIN`,
      `INT${width}_MAX`,
      `UINT${width}_MAX`,
      `INT${width}_C`,
      `UINT${width}_C`,
      `INT_LEAST${width}_MIN`,
      `INT_LEAST${width}_MAX`,
      `UINT_LEAST${width}_MIN`,
      `UINT_LEAST${width}_MAX`,
      `INT_FAST${width}_MIN`,
      `INT_FAST${width}_MAX`,
      `UINT_FAST${width}_MIN`,
      `UINT_FAST${width}_MAX`,
    ]);
  }
  return names;
}

/** Namespaces generated C owns; a source name may not enter them unchanged. */
const C_RESERVED_PREFIXES: readonly string[] = ["blaze_", "blaze_rt_"];

/** The compiler-owned namespace used for names that cannot be written as-is. */
const C_ESCAPE_PREFIX = "blaze_c_";

/** A fixed-width encoding, so distinct source strings have distinct spellings. */
function cNameHex(name: string): string {
  let hex = "";
  for (let index = 0; index < name.length; index += 1) {
    hex += name.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return hex;
}

/**
 * The C name a name from the program is written down under.
 *
 * Ordinary identifiers are preserved. A reserved name, a name in a compiler
 * namespace, a name in the escape namespace, or a name C cannot spell is
 * encoded under a prefix no ordinary source name can keep. Encoding the whole
 * original string makes the mapping injective: `rename` and `rename_`, or
 * `a-b` and `a_b`, cannot collapse to the same C name.
 */
export function cEscape(name: string, reserved: Readonly<Record<string, true>>): string {
  const ordinary = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
    !Object.hasOwn(reserved, name) &&
    !C_RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
    !name.startsWith(C_ESCAPE_PREFIX);
  if (ordinary) return name;
  const encoded = `${C_ESCAPE_PREFIX}${cNameHex(name)}`;
  let escaped = encoded;
  // A caller may reserve an encoded spelling too. The suffix stays inside the
  // escape namespace, which raw source names are forced out of above.
  while (Object.hasOwn(reserved, escaped)) escaped += "_";
  return escaped;
}

/**
 * How a user symbol is spelled in C and in the object file. The escaped name is
 * the ELF name too; an asm label back to the raw source name would let `rename`
 * capture libc or let `blaze_rt_*` capture the runtime at link time.
 */
// The headers are the same for every symbol of a build, so their names are
// collected once beside the keywords rather than once per function.
const SYMBOL_RESERVED: Readonly<Record<string, true>> = { ...C_KEYWORDS, ...cHeaderNames() };

export function cSymbolName(symbol: string): string {
  return cEscape(symbol, SYMBOL_RESERVED);
}

/** Kept for callers that used to append a raw-symbol asm label. */
export function cSymbolLabel(_symbol: string): string {
  return "";
}

/**
 * A struct member as C spells it. Sanitizing and keyword escaping are one
 * injective mapping: a quoted `a-b` does not collide with `a_b`, and `long`
 * does not collide with `long_`. Typedefs remain available as member names,
 * while keywords and header macros do not.
 */
// The names a member may not take are the language keywords and the C macros,
// and they are the same for every field of every object. Building that table
// once rather than per field is what makes writing the layouts of a whole
// program linear in its fields: the self-build's object tables are megabytes.
const MEMBER_RESERVED: Readonly<Record<string, true>> = { ...C_KEYWORDS, ...cMacroNames() };

export function cMemberName(name: string): string {
  return cEscape(name, MEMBER_RESERVED);
}

/**
 * How C spells what the IR states. The driver that runs a program and the
 * backend that lowers a function to C both write numbers, text and operators
 * this way, so the rules live here rather than being written twice and left to
 * drift.
 */

/**
 * A string as a C string literal, with everything in it escaped.
 *
 * `?` is escaped because a C compiler in a strict standard mode replaces the
 * trigraphs `??=`, `??!`, `??-` and the rest in translation phase 1, before the
 * source is even tokenised, and the generated C is built with `-std=c11`. A
 * program printing `really??!` would otherwise deliver a binary printing
 * `really|`, with no diagnostic: trigraph replacement is silent without
 * `-Wtrigraphs`.
 *
 * NUL is written `\000` and not `\0` because a C escape keeps consuming octal
 * digits: `\0` followed by `12` is one newline, not a NUL and a `12`.
 */
export function cStringLiteral(text: string): string {
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\?/g, "\\?")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r")
    .replace(/\0/g, "\\000");
  return `"${escaped}"`;
}

/** The operator the IR states, as C spells it. */
export /**
 * The whole numbers wider than an int, and the suffix that keeps a literal
 * written as one of them at that width. A C integer literal takes its width
 * from its own magnitude, so an i64 written as a bare `1` is an int: `1 << 62`
 * is a shift x86 masks to 5 bits, and the whole operator the resolver settled
 * on 64 bits is evaluated at 32. The suffix puts the width the resolver chose
 * back into the source the C compiler reads.
 */
const C_WIDE_INTEGERS: Record<string, { type: string; suffix: string; low: bigint; high: bigint }> = {
  i64: { type: "int64_t", suffix: "LL", low: -(2n ** 63n), high: 2n ** 63n - 1n },
  u64: { type: "uint64_t", suffix: "ULL", low: 0n, high: 2n ** 64n - 1n },
  usize: { type: "size_t", suffix: "ULL", low: 0n, high: 2n ** 64n - 1n },
  isize: { type: "intptr_t", suffix: "LL", low: -(2n ** 63n), high: 2n ** 63n - 1n },
};

/**
 * How wide an unsigned whole number is, where C spells one narrow enough that
 * a literal is not a `long long` whatever it holds.
 */
const UNSIGNED_WIDTHS: Record<string, number> = { u8: 8, u16: 16, u32: 32 };

/** The value an integer literal is, or null where the text is not one. */
export function integerLiteral(text: string): bigint | null {
  if (/^[+-]?0[xX]/.test(text)) {
    // BigInt takes the sign of a decimal literal only, so a negative
    // hexadecimal one is negated rather than converted with its sign.
    const negative = text.startsWith("-");
    const body = negative ? text.slice(1) : text;
    const clean = body.endsWith("n") ? body.slice(0, -1) : body;
    return (negative ? -1n : 1n) * BigInt(clean);
  }
  const clean = text.endsWith("n") ? text.slice(0, -1) : text;
  return /^[+-]?[0-9]+$/.test(clean) ? BigInt(clean) : null;
}

/** One number as the C type of the value it initializes. */
export function cLiteral(text: string, type: string): string {
  if (type === "bool") return text === "0" ? "false" : "true";
  // A wide number is written as the four limbs it is made of, least significant
  // first, because that is the shape the ABI gives it and the one the kernel
  // reads a pointer to. There is no C literal for the width: an initializer
  // list is the only spelling that says which limb is which, and a decimal
  // constant wide enough would be something the C compiler has never heard of.
  // A negative value is its two's complement limbs, which are the same bits
  // whether the type is read as signed or unsigned; only the struct name differs.
  if (type === "u256" || type === "i256") {
    const value = integerLiteral(text) ?? 0n;
    const limbs = [0, 1, 2, 3].map((limb) => `0x${((value >> BigInt(limb * 64)) & 0xffffffffffffffffn).toString(16)}ULL`);
    // Wrapped in a cast because a braced initializer is a statement rather than
    // an expression in C, and an initializer list is not something a ternary
    // arm or an argument may be written as.
    return `(${type === "i256" ? "blaze_i256" : "blaze_u256"}){${limbs.join(", ")}}`;
  }
  const width = UNSIGNED_WIDTHS[type];
  if (width !== undefined) {
    // A number the source wrote as a negative magnitude and a use settled at an
    // unsigned width is that many bits, not a negative int: `-1 >>> 1` reads
    // `-1` as the unsigned 32 bit number the language reads it as, and C reads
    // `-1` as a signed int and fills the shift with its sign.
    const magnitude = integerLiteral(text);
    if (magnitude !== null && magnitude < 0n) return `${(1n << BigInt(width)) + magnitude}U`;
  }
  const wide = C_WIDE_INTEGERS[type];
  if (wide !== undefined) {
    const value = integerLiteral(text);
    // The digits the value is, not the text it was written with: a literal the
    // language writes as a bigint carries the `n` that says so, and that is not
    // a suffix C knows.
    if (value !== null && value >= (fieldOf(wide, "low") as bigint) && value <= (fieldOf(wide, "high") as bigint)) return `${value.toString()}${String(fieldOf(wide, "suffix"))}`;
    // A value the type cannot hold as a magnitude is written as the bits it
    // is rather than as that magnitude: a decimal constant too large for any
    // signed type is not something C will read, and the bits are what the
    // width is about.
    if (value !== null) {
      const bits = value < 0n ? (1n << 64n) + value : value;
      return `(${String(fieldOf(wide, "type"))})0x${bits.toString(16)}ULL`;
    }
  }
  if (type !== "f32" && type !== "f64") return text;
  // A value that is not a number has no decimal to write, and the source writes
  // it as a word: `1 / 0` is `Infinity`, `0 / 0` is `NaN`, and a negative zero
  // keeps its sign in the text. C spells the three of them differently, and the
  // word the source used is a bare identifier there.
  if (text === "Infinity") return `${type === "f32" ? "INFINITY" : "HUGE_VAL"}`;
  if (text === "-Infinity") return `-${type === "f32" ? "INFINITY" : "HUGE_VAL"}`;
  if (text === "NaN") return "NAN";
  if (text === "-0") return "-0.0";
  if (/^[+-]?0[xX]/.test(text)) {
    // BigInt takes the sign of a decimal literal only, so a negative
    // hexadecimal one is negated rather than converted with its sign.
    const negative = text.startsWith("-");
    const digits = negative ? text.slice(1) : text;
    const value = BigInt(digits);
    return `${negative ? "-" : ""}${value.toString()}.0`;
  }
  // A whole number written without a point is an integer in C, and a value too
  // large for one cannot be written that way at all.
  return /^[+-]?[0-9]+$/.test(text) ? `${text}.0` : text;
}


const C_OPERATORS: Record<string, string> = {
  "+": "+",
  "-": "-",
  "*": "*",
  "/": "/",
  // A remainder is the one arithmetic operator the emitter's own table spells
  // that this one did not, so every function using `%` was refused here rather
  // than lowered.
  "%": "%",
  "<<": "<<",
  ">>": ">>",
  ">>>": ">>",
  "&": "&",
  "|": "|",
  "^": "^",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
  "==": "==",
  "!=": "!=",
};


/** The operator the IR states, or a refusal naming the one it cannot spell. */
export function cOperator(op: string): string {
  const written = C_OPERATORS[op];
  if (written === undefined) {
    throw new CompilerError("LinkError", "link", `C cannot spell the operator ${op}`, "", "", "", "");
  }
  return written;
}
