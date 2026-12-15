/**
 * The native implementation of the host services the compiler asks for.
 *
 * This file is compiled by Blaze together with the rest of the compiler: it
 * names no host module and no host object, only the operations the runtime's
 * host ABI answers. The Node compiler never loads it (package.json maps
 * `#host/platform` to `core/platform-node.ts`); the self-build maps the same
 * boundary here (blaze.toml), so the binary the compiler writes is made of
 * sources the frontend reads.
 *
 * The two implementations answer the same names. A file is read, a path is
 * joined, a child is started: what changes is the body behind the name, which
 * is what the boundary is for. Where a host has no answer the function says so
 * with the value the interface allows — no WebAssembly engine, no asynchronous
 * child — and the build falls back to the answer a native command has.
 *
 * The command line is the one place a native compiler needs a service an
 * ordinary program does not: it reads a project file, a flag and a directory as
 * texts, while a program the source runs reads its arguments as numbers. The
 * runtime carries both, and this adapter reads the text one.
 */

import type {
  BoundedCommand,
  DirectoryEntry,
  FileInfo,
  HostChild,
  HostSignal,
  HostSpawnOptions,
  WebAssemblyEngine,
} from "./platform.ts";

/* -------------------------------------------------------------------------- */
/* The command line                                                            */
/* -------------------------------------------------------------------------- */

/** The arguments this process was given, as the texts they are. */
function argumentTexts(): string[] {
  const found: string[] = [];
  const count = hostArgumentCount();
  for (let at = 0; at < count; at += 1) {
    found.push(hostArgument(at));
  }
  return found;
}

/* -------------------------------------------------------------------------- */
/* Paths                                                                       */
/* -------------------------------------------------------------------------- */

/** The separator a native path is written with. */
export const sep = "/";

/** A path with its empty and `.` parts taken out and its `..` parts folded. */
function normalizePath(path: string): string {
  if (path === "") return ".";
  const absolute = path.startsWith(sep);
  const parts = path.split(sep);
  const kept: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (kept.length > 0 && kept[kept.length - 1] !== "..") kept.pop();
      else if (!absolute) kept.push(part);
      continue;
    }
    kept.push(part);
  }
  const joined = kept.join(sep);
  if (absolute) return sep + joined;
  return joined === "" ? "." : joined;
}

/** A path with its empty and `.` parts taken out and its `..` parts folded. */
export function normalize(path: string): string {
  return normalizePath(path);
}

/** Two or three path parts joined and normalized. */
export function join(first: string, second: string): string {
  const parts: string[] = [];
  if (first !== "") parts.push(first);
  if (second !== "") parts.push(second);
  return normalizePath(parts.join(sep));
}

/** A path made absolute against the directory the process runs in. */
export function resolve(path: string): string {
  return path.startsWith(sep) ? normalizePath(path) : normalizePath(join(cwdPath(), path));
}

/** A path made absolute against a directory rather than the process's. */
export function resolveFrom(base: string, path: string): string {
  if (path.startsWith(sep)) return normalizePath(path);
  const root = base.startsWith(sep) ? normalizePath(base) : normalizePath(join(cwdPath(), base));
  return normalizePath(join(root, path));
}

/** The directory part of a path. */
export function dirname(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === sep) return sep;
  const cut = normalized.lastIndexOf(sep);
  if (cut < 0) return ".";
  if (cut === 0) return sep;
  return normalized.slice(0, cut);
}

/**
 * A compiled program has no freeze state: a contract value is the program's
 * own, and the backends that read it do not rewrite it.
 */
export function freezeValue(value: unknown): void {
  if (value === null) return;
}

/** The last part of a path. */
export function basename(path: string): string {
  const normalized = normalizePath(path);
  const cut = normalized.lastIndexOf(sep);
  const name = cut < 0 ? normalized : normalized.slice(cut + 1);
  return name === "" ? (normalized === sep ? sep : ".") : name;
}

/** The last part of a path, with the suffix taken off where it is there. */
export function basenameSuffix(path: string, suffix: string): string {
  const name = basename(path);
  if (suffix !== "" && name.endsWith(suffix) && name !== suffix) {
    return name.slice(0, name.length - suffix.length);
  }
  return name;
}

/** The extension of a path, including the dot, or the empty text. */
export function extname(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot);
}

