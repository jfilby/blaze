/**
 * That the runtime's JSON reads a document as the language does and writes it
 * back as the language writes it.
 *
 * The compiler delivers a program that is compared against the source that
 * produced it, and a program that reads a document and writes it out is
 * compared through the runtime: the numbers a document holds come back as the
 * numbers the language writes, a string with an escape in it comes back as the
 * escapes the language uses, and a document read and written again is the same
 * document, which is what `JSON.stringify(JSON.parse(text))` is asked to be.
 *
 * The three things worth a test rather than a review are the ones that are not
 * obvious from the source: that the fast path a number is read through answers
 * the double the decimal names rather than a smaller one near it, that a text
 * is escaped by what the grammar reserves and not by what a program happened to
 * write, and that a number the formatter has been asked for once and again
 * answers the same thing the second time — the formatter keeps its answer, and
 * the keeping is what this checks it does not get wrong.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../core/process.ts";
import { runtimeHeaderSource, runtimeSourceSource } from "../runtime/abi.ts";
import { scratch } from "./scratch.ts";

test("the runtime reads a document and writes it back as the same document", async () => {
  const directory = await scratch("blaze-json-");
  await writeFile(join(directory, "blaze_rt.h"), runtimeHeaderSource());
  await writeFile(join(directory, "blaze_rt.c"), runtimeSourceSource("danger"));

  await writeFile(
    join(directory, "t.c"),
    `
  #include <stdint.h>
  #include <stdio.h>
  #include <string.h>
  #include "blaze_rt.h"

  static int failures = 0;

  static void expect(const char* what, const char* got, const char* wanted) {
    if (strcmp(got, wanted) == 0) return;
    printf("  %s\\n    got      %s\\n    expected %s\\n", what, got, wanted);
    failures += 1;
  }

  /* The document a text is read as, written back as a document. */
  static const char* round_trip(const char* json) {
    const BlazeValue parsed = blaze_rt_json_parse(blaze_value_c_text(json));
    return blaze_rt_to_text(blaze_rt_json_stringify_value(parsed));
  }

  static void expect_round_trip(const char* json, const char* wanted) {
    expect(json, round_trip(json), wanted);
  }

  /* A number is read as the double the decimal names, exactly. The values are
     the ones the C library answers for the same text, which is the answer a
     source program is compared against. */
  static void expect_number(const char* text, double wanted) {
    const double read = blaze_rt_to_number(blaze_dynamic_from_value(blaze_rt_json_parse(blaze_value_c_text(text))));
    if (memcmp(&read, &wanted, sizeof read) == 0) return;
    printf("  %s was read as %.20g and not %.20g\\n", text, read, wanted);
    failures += 1;
  }

  int main(void) {
    blaze_rt_initialize();

    /* A document comes back as the document it is. */
    expect_round_trip("{\\"a\\":1,\\"b\\":[true,false,null],\\"c\\":\\"x\\"}",
                      "{\\"a\\":1,\\"b\\":[true,false,null],\\"c\\":\\"x\\"}");
    expect_round_trip("{\\"n\\":12.5,\\"z\\":7.25,\\"s\\":99.99}", "{\\"n\\":12.5,\\"z\\":7.25,\\"s\\":99.99}");
    expect_round_trip("[[[[1]]],{\\"a\\":{\\"b\\":{\\"c\\":[1,2,3]}}}]",
                      "[[[[1]]],{\\"a\\":{\\"b\\":{\\"c\\":[1,2,3]}}}]");
    expect_round_trip("{\\"empty\\":{},\\"arr\\":[],\\"neg\\":-2.5e-3}", "{\\"empty\\":{},\\"arr\\":[],\\"neg\\":-0.0025}");

    /* A string with an escape in it is read as the bytes it stands for and
       written as the escapes those bytes need, which is not the same set: a
       slash needs no escape and a character below a space has no other form. */
    expect_round_trip("{\\"q\\":\\"a\\\\\\"b\\\\\\\\c\\\\/d\\\\n\\\\t\\\\u00e9\\"}",
                      "{\\"q\\":\\"a\\\\\\"b\\\\\\\\c/d\\\\n\\\\t\\xc3\\xa9\\"}");
    expect_round_trip("{\\"k\\\\u0001ey\\":\\"\\\\u0001\\\\u001f\\"}",
                      "{\\"k\\\\u0001ey\\":\\"\\\\u0001\\\\u001f\\"}");

    /* A number is written where the language writes it: in full from 1e-6 up
       to 1e21, and with an exponent outside that range. A whole number holds
       only up to 2^53, so a longer one is the number it rounds to. */
    expect_round_trip("[1e2,1e-7,1.5e300,12345678901234567890,0.1,1.0,-0]",
                      "[100,1e-7,1.5e+300,12345678901234567000,0.1,1,0]");
    expect_round_trip("[9007199254740993,123456789012345678901234567890]",
                      "[9007199254740992,1.2345678901234568e+29]");

    /* The top level is a value of any shape, and a text at the top is quoted
       where a text inside a document is. */
    expect_round_trip("\\"abc\\"", "\\"abc\\"");
    expect_round_trip("123", "123");
    expect_round_trip("null", "null");
    expect_round_trip("true", "true");

    /* A document is read the way the grammar writes one and space is not part
       of it at any depth. */
    expect_round_trip("  [ 1 , 2 ]  ", "[1,2]");
    expect_round_trip("{\\n  \\"a\\" : [ 1 ]\\n}", "{\\"a\\":[1]}");

    expect_number("0", 0.0);
    expect_number("-0", -0.0);
    expect_number("7", 7.0);
    expect_number("-7", -7.0);
    expect_number("12.5", 12.5);
    expect_number("7.25", 7.25);
    expect_number("99.99", 99.99);
    expect_number("1e2", 100.0);
    expect_number("1E+2", 100.0);
    expect_number("1e-2", 0.01);
    expect_number("-2.5e-3", -0.0025);
    expect_number("0.1", 0.1);
    expect_number("3.141592653589793", 3.141592653589793);
    expect_number("12345678901234567890", 12345678901234567000.0);
    expect_number("1.7976931348623157e308", 1.7976931348623157e308);
    expect_number("5e-324", 5e-324);
    expect_number("2.2250738585072014e-308", 2.2250738585072014e-308);

    /* A value the formatter has been asked for once is asked for again by
       interleaving it with other values, which is what a program that writes
       one field of a row of records does. */
    {
      static const double values[] = { 12.5, 7.25, 99.99, 0.1, -0.0025, 1e21, 1e-7, 1.0 / 3.0 };
      const size_t count = sizeof values / sizeof *values;
      char first[8][64];
      for (size_t i = 0; i < count; i += 1) {
        const size_t written = blaze_rt_format_number(values[i], (unsigned char*)first[i], sizeof first[i]);
        first[i][written] = '\\0';
      }
      for (int pass = 0; pass < 4; pass += 1) {
        for (size_t i = count; i > 0; i -= 1) {
          char again[64];
          const size_t written = blaze_rt_format_number(values[i - 1], (unsigned char*)again, sizeof again);
          again[written] = '\\0';
          expect(first[i - 1], again, first[i - 1]);
        }
      }
      /* A buffer smaller than the answer holds the part of it that fits. */
      char small[4];
      const size_t written = blaze_rt_format_number(12.5, (unsigned char*)small, sizeof small);
      small[written] = '\\0';
      expect("a short buffer", small, "12.");
    }

    /* The digest a hasher is asked for is the digest of what was fed to it. */
    {
      const BlazeValue hasher = blaze_rt_md5_update(blaze_rt_md5_create(), "the quick brown fox jumps over the lazy dog");
      expect("md5", blaze_rt_to_text(blaze_rt_md5_digest(hasher)), "77add1d5f41223d5582fca736a5cb335");
    }

    /* A dictionary handle the compiler creates for a dynamic record is an
       object in JSON, with its entries in the order they were written. */
    {
      const double dictionary = blaze_rt_dict_new();
      blaze_rt_dict_set_ref(blaze_value_from_dynamic(dictionary), "b", blaze_rt_box_number(2.0));
      blaze_rt_dict_set_ref(blaze_value_from_dynamic(dictionary), "a", blaze_rt_box_string("x"));
      expect("dictionary",
             blaze_rt_to_text(blaze_rt_json_stringify_value(blaze_value_from_dynamic(dictionary))),
             "{\\"b\\":2,\\"a\\":\\"x\\"}");
    }

    /* An absent value and an explicit null name no sequence: the block a read
       asks for is the null block and not a dictionary the runtime did not
       create. */
    if (blaze_rt_dict_values(blaze_value_null()) != NULL) {
      printf("null value answered a sequence\\n");
      failures += 1;
    }
    if (blaze_rt_dict_values(blaze_value_from_dynamic(blaze_rt_box_null())) != NULL) {
      printf("null handle answered a sequence\\n");
      failures += 1;
    }

    blaze_rt_finalize();
    printf(failures == 0 ? "all agree\\n" : "%d disagreements\\n", failures);
    return failures != 0;
  }
  `,
    "utf8",
  );

  const built = run(
    "gcc",
    ["-std=c11", "-O1", "-o", join(directory, "t"), join(directory, "t.c"), join(directory, "blaze_rt.c"), "-I", directory, "-lm", "-pthread"],
    { timeoutMs: 120_000 },
  );
  assert.equal(built.code, 0, `the check must build:\n${built.stderr}`);
  const ran = run(join(directory, "t"), [], { timeoutMs: 120_000 });
  assert.match(ran.stdout, /all agree/, `the runtime must agree on every document:\n${ran.stdout.trim()}`);
});

test("runtime JSON preserves dynamic shapes and refuses cycles", async () => {
  const directory = await scratch("blaze-json-edges-");
  await writeFile(join(directory, "blaze_rt.h"), runtimeHeaderSource());
  await writeFile(join(directory, "blaze_rt.c"), runtimeSourceSource("danger"));
  await writeFile(
    join(directory, "edges.c"),
    String.raw`#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "blaze_rt.h"

