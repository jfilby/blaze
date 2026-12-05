/**
 * The permanent object cache a self-build keeps.
 *
 * Its entries are content addressed by the C a function lowers to and the flags
 * it is compiled with. A cache is an optimization, so a missing, partial or
 * older entry is a miss and never a wrong object.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { objectCacheKey, readCachedObject, writeCachedObject } from "../core/object-cache.ts";
import { scratch } from "./scratch.ts";

test("an object is cached by the C it was built from", async () => {
  const directory = await scratch("blaze-object-cache-");
  const cache = join(directory, "cache");
  const object = join(directory, "c1.o");
  await writeFile(object, "the object", "utf8");
  const source = "double f(void) { return 1.0; }\n";
  const key = objectCacheKey({ source, target: "x86_64", mode: "debug" });
  assert.equal(await readCachedObject(cache, key), null, "an empty cache is a miss");
  await writeCachedObject(cache, key, object, 21);
  const cached = await readCachedObject(cache, key);
  assert.ok(cached !== null, "the entry is read back");
  assert.equal(cached.textSizeBytes, 21);
  assert.equal(await readFile(cached.objectPath, "utf8"), "the object");
  assert.deepEqual(
    (await readdir(cache)).sort(),
    [`${key}.json`, `${key}.o`],
    "the generated C is the key and is not stored beside the object",
  );
  assert.equal(
    await readCachedObject(cache, objectCacheKey({ source, target: "aarch64", mode: "debug" })),
    null,
    "another target is another object",
  );
});

test("a partial or older entry is a miss", async () => {
  const directory = await scratch("blaze-object-cache-partial-");
  const cache = join(directory, "cache");
  const key = objectCacheKey({ source: "int f(void) { return 1; }" });
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, `${key}.json`), JSON.stringify({ version: "1", key, textSizeBytes: 4 }), "utf8");
  assert.equal(await readCachedObject(cache, key), null, "metadata without an object is a miss");
  await writeFile(join(cache, `${key}.o`), "object", "utf8");
  await writeFile(join(cache, `${key}.c`), "source", "utf8");
  await writeFile(join(cache, `${key}.json`), JSON.stringify({ version: "0", key, textSizeBytes: 4 }), "utf8");
  assert.equal(await readCachedObject(cache, key), null, "an older entry format is a miss");
});

test("an entry from the older format keeps its object and drops its C", async () => {
  const directory = await scratch("blaze-object-cache-legacy-");
  const cache = join(directory, "cache");
  const key = objectCacheKey({ source: "int f(void) { return 1; }" });
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, `${key}.o`), "object", "utf8");
  await writeFile(join(cache, `${key}.c`), "source", "utf8");
  await writeFile(join(cache, `${key}.json`), JSON.stringify({ version: "1", key, textSizeBytes: 4 }), "utf8");
  const cached = await readCachedObject(cache, key);
  assert.ok(cached !== null, "the object is still the one the entry names");
  assert.deepEqual(
    (await readdir(cache)).sort(),
    [`${key}.json`, `${key}.o`],
    "the redundant C is removed when the entry is read",
  );
});