/** Whether a path is absolute. */
export function isAbsolute(path: string): boolean {
  return path.startsWith(sep);
}

/** The path that reaches `to` from `from`. */
export function relative(from: string, to: string): string {
  const left = resolve(from).split(sep);
  const right = resolve(to).split(sep);
  let common = 0;
  while (common < left.length && common < right.length && left[common] === right[common]) {
    common += 1;
  }
  const up: string[] = [];
  for (let at = common; at < left.length; at += 1) {
    if (left[at] !== "") up.push("..");
  }
  const rest = right.slice(common).filter((part) => part !== "");
  return up.concat(rest).join(sep);
}

/**
 * The path operations the compiler names under `posix`.
 *
 * The calls are the compiler's own builtins — `posix.join`, `posix.dirname`,
 * `posix.normalize` and `posix.extname` — so the object carries the separator a
 * path is written with and nothing else: a function held in a field would be a
 * value the source only ever calls.
 */
export const posix = { sep };

/* -------------------------------------------------------------------------- */
/* Files                                                                       */
/* -------------------------------------------------------------------------- */

/** A host operation the filesystem refused, carrying a Node-shaped code. */
class HostRefusal extends Error {
  code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "Error";
    this.code = code;
  }
}

/** A host operation the filesystem refused, written loudly and stopped. */
function refused(operation: string, path: string, code?: string): void {
  const kind = code === undefined ? "EIO" : code;
  const message = `${operation} failed: ${path} (${kind})`;
  hostWriteError(`${message}\n`);
  throw new HostRefusal(message, kind);
}

/** The Node code a missing read or write path names. */
function missingCode(path: string): string {
  return existsSync(path) ? "EACCES" : "ENOENT";
}

/** The text of a file, as the mode asks. */
export async function readFile(path: string, _mode?: string): Promise<string> {
  if (isDirectoryPath(path)) refused("read", path, "EISDIR");
  if (!existsSync(path)) refused("read", path, "ENOENT");
  return readTextFile(path, "utf8");
}

/** Puts a file on the disk rather than in the page cache. */
export async function syncFile(path: string): Promise<void> {
  if (fs.fsyncPath(path) === 0) refused("sync", path, missingCode(path));
}

/** A file written with the text, replacing what it held. */
export async function writeFile(path: string, text: string, _mode?: string): Promise<void> {
  writeFileSync(path, text, "utf8");
}

/** A file appended to, making it where it is not there yet. */
export async function appendFile(path: string, text: string, _mode?: string): Promise<void> {
  const written = appendPath(path, text);
  // An empty append writes no bytes and still makes the file where it is not
  // there; a zero answer is a failure only where the file is not there after.
  if (written === 0 && !existsSync(path)) refused("append", path, missingCode(path));
}

/** The text of a file, read without a child process. */
export function readFileSync(path: string, _mode?: string): string {
  if (isDirectoryPath(path)) refused("read", path, "EISDIR");
  if (!existsSync(path)) refused("read", path, "ENOENT");
  return readTextFile(path, "utf8");
}

/** Writes a file without a child process. */
export function writeFileSync(path: string, text: string, _mode?: string): void {
  if (fs.writeFileSync(path, text) === 0) {
    const code = isDirectoryPath(path) ? "EISDIR" : missingCode(path);
    refused("write", path, code);
  }
}

/** Whether the path names anything. */
export function existsSync(path: string): boolean {
  return fs.existsSync(path) !== 0;
}

/** The names of the entries directly inside a directory. */
export function readdir(path: string): string[] {
  const names: string[] = [];
  const count = fs.dirCountSync(path);
  if (count < 0) {
    const code = !existsSync(path) ? "ENOENT" : !isDirectoryPath(path) ? "ENOTDIR" : "EACCES";
    refused("read directory", path, code);
  }
  for (let at = 0; at < count; at += 1) names[names.length] = fs.dirNameSync(path, at);
  return names;
}

/** The entries of a directory, each with the two questions about it. */
export async function readdirEntries(path: string): Promise<DirectoryEntry[]> {
  const found: DirectoryEntry[] = [];
  const count = fs.dirCountSync(path);
  if (count < 0) {
    const code = !existsSync(path) ? "ENOENT" : !isDirectoryPath(path) ? "ENOTDIR" : "EACCES";
    refused("read directory", path, code);
  }
  for (let at = 0; at < count; at += 1) {
    const name = fs.dirNameSync(path, at);
    const directory = fs.dirIsDirSync(path, at) !== 0;
    found.push({
      name,
      isFile: (): boolean => !directory,
      isDirectory: (): boolean => directory,
    });
  }
  return found;
}

