/**
 * A permanent cache of lowered function objects.
 *
 * A self-build spends hours in `gcc`, one function at a time, and the next
 * attempt usually changes the frontend or the IR rather than the object a
 * function lowers to. The per-project store already keeps objects, but it is
 * keyed by the review fingerprint, so any compiler edit throws all of them away.
 *
 * This cache is keyed by what actually decides the object: the generated C of
 * the function, the flags and target it is compiled for, and the header and
 * runtime it is compiled against. A function whose C is byte-for-byte the same
 * as an earlier build's reuses that build's object; a function whose C changed
 * is compiled again. Entries are content addressed, so workers writing the same
 * function at the same time write the same bytes to the same name.
 *
 * The generated C is the key and is not stored beside the object. A build has
 * already written that C when it asks the cache: it is what the key was made
 * from, so reading a copy back would return the bytes the caller is holding.
 * Writing it once per object made the cache about forty times larger than the
 * objects it exists to hold.
 */

import { copyFile, createHash, existsSync, join, mkdir, processId, readFile, rename, rm, writeFile } from "./platform.ts";

/** What the cache knows about one object, once it has been read back. */
export interface CachedObject {
  /** Where the cached object is, which the caller copies into its work directory. */
  readonly objectPath: string;
  /** The size of the text the build delivers, which is the C or the assembly. */
  readonly textSizeBytes: number;
}

/** The version of the entry format, so an older file is a miss rather than a wrong object. */
const CACHE_VERSION = "1";

/**
 * The name one object is cached under.
 *
 * The parts are the generated C and everything the compile command adds to it.
 * They are hashed together rather than kept as a path because a function body is
 * far larger than a name, and because a digest is the same on every platform.
 */
export function objectCacheKey(parts: Record<string, unknown>): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(parts), "utf8");
  return hash.digest("hex");
}

/** A file the cache owns. A key is the whole name, so the directory is flat. */
function cacheFile(root: string, key: string, extension: string): string {
  return join(root, `${key}.${extension}`);
}

/**
 * An entry the cache holds whole, or null where any part of it is missing.
 *
 * A cache is an optimization and never a source of truth: a directory a machine
 * lost, a half-written file or a version from an older format is a miss, and the
 * build compiles the function as it would have without a cache. The metadata is
 * written last, so a crash midway through an entry cannot answer a partial one.
 */
export async function readCachedObject(root: string, key: string): Promise<CachedObject | null> {
  const metaPath = cacheFile(root, key, "json");
  const objectPath = cacheFile(root, key, "o");
  if (!existsSync(metaPath) || !existsSync(objectPath)) return null;
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    if (String(meta["version"]) !== CACHE_VERSION || String(meta["key"]) !== key) return null;
    // An entry written before the source was dropped still holds the C it was
    // built from. Nothing reads it now, so removing it is what reclaims the
    // space the old format took. A file that cannot be removed is a legacy
    // file rather than a broken entry, so the object is still a hit.
    const legacySource = cacheFile(root, key, "c");
    if (existsSync(legacySource)) {
      try {
        await rm(legacySource, false, true);
      } catch {
        // The cache remains readable even when the old copy stays on disk.
      }
    }
    return { objectPath, textSizeBytes: Number(meta["textSizeBytes"]) };
  } catch {
    return null;
  }
}

/**
 * Files one freshly built object under the key that names it.
 *
 * Each file is written under a temporary name and renamed into place, so a
 * reader sees the whole of a file or none of it. The metadata is last, which is
 * what makes the presence of that file the entry's commit. Two workers that
 * built the same function write identical bytes and the second rename is the
 * same answer over the first.
 */
export async function writeCachedObject(
  root: string,
  key: string,
  objectPath: string,
  textSizeBytes: number,
): Promise<void> {
  await mkdir(root, { recursive: true });
  const object = cacheFile(root, key, "o");
  const meta = cacheFile(root, key, "json");
  const temporary = join(root, `${key}.${String(processId())}`);
  await copyFile(objectPath, `${temporary}.o`);
  await rename(`${temporary}.o`, object);
  await writeFile(
    `${temporary}.json`,
    JSON.stringify({ version: CACHE_VERSION, key, textSizeBytes }),
    "utf8",
  );
  await rename(`${temporary}.json`, meta);
}