static int failures = 0;

static void expect(const char* what, const char* got, const char* wanted) {
  if (got != NULL && strcmp(got, wanted) == 0) return;
  printf("  %s\n    got      %s\n    expected %s\n", what, got == NULL ? "(null)" : got, wanted);
  failures += 1;
}

static BlazeValue parse(const char* text) {
  return blaze_rt_json_parse(blaze_value_c_text(text));
}

static double pointerWord(void* pointer) {
  double word = 0.0;
  memcpy(&word, &pointer, sizeof word);
  return word;
}

static const char* stringify(BlazeValue value) {
  return blaze_rt_to_text(blaze_rt_json_stringify_value(value));
}

static void expect_round_trip(const char* text, const char* wanted) {
  expect(text, stringify(parse(text)), wanted);
}

int main(int argc, char** argv) {
  blaze_rt_initialize();
  if (argc == 3 && strcmp(argv[1], "parse") == 0) {
    (void)parse(argv[2]);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "array-cycle") == 0) {
    BlazeValue array = blaze_rt_dyn_array_new();
    array = blaze_rt_array_push(array, array);
    (void)stringify(array);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "record-cycle") == 0) {
    void* node = blaze_rt_object_new(sizeof(void*), _Alignof(void*));
    blaze_rt_object_describe(node, "next\0 0\0ref<any>\0\0");
    BlazeValue held = blaze_value_from_dynamic(pointerWord(node));
    blaze_rt_object_set_ref(held, "next", held);
    (void)blaze_rt_json_object(pointerWord(node), 0.0);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "deep") == 0) {
    BlazeValue root = blaze_rt_dyn_array_new();
    BlazeValue current = root;
    for (int at = 0; at < 1100; at += 1) {
      BlazeValue next = blaze_rt_dyn_array_new();
      current = blaze_rt_array_push(current, next);
      current = next;
    }
    (void)stringify(root);
    return 0;
  }

  expect_round_trip("{\"a\":1,\"b\":2,\"a\":3}", "{\"a\":3,\"b\":2}");
  expect_round_trip("{\"a\":1,\"\\u0061\":2}", "{\"a\":2}");
  expect_round_trip("{\"a\\u0000b\":1,\"a\\u0000b\":2}", "{\"a\\u0000b\":2}");
  expect_round_trip("\"a\\u0000b\"", "\"a\\u0000b\"");
  expect_round_trip("{\"a\\u0000b\":\"c\\u0000d\"}", "{\"a\\u0000b\":\"c\\u0000d\"}");

  BlazeValue values = blaze_rt_dyn_array_new();
  values = blaze_rt_array_push(values, blaze_value_null());
  values = blaze_rt_array_push(values, blaze_value_number(0.0));
  values = blaze_rt_array_push(values, blaze_value_from_dynamic(blaze_rt_box_bool(0)));
  values = blaze_rt_array_push(values, blaze_value_from_dynamic(blaze_rt_box_bool(1)));
  values = blaze_rt_array_push(values, blaze_value_number(NAN));
  values = blaze_rt_array_push(values, blaze_value_number(INFINITY));
  values = blaze_rt_array_push(values, blaze_value_number(-INFINITY));
  expect("dynamic null, zero, booleans and non-finite numbers", stringify(values),
         "[null,null,false,true,null,null,null]");
  expect("a non-finite top-level number", stringify(blaze_value_number(NAN)), "null");

  void* child = blaze_rt_object_new(8, 8);
  blaze_rt_object_describe(child, "n\0 0\0f64\0\0");
  BlazeValue childValue = blaze_value_from_dynamic(pointerWord(child));
  blaze_rt_object_set_number(childValue, "n", 7.0);
  expect("a record handle", stringify(childValue), "{\"n\":7}");
  BlazeValue records = blaze_rt_dyn_array_new();
  records = blaze_rt_array_push(records, childValue);
  expect("a record in a dynamic array", stringify(records), "[{\"n\":7}]");

  void* outer = blaze_rt_object_new(sizeof(void*), _Alignof(void*));
  blaze_rt_object_describe(outer, "child\0 0\0ref<any>\0\0");
  BlazeValue outerValue = blaze_value_from_dynamic(pointerWord(outer));
  expect("a zero ref<any> field", blaze_rt_json_object(pointerWord(outer), 0.0),
         "{\"child\":null}");
  blaze_rt_object_set_ref(outerValue, "child", childValue);
  expect("ref<any> follows a record layout", blaze_rt_json_object(pointerWord(outer), 0.0),
         "{\"child\":{\"n\":7}}");
  BlazeValue document = parse("{\"x\":1}");
  const double documentHandle = blaze_dynamic_from_value(document);
  memcpy(outer, &documentHandle, sizeof documentHandle);
  expect("ref<any> follows a dynamic object", blaze_rt_json_object(pointerWord(outer), 0.0),
         "{\"child\":{\"x\":1}}");

  void* numbers = blaze_rt_object_new(16, 8);
  blaze_rt_object_describe(numbers, "n\0 0\0f64\0flag\0 8\0bool\0\0");
  BlazeValue numbersValue = blaze_value_from_dynamic(pointerWord(numbers));
  blaze_rt_object_set_number(numbersValue, "n", INFINITY);
  blaze_rt_object_set_number(numbersValue, "flag", 0.0);
  expect("record numbers and booleans", blaze_rt_json_object(pointerWord(numbers), 0.0),
         "{\"n\":null,\"flag\":false}");

  const unsigned char nulBytes[] = { 'a', 0, 'b' };
  const char* nulText = blaze_rt_string_new(nulBytes, sizeof nulBytes);
  expect("a managed text with an embedded NUL", stringify(blaze_value_from_text(nulText)),
         "\"a\\u0000b\"");
  void* textRecord = blaze_rt_object_new(sizeof(char*), _Alignof(char*));
  blaze_rt_object_describe(textRecord, "text\0 0\0text\0\0");
  blaze_rt_object_set_text(blaze_value_from_dynamic(pointerWord(textRecord)), "text", nulText);
  expect("a record text with an embedded NUL", blaze_rt_json_object(pointerWord(textRecord), 0.0),
         "{\"text\":\"a\\u0000b\"}");

  document = parse("{\"a\":[1,{\"b\":2}],\"empty\":[]}");
  const double prettyValue = blaze_dynamic_from_value(document);
  const char* compact = blaze_rt_json_object(prettyValue, 0.0);
  const char* atTwo = blaze_rt_json_object(prettyValue, 2.0);
  expect("pretty dynamic objects and arrays", atTwo,
         "{\n"
         "  \"a\": [\n"
         "    1,\n"
         "    {\n"
         "      \"b\": 2\n"
         "    }\n"
         "  ],\n"
         "  \"empty\": []\n"
         "}");
  expect("indent clamps at ten", blaze_rt_json_object(prettyValue, 100.0),
         blaze_rt_json_object(prettyValue, 10.0));
  expect("fractional indent truncates", blaze_rt_json_object(prettyValue, 2.9), atTwo);
  expect("negative indent is compact", blaze_rt_json_object(prettyValue, -2.0), compact);
  expect("NaN indent is compact", blaze_rt_json_object(prettyValue, NAN), compact);
  expect("infinite indent clamps at ten", blaze_rt_json_object(prettyValue, INFINITY),
         blaze_rt_json_object(prettyValue, 10.0));

  BlazeValue shared = blaze_rt_dyn_array_new();
  shared = blaze_rt_array_push(shared, blaze_value_number(1.0));
  BlazeValue parent = blaze_rt_dyn_array_new();
  parent = blaze_rt_array_push(parent, shared);
  parent = blaze_rt_array_push(parent, shared);
  expect("shared acyclic values are written at each position", stringify(parent), "[[1],[1]]");

  blaze_rt_finalize();
  printf(failures == 0 ? "all agree\n" : "%d disagreements\n", failures);
  return failures != 0;
}
`,
    "utf8",
  );
  const built = run(
    "gcc",
    ["-std=c11", "-O1", "-o", join(directory, "edges"), join(directory, "edges.c"), join(directory, "blaze_rt.c"), "-I", directory, "-lm", "-pthread"],
    { timeoutMs: 120_000 },
  );
  assert.equal(built.code, 0, `the edge check must build:\n${built.stderr}`);
  const binary = join(directory, "edges");
  const ran = run(binary, [], { timeoutMs: 120_000 });
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /all agree/, ran.stdout.trim());

  for (const invalid of ["+1", "01", "-01", "[01]", "{\"a\":+1}"]) {
    const result = run(binary, ["parse", invalid], { timeoutMs: 30_000 });
    assert.equal(result.code, 2, `${invalid} must be refused`);
    assert.match(result.stderr, /invalid JSON/);
  }
  for (const mode of ["array-cycle", "record-cycle"]) {
    const result = run(binary, [mode], { timeoutMs: 30_000 });
    assert.equal(result.code, 2, `${mode} must be refused`);
    assert.match(result.stderr, /cyclic value cannot be written as JSON/);
  }
  const deep = run(binary, ["deep"], { timeoutMs: 30_000 });
  assert.equal(deep.code, 2, "excessive nesting must be refused before the stack is exhausted");
  assert.match(deep.stderr, /nested too deeply/);
});

test("runtime JSON uses the exact length of zero-offset and interior array views", async () => {
  const directory = await scratch("blaze-json-views-");
  await writeFile(join(directory, "blaze_rt.h"), runtimeHeaderSource());
  await writeFile(join(directory, "blaze_rt.c"), runtimeSourceSource("danger"));
  await writeFile(
    join(directory, "views.c"),
    String.raw`#include <stdio.h>
