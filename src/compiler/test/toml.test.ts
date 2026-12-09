/**
 * The project file parser.
 *
 * A build reads its `blaze.toml` with this parser, so the strings and numbers
 * it answers are the build's inputs: an escape it reads differently from TOML
 * is a source the Node compiler and the native compiler see as two projects.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "../core/toml.ts";

test("the escapes a basic string states are the characters TOML names", () => {
  const parsed = parse([
    'plain = "a\\tb\\nc\\rd"',
    'quoted = "a\\"b\\\\c"',
    'short = "\\u00e9\\u0041"',
    'long = "\\U0001f600"',
    'backspace = "x\\by\\fz"',
    "",
  ].join("\n"));
  assert.equal(parsed["plain"], "a\tb\nc\rd");
  assert.equal(parsed["quoted"], 'a"b\\c');
  assert.equal(parsed["short"], "éA");
  assert.equal(parsed["long"], "😀");
  assert.equal(parsed["backspace"], "x\by\fz");
});

test("an escape TOML does not define is refused, not written as its letter", () => {
  assert.throws(() => parse('a = "\\q"'), /unknown escape/);
  assert.throws(() => parse('a = "\\u12"'), /hexadecimal/);
  assert.throws(() => parse('a = "\\uD800"'), /Unicode scalar/);
});

test("a key written twice is refused", () => {
  assert.throws(() => parse('a = 1\na = 2\n'), /written twice/);
});

test("a table defined twice is refused, and an implicit parent is not", () => {
  assert.throws(() => parse("[a]\nx = 1\n[a]\ny = 2\n"), /defined twice/);
  const parsed = parse("[a.b]\nx = 1\n[a]\ny = 2\n");
  assert.deepEqual(parsed["a"], { b: { x: 1 }, y: 2 });
});

test("a dotted key is the table it names", () => {
  const parsed = parse('a.b.c = 1\na.b.d = 2\n');
  assert.deepEqual(parsed["a"], { b: { c: 1, d: 2 } });
});

test("the whole-number radixes TOML states are numbers", () => {
  const parsed = parse('a = 0x10\nb = 0o10\nc = 0b10\nd = 1_000\n');
  assert.equal(parsed["a"], 16);
  assert.equal(parsed["b"], 8);
  assert.equal(parsed["c"], 2);
  assert.equal(parsed["d"], 1000);
});

test("a multiline string keeps its lines and trims the first", () => {
  const parsed = parse('a = """\nhello\nworld"""\nb = \'\'\'raw\\ntext\'\'\'\n');
  assert.equal(parsed["a"], "hello\nworld");
  assert.equal(parsed["b"], "raw\\ntext");
});

test("a key is an own key, and the prototype is not a table to write", () => {
  const parsed = parse("constructor = 1\n");
  assert.equal(Object.hasOwn(parsed, "constructor"), true);
  assert.equal(parsed["constructor"], 1);
  assert.throws(() => parse("[__proto__]\nx = 1\n"), /__proto__/);
  assert.equal(({} as Record<string, unknown>)["x"], undefined);
});