/** Whether a path names a directory. */
export function isDirectoryPath(path: string): boolean {
  return fs.fileKindSync(path) === 2;
}

/** Whether a path names a file rather than a directory. */
export function isFilePath(path: string): boolean {
  return fs.fileKindSync(path) === 1;
}

/** What a file is: its size in bytes, and whether it is a file or a directory. */
export async function stat(path: string): Promise<FileInfo> {
  const kind = fs.fileKindSync(path);
  if (kind === 0) refused("stat", path, missingCode(path));
  return {
    size: fs.fileSizeSync(path),
    isFile: (): boolean => kind === 1,
    isDirectory: (): boolean => kind === 2,
  };
}

/**
 * What a path is, or null where it is not there. The runtime's kind service
 * answers zero for a path that is not there, so the absence is the answer
 * rather than a raise: a build that checks a cache entry it has not made yet
 * reads the miss and makes the entry.
 */
export async function statOrNull(path: string): Promise<FileInfo | null> {
  const kind = fs.fileKindSync(path);
  if (kind === 0) return null;
  return {
    size: fs.fileSizeSync(path),
    isFile: (): boolean => kind === 1,
    isDirectory: (): boolean => kind === 2,
  };
}

/** A directory and the directories above it. */
export async function mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
  if (fs.mkdirSync(path, options !== undefined && options.recursive === true ? 1 : 0) === 0) {
    const recursive = options !== undefined && options.recursive === true;
    const code = existsSync(path) ? "EEXIST" : !recursive && !existsSync(dirname(path)) ? "ENOENT" : "EACCES";
    refused("make directory", path, code);
  }
}

/** A directory made for one writer, named by the prefix and a unique suffix. */
export async function mkdtemp(prefix: string): Promise<string> {
  // The prefix is a path, as Node's mkdtemp reads it: an absolute prefix names
  // an absolute path, and a relative one is made relative to the process's own
  // directory. A directory that cannot be made is a refusal, not a path that
  // nothing made.
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const path = `${prefix}${processIdText()}-${attempt}`;
    if (fs.mkdirSync(path, 0) !== 0) return path;
  }
  refused("make temporary directory", prefix, "EEXIST");
  return prefix;
}

/** A file copied to another path. */
export async function copyFile(from: string, to: string): Promise<void> {
  if (fs.copyFileSync(from, to) === 0) refused("copy", to, !existsSync(from) ? "ENOENT" : "EACCES");
}

/** A file or directory moved to another path. */
export async function rename(from: string, to: string): Promise<void> {
  if (fs.renameSync(from, to) === 0) refused("rename", to, !existsSync(from) ? "ENOENT" : "EACCES");
}

/** A file or directory removed. */
export async function rm(path: string, recursive: boolean, force: boolean): Promise<void> {
  // `force` removes a path that is not there as the success it is: a build
  // cleans a work directory that a previous step may already have emptied.
  if (force && !existsSync(path)) return;
  if (!existsSync(path)) refused("remove", path, "ENOENT");
  if (fs.rmSync(path, recursive ? 1 : 0) === 0) refused("remove", path, "EACCES");
}

/**
 * A file the compiler opened, and the two things it does with it: writes it
 * through to the disk and closes it. A native handle is the path itself: the
 * sync service opens the file and flushes it, and closing is nothing.
 */