#include <string.h>
#include "blaze_rt.h"

static int failures = 0;

static void expect(const char* what, const char* got, const char* wanted) {
  if (got != NULL && strcmp(got, wanted) == 0) return;
  printf("  %s\n    got      %s\n    expected %s\n", what, got == NULL ? "(null)" : got, wanted);
  failures += 1;
}

static const char* stringify_record(void* record) {
  return blaze_rt_json_object((double)(uintptr_t)record, 0.0);
}

int main(void) {
  blaze_rt_initialize();

  double* base = (double*)blaze_rt_array_new(4, sizeof(double));
  if (base == NULL) return 1;
  base[0] = 1.0;
  base[1] = 2.0;
  base[2] = 3.0;
  base[3] = 4.0;

  /* The zero-offset view aliases an address already registered for the full
     allocation, so its shorter length must replace that metadata. */
  void* zero = blaze_rt_array_view(base, 2 * sizeof(double));
  if (zero != base) return 2;

  /* The shifted view has no header of its own. Its registered byte length is
     the only way the JSON walk can know where this view stops. */
  double* shifted = base + 2;
  void* interior = blaze_rt_array_view(shifted, 2 * sizeof(double));
  if (interior != shifted) return 3;

  void* zeroRecord = blaze_rt_object_new(sizeof(void*), _Alignof(void*));
  blaze_rt_object_describe(zeroRecord, "items\0 0\0slice<f64>\0\0");
  memcpy(zeroRecord, &zero, sizeof zero);
  expect("zero-offset view", stringify_record(zeroRecord), "{\"items\":[1,2]}");

  void* shiftedRecord = blaze_rt_object_new(sizeof(void*), _Alignof(void*));
  blaze_rt_object_describe(shiftedRecord, "items\0 0\0slice<f64>\0\0");
  memcpy(shiftedRecord, &interior, sizeof interior);
  expect("nonzero-offset view", stringify_record(shiftedRecord), "{\"items\":[3,4]}");

  /* Registration did not copy or rewrite the caller's elements. */
  if (base[0] != 1.0 || base[1] != 2.0 || base[2] != 3.0 || base[3] != 4.0) return 4;

  blaze_rt_release(zeroRecord);
  blaze_rt_release(shiftedRecord);
  blaze_rt_release(base);
  blaze_rt_finalize();
  printf(failures == 0 ? "all agree\n" : "%d disagreements\n", failures);
  return failures != 0;
}
`,
    "utf8",
  );
  const built = run(
    "gcc",
    ["-std=c11", "-O1", "-o", join(directory, "views"), join(directory, "views.c"), join(directory, "blaze_rt.c"), "-I", directory, "-lm", "-pthread"],
    { timeoutMs: 120_000 },
  );
  assert.equal(built.code, 0, `the view check must build:\n${built.stderr}`);
  const ran = run(join(directory, "views"), [], { timeoutMs: 120_000 });
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /all agree/, ran.stdout.trim());
});