export interface FileHandle {
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Opens a file as the handle above. */
export async function open(path: string, _mode: string): Promise<FileHandle> {
  return {
    sync: async (): Promise<void> => {
      if (fs.fsyncPath(path) === 0) refused("sync", path, missingCode(path));
    },
    close: async (): Promise<void> => {
      return;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* The process and its host                                                    */
/* -------------------------------------------------------------------------- */

/** The operating system this compiler is running on. */
export function hostPlatform(): string {
  return os.platform();
}

/** The architecture this compiler is running on. */
export function hostArchitecture(): string {
  return os.arch();
}

/** The process id, which names the temporary files of one writer. */
export function processId(): number {
  return hostProcessId();
}

/** The id as the text a temporary name carries. */
function processIdText(): string {
  return `${processId()}`;
}

/** A clock that only moves forward, in nanoseconds. */
export function monotonicTimeNs(): bigint {
  return process.hrtime.bigint();
}

/** The variables the host process was given. */
export function hostEnvironment(): Readonly<Record<string, string | undefined>> {
  const found: Record<string, string | undefined> = {};
  const count = env.count();
  for (let at = 0; at < count; at += 1) {
    const item = env.at(at);
    const cut = item.indexOf("=");
    if (cut <= 0) continue;
    found[item.slice(0, cut)] = item.slice(cut + 1);
  }
  return found;
}

/** The directory above `start` that holds `marker`, or the empty text. */
function findUp(start: string, marker: string): string {
  let directory = normalizePath(start);
  for (;;) {
    if (existsSync(join(directory, marker))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return "";
    directory = parent;
  }
}

/** The repository root above `start`: the vendored deps and the compiler project beside them. */
function findDataRoot(start: string): string {
  let directory = normalizePath(start);
  for (;;) {
    if (existsSync(join(directory, "deps")) && existsSync(join(directory, join("src", "compiler", "blaze.toml")))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return "";
    directory = parent;
  }
}

/**
 * The directory a build reads its vendored sources from.
 *
 * The environment names it, or it is the directory above the running program
 * that holds `deps`. A program installed away from its sources answers the
 * empty text and the build refuses: a root found from the process's directory
 * is a fingerprint and an object cache of whatever program happened to be run
 * beside it, and a wrong root that is loud fails one run where a quiet one
 * poisons every cache entry it touches.
 */
export function compilerDataRoot(): string {
  const named = envGet("BLAZE_DATA_ROOT");
  if (named !== undefined && named !== "") return resolve(named);
  const executable = hostExecPath();
  if (executable !== "") {
    const beside = findDataRoot(dirname(executable));
    if (beside !== "") return beside;
  }
  // A binary copied away from its tree still has the process's directory when
  // that directory is the repository: the markers are what make it the right
  // root, and a directory without them answers nothing rather than being taken
  // as one.
  return findDataRoot(process.cwd());
}

/** The compiler's own source package, which its fingerprint walks. */
export function compilerSourceRoot(): string {
  const named = envGet("BLAZE_SOURCE_ROOT");
  if (named !== undefined && named !== "") return resolve(named);
  const executable = hostExecPath();
  if (executable !== "") {
    const beside = findUp(dirname(executable), join("core", "version.ts"));
    if (beside !== "") return beside;
  }
  return findUp(process.cwd(), join("core", "version.ts"));
}

/** The temporary directory the host provides. */
export function tmpdir(): string {
  return os.tmpdir();
}

/** How many processors the host makes available. */
export function availableParallelism(): number {
  const count = os.cpuCount();
  return count > 0 ? count : 1;
}

/** The processors the host makes available, as the model a fingerprint reads. */
export function cpus(): { model: string }[] {
  // The object cache key includes the model, and the Node host answers the
  // processor's own name. `/proc/cpuinfo` is where Linux keeps it; a host
  // without one answers the architecture rather than a name it does not know.
  if (fs.existsSync("/proc/cpuinfo")) {
    const text = readTextFile("/proc/cpuinfo", "utf8");
    for (const line of text.split("\n")) {
      if (!line.startsWith("model name")) continue;
      const cut = line.indexOf(":");
      if (cut >= 0) return [{ model: line.slice(cut + 1).trim() }];
    }
  }
  return [{ model: hostArchitecture() }];
}

/** A wait of the milliseconds the call names. */
export async function sleep(milliseconds: number): Promise<void> {
  sleepMs(milliseconds);
}

/** The wait the host offers under the timer's name. */
export function setTimeout(milliseconds: number): Promise<void> {
  return sleep(milliseconds);
}

/** A wait that is already over has nothing to clear. */
export function clearTimeout(_handle: unknown): void {
  return;
}

/**
 * A repeating tick, which a native command has no scheduler to run.
 *
 * The title animation asks for one; the output it writes is the frame the
 * build settles on, and a build that has nothing else to do is not kept
 * running for a spinner. The handle is zero because there is no timer to stop.
 */
export function setInterval(_tick: () => void, _milliseconds: number): number {
  return 0;
}

/** Stops a tick the native host never scheduled. */
export function clearInterval(_handle: unknown): void {
  return;
}

/** A random UUID, which a build record carries. */
export function randomUUID(): string {
  return crypto.randomUUID();
}

/**
 * The WebAssembly engine this process has, or null where it has none.
 *
 * A native command carries no engine: the boundary check asks a child process
 * instead, which is the answer the interface allows for one.
 */
export function webAssemblyEngine(): WebAssemblyEngine | null {
  return null;
}

/** A native compiler has no child with a WebAssembly engine to ask. */
export function hostWasmFallback(): boolean {
  return false;
}

/** The text a file URL names, percent escapes read. */
export function fileURLToPath(url: string): string {
  const prefix = "file://";
  const body = url.startsWith(prefix) ? url.slice(prefix.length) : url;
  const parts = body.split("%");
  let text = parts[0] ?? "";
  for (let at = 1; at < parts.length; at += 1) {
    const part = parts[at] ?? "";
    const code = Number.parseInt(part.slice(0, 2), 16);
    text += String.fromCodePoint(code);
    text += part.slice(2);
  }
  return text;
}

/* -------------------------------------------------------------------------- */
/* Hashing                                                                     */
/* -------------------------------------------------------------------------- */

/** The hasher a chain reads: the runtime answers the digest. */
export interface Hash {
  update(text: string, encoding?: string): Hash;
  digest(encoding: string): string;
}

/**
 * The hasher the chain reads.
 *
 * A call of `createHash("sha256")` is lowered by the compiler to the runtime's
 * hasher, so the chain above never reaches this body: it is here because the
 * boundary exports the name, and a host that answered no hasher would not be
 * the interface the Node implementation answers.
 */
export function createHash(algorithm: string): Hash {
  throw new Error(`the ${algorithm} hasher is the runtime's own`);
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/** What a completed command answers, in the shape the caller reads. */
export interface CommandResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error: { code?: string; message?: string } | null;
}

/** The name Node gives an errno the runtime answers as a number. */
function errnoName(errnum: number): string {
  if (errnum === 1) return "EPERM";
  if (errnum === 2) return "ENOENT";
  if (errnum === 3) return "ESRCH";
  if (errnum === 4) return "EINTR";
  if (errnum === 5) return "EIO";
  if (errnum === 6) return "ENXIO";
  if (errnum === 7) return "E2BIG";
  if (errnum === 8) return "ENOEXEC";
  if (errnum === 9) return "EBADF";
  if (errnum === 10) return "ECHILD";
  if (errnum === 11) return "EAGAIN";
  if (errnum === 12) return "ENOMEM";
  if (errnum === 13) return "EACCES";
  if (errnum === 14) return "EFAULT";
  if (errnum === 16) return "EBUSY";
  if (errnum === 17) return "EEXIST";
  if (errnum === 18) return "EXDEV";
  if (errnum === 19) return "ENODEV";
  if (errnum === 20) return "ENOTDIR";
  if (errnum === 21) return "EISDIR";
  if (errnum === 22) return "EINVAL";
  if (errnum === 23) return "ENFILE";
  if (errnum === 24) return "EMFILE";
  if (errnum === 25) return "ENOTTY";
  if (errnum === 26) return "ETXTBSY";
  if (errnum === 27) return "EFBIG";
  if (errnum === 28) return "ENOSPC";
  if (errnum === 29) return "ESPIPE";
  if (errnum === 30) return "EROFS";
  if (errnum === 31) return "EMLINK";
  if (errnum === 32) return "EPIPE";
  if (errnum === 33) return "EDOM";
  if (errnum === 34) return "ERANGE";
  if (errnum === 35) return "EDEADLK";
  if (errnum === 36) return "ENAMETOOLONG";
  if (errnum === 37) return "ENOLCK";
  if (errnum === 38) return "ENOSYS";
  if (errnum === 39) return "ENOTEMPTY";
  if (errnum === 40) return "ELOOP";
  if (errnum === 42) return "ENOMSG";
  if (errnum === 43) return "EIDRM";
  if (errnum === 60) return "ENOSTR";
  if (errnum === 61) return "ENODATA";
  if (errnum === 62) return "ETIME";
  if (errnum === 63) return "ENOSR";
  if (errnum === 67) return "ENOLINK";
  if (errnum === 71) return "EPROTO";
  if (errnum === 72) return "EMULTIHOP";
  if (errnum === 74) return "EBADMSG";
  if (errnum === 75) return "EOVERFLOW";
  if (errnum === 84) return "EILSEQ";
  if (errnum === 88) return "ENOTSOCK";
  if (errnum === 89) return "EDESTADDRREQ";
  if (errnum === 90) return "EMSGSIZE";
  if (errnum === 91) return "EPROTOTYPE";
  if (errnum === 92) return "ENOPROTOOPT";
  if (errnum === 93) return "EPROTONOSUPPORT";
  if (errnum === 95) return "ENOTSUP";
  if (errnum === 97) return "EAFNOSUPPORT";
  if (errnum === 98) return "EADDRINUSE";
  if (errnum === 99) return "EADDRNOTAVAIL";
  if (errnum === 100) return "ENETDOWN";
  if (errnum === 101) return "ENETUNREACH";
  if (errnum === 102) return "ENETRESET";
  if (errnum === 103) return "ECONNABORTED";
  if (errnum === 104) return "ECONNRESET";
  if (errnum === 105) return "ENOBUFS";
  if (errnum === 106) return "EISCONN";
  if (errnum === 107) return "ENOTCONN";
  if (errnum === 110) return "ETIMEDOUT";
  if (errnum === 111) return "ECONNREFUSED";
  if (errnum === 113) return "EHOSTUNREACH";
  if (errnum === 114) return "EALREADY";
  if (errnum === 115) return "EINPROGRESS";
  if (errnum === 116) return "ESTALE";
  if (errnum === 122) return "EDQUOT";
  if (errnum === 125) return "ECANCELED";
  return `E${errnum}`;
}

/** The name Node gives a signal the runtime answers as a number. */
function signalName(number: number): string | null {
  if (number === 0) return null;
  if (number === 1) return "SIGHUP";
  if (number === 2) return "SIGINT";
  if (number === 3) return "SIGQUIT";
  if (number === 4) return "SIGILL";
  if (number === 5) return "SIGTRAP";
  if (number === 6) return "SIGABRT";
  if (number === 7) return "SIGBUS";
  if (number === 8) return "SIGFPE";
  if (number === 9) return "SIGKILL";
  if (number === 10) return "SIGUSR1";
  if (number === 11) return "SIGSEGV";
  if (number === 12) return "SIGUSR2";
  if (number === 13) return "SIGPIPE";
  if (number === 14) return "SIGALRM";
  if (number === 15) return "SIGTERM";
  if (number === 16) return "SIGSTKFLT";
  if (number === 17) return "SIGCHLD";
  if (number === 18) return "SIGCONT";
  if (number === 19) return "SIGSTOP";
  if (number === 20) return "SIGTSTP";
  if (number === 21) return "SIGTTIN";
  if (number === 22) return "SIGTTOU";
  if (number === 23) return "SIGURG";
  if (number === 24) return "SIGXCPU";
  if (number === 25) return "SIGXFSZ";
  if (number === 26) return "SIGVTALRM";
  if (number === 27) return "SIGPROF";
  if (number === 28) return "SIGWINCH";
  if (number === 29) return "SIGIO";
  if (number === 30) return "SIGPWR";
  if (number === 31) return "SIGSYS";
  return `SIG${number}`;
}

/** The environment a command is started with, as the pairs the runtime sets. */
function applyEnvironment(handle: number, environment: Readonly<Record<string, string | undefined>> | undefined): void {
  if (environment === undefined) return;
  for (const name of Object.keys(environment)) {
    const value = environment[name];
    if (value === undefined) continue;
    exec.env(handle, name, value);
  }
}

/** One command run to completion, in the shape `core/process.ts` reads. */
/** One command result, with the values it holds. */
function commandResultOf(
  status: number | null,
  signal: string | null,
  stdout: string,
  stderr: string,
  errorCode: string,
  errorMessage: string,
): CommandResult {
  return {
    status,
    signal,
    stdout,
    stderr,
    error: errorCode === "" ? null : { code: errorCode, message: errorMessage },
  };
}

export function spawnSync(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  input: string | undefined,
  timeoutMs: number | undefined,
  _killSignal: string,
  _maxBufferBytes: number,
): CommandResult {
  const handle = exec.new();
  exec.arg(handle, command);
  for (const argument of args) exec.arg(handle, argument);
  // An empty directory is no directory: a child that chdirs to "" answers
  // ENOENT, which reads as a command that could not be started at all.
  if (cwd !== undefined && cwd !== "") exec.cwd(handle, cwd);
  applyEnvironment(handle, env);
  if (input !== undefined) exec.input(handle, input);
  exec.maxOutput(handle, _maxBufferBytes);
  const timeout = timeoutMs === undefined ? 0 : timeoutMs;
  const code = exec.run(handle, timeout);
  const stdout = exec.stdout(handle);
  const stderr = exec.stderr(handle);
  const errnum = exec.errno(handle);
  const timedOut = exec.timedOut(handle) !== 0;
  const signalNumber = exec.signal(handle);
  exec.free(handle);
  const signal = signalName(signalNumber);
  const status = code < 0 ? null : code;
  if (timedOut) {
    return commandResultOf(null, signal, stdout, stderr, "ETIMEDOUT", "the command was stopped at its deadline");
  }
  if (errnum === 105) {
    return commandResultOf(null, signal, stdout, stderr, "ENOBUFS", "the command wrote more than the buffer allows");
  }
  if (errnum !== 0) {
    return commandResultOf(null, signal, stdout, stderr, errnoName(errnum), "the command could not be started");
  }
  return commandResultOf(status, signal, stdout, stderr, "", "");
}

/** The line a bounded run writes when the program itself is not there. */
const MISSING_PROGRAM = "blaze: no such program: ";

/** The command that runs a program with a bounded heap. */
function boundedCommand(command: string, args: readonly string[], bytes: number): BoundedCommand {
  // A native child has no heap of its own to be measured by the runtime, so the
  // program is started by a shell that bounds it before `exec`, exactly as the
  // Node host starts one. A shell that cannot bound the heap is a refusal, and
  // a program that is not there writes the prefix the caller reads.
  const kilobytes = Math.max(1, Math.floor(bytes / 1024));
  return {
    command: "/bin/sh",
    args: [
      "-c",
      [
        `ulimit -d ${kilobytes} 2>/dev/null || { echo "blaze: this shell cannot bound the memory of a program" >&2; exit 125; }`,
        `command -v "$0" >/dev/null 2>&1 || { echo "${MISSING_PROGRAM}$0" >&2; exit 127; }`,
        `exec "$0" "$@"`,
      ].join("\n"),
      command,
      ...args,
    ],
    missing: MISSING_PROGRAM,
  };
}

/** The arguments the command was given, after the program and script names. */
export function hostArguments(): readonly string[] {
  return argumentTexts();
}

/** Whether the output stream is a terminal, which a title may decorate. */
export function hostStdoutIsTTY(): boolean {
  return streamIsTTY(1) !== 0;
}

/** Writes to the output stream, as it is given. */
export function hostWriteOut(text: string): void {
  stdoutWrite(text);
}

/** Writes to the error stream, as it is given. */
export function hostWriteError(text: string): void {
  process.stderr.write(text);
}

/** The directory the process runs in. */
export function hostCwd(): string {
  return process.cwd();
}

/** Sets the status the process leaves with. */
export function hostSetExitCode(code: number): void {
  setExitCode(code);
}

/** The answer to one question, or undefined when there is nobody to ask. */
export function hostAsk(question: string): string {
  // Node answers nothing when there is no terminal to ask, so a build under a
  // pipe does not consume the next line of it and does not block on a prompt.
  if (streamIsTTY(0) === 0) return "";
  stdoutWrite(question);
  const answer = readLine();
  return answer === undefined ? "" : answer;
}

/** A detach that has nothing to detach: the native process owns no handlers. */
function noDetach(): void {
  return;
}

/** Calls the handler when the process exits; the native host has no exit hook. */
export function hostOnExit(_handler: () => void): () => void {
  return noDetach;
}

/** Calls the handler once for a signal; the native host has no signal hook. */
export function hostOnSignal(_signal: HostSignal, _handler: () => void): () => void {
  return noDetach;
}

/** The native host has no signal of its own to raise again. */
export function hostRaiseSignal(_signal: HostSignal): void {
  return;
}

/** The path the operating system started this program by. */
export function hostExecPath(): string {
  return process.execPath;
}

/** Whether the host can start a child without blocking the process. */
export function hostSpawnSupport(): boolean {
  return false;
}

/** Starts a child the caller can wait on without blocking the process. */
export function hostSpawn(_command: string, _args: readonly string[], _options: HostSpawnOptions): HostChild {
  throw new Error("this host runs its children one after another");
}

/** The command that runs a program with a bounded heap. */
export function hostBoundHeap(command: string, args: readonly string[], bytes: number): BoundedCommand {
  return boundedCommand(command, args, bytes);
}

/* -------------------------------------------------------------------------- */
/* The command line reader                                                     */
/* -------------------------------------------------------------------------- */

/** The option table the compiler's command line states. */
interface OptionSpec {
  type: "string" | "boolean";
  short?: string;
}

/** What one command line parsed to. */
export interface ParsedArguments {
  values: Record<string, string | boolean>;
  positionals: string[];
}

/** The declaration of one short option, as its long name. */
function shortOptionKey(options: Record<string, OptionSpec>, short: string): string | undefined {
  for (const candidate of Object.keys(options)) {
    const declared = options[candidate] as unknown as Record<string, unknown> | undefined;
    const declaredShort = declared === undefined ? undefined : declared["short"];
    if (declaredShort !== undefined && String(declaredShort) === short) return candidate;
  }
  return undefined;
}

/** Whether a token after a value-taking option would be read as an option. */
function looksLikeOption(token: string): boolean {
  return token.startsWith("-") && token !== "-";
}

/**
 * Node's `parseArgs`, for the options the compiler's command line states.
 *
 * A long option is `--name value`, `--name=value` or, for a flag, `--name`;
 * a short option is `-h`, a cluster of flags `-vf` or a value option with its
 * value attached `-ox` or in the next token. The first positional and
 * everything after it are the command and its arguments, and `--` ends the
 * options.
 */
export function parseArgs(
  args: readonly string[],
  optionTable: Record<string, OptionSpec> | undefined,
): ParsedArguments {
  // Node's parseArgs keeps the values in a table with no prototype, so a
  // value option named `__proto__` is data rather than a prototype write.
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const positionals: string[] = [];
  let options: Record<string, OptionSpec> = {};
  if (optionTable !== undefined) options = optionTable;
  let at = 0;
  while (at < args.length) {
    const argument = args[at] as string;
    at += 1;
    if (argument === "--") {
      while (at < args.length) {
        positionals.push(args[at] as string);
        at += 1;
      }
      break;
    }
    if (!argument.startsWith("-") || argument === "-") {
      positionals.push(argument);
      continue;
    }
    if (argument.startsWith("--")) {
      const body = argument.slice(2);
      const equal = body.indexOf("=");
      const name = equal < 0 ? body : body.slice(0, equal);
      const inline = equal < 0 ? undefined : body.slice(equal + 1);
      const spec = Object.hasOwn(options, name) ? options[name] : undefined;
      if (spec === undefined) throw new Error(`unknown option ${argument}`);
      if (String((spec as unknown as Record<string, unknown>)["type"]) === "boolean") {
        if (inline !== undefined) throw new Error(`option ${argument} does not take a value`);
        values[name] = true;
        continue;
      }
      if (inline !== undefined) {
        values[name] = inline;
        continue;
      }
      if (at >= args.length) throw new Error(`option ${argument} needs a value`);
      const next = args[at] as string;
      if (looksLikeOption(next)) throw new Error(`option ${argument} has an ambiguous value`);
      values[name] = next;
      at += 1;
      continue;
    }
    const body = argument.slice(1);
    let index = 0;
    while (index < body.length) {
      const character = body.charAt(index);
      const key = shortOptionKey(options, character);
      if (key === undefined) throw new Error(`unknown option -${character}`);
      const spec = options[key] as unknown as Record<string, unknown>;
      if (String(spec["type"]) === "boolean") {
        values[key] = true;
        index += 1;
        continue;
      }
      const attached = body.slice(index + 1);
      if (attached !== "") {
        values[key] = attached;
        break;
      }
      if (at >= args.length) throw new Error(`option ${argument} needs a value`);
      const next = args[at] as string;
      if (looksLikeOption(next)) throw new Error(`option ${argument} has an ambiguous value`);
      values[key] = next;
      at += 1;
      break;
    }
  }
  return { values: values as unknown as Record<string, string | boolean>, positionals };
}
