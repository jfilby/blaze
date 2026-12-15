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
import { parse as oracleParse } from "../core/toml-node.ts";

/**
 * The parsed value with the prototype of every table removed, so a table the
 * parser made without a prototype and one the oracle made with the object
 * prototype compare equal. Numbers are left as they are: NaN, the infinities
 * and negative zero are values TOML states, and a JSON round trip would lose
 * each of them.
 */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (value === null || typeof value !== "object") return value;
  const table: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(table, key, {
      value: plain((value as Record<string, unknown>)[key]),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return table;
}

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
  assert.throws(() => parse("__proto__.x = 1\n"), /__proto__/);
  assert.throws(() => parse("__proto__ = 1\n"), /__proto__/);
  const inline = parse("a = { __proto__.x = 1 }\n");
  const table = inline["a"] as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(table), null, "an inline table keeps no prototype chain");
  assert.equal(Object.hasOwn(table, "__proto__"), true);
  assert.equal((table["__proto__"] as Record<string, unknown>)["x"], 1);
  assert.equal(({} as Record<string, unknown>)["x"], undefined, "the inline key wrote no prototype");
});

test("a dotted key defines its tables, so a later header cannot redefine one", () => {
  assert.throws(() => parse("a.b = 1\n[a]\nc = 2\n"), /defined twice/);
  assert.throws(() => parse("a.b = 1\n[a.b]\nc = 2\n"), /defined twice|not a table/);
  const parsed = parse("[a]\nb.c = 1\n");
  assert.throws(() => parse("[a]\nb.c = 1\n[a.b]\nd = 2\n"), /defined twice/);
  assert.deepEqual(parsed["a"], { b: { c: 1 } });
});

test("an underscore in a number must sit between two digits", () => {
  for (const text of ["a = 1__2\n", "a = 1_\n", "a = _1\n", "a = 1_.0\n", "a = 1._0\n", "a = 1e_2\n", "a = 0x_10\n", "a = 0x10_\n"]) {
    assert.throws(() => parse(text), /underscore/);
  }
  assert.equal(parse("a = 1_000\nb = 0xdead_beef\nc = 1.5_0\n")["b"], 0xdeadbeef);
});

test("the parser agrees with smol-toml across the corpus", () => {
  const corpus = [
    'plain = "a\\tb\\nc\\rd"\nquoted = "a\\"b\\\\c"\nshort = "\\u00e9\\u0041"\nlong = "\\U0001f600"\nbackspace = "x\\by\\fz"\n',
    'a = "\\q"\n',
    'a = 1\na = 2\n',
    "[a]\nx = 1\n[a]\ny = 2\n",
    "[a.b]\nx = 1\n[a]\ny = 2\n",
    "a.b = 1\n[a]\nc = 2\n",
    "a.b.c = 1\na.b.d = 2\n",
    "a = 0x10\nb = 0o10\nc = 0b10\nd = 1_000\n",
    "a = 1__2\n",
    "a = 0x_10\n",
    'a = """\nhello\nworld"""\nb = \'\'\'raw\\ntext\'\'\'\n',
    "constructor = 1\n",
    "[__proto__]\nx = 1\n",
    "__proto__.x = 1\n",
    "a = { __proto__.x = 1 }\n",
    "a = 01\n",
    "a = 0.1\n",
    "a = 1.\n",
    "a = .5\n",
    "a = 1e1_0\n",
    "a = inf\n",
    "a = -inf\n",
    "a = -nan\n",
    "a = -0.0\n",
    "a = 1 b = 2\n",
    "[a] b = 2\n",
    "[[a]] b = 2\n",
    "a = { b = 1 }\n[a]\nc = 2\n",
    "a = { b = 1 }\n[a.b]\nc = 2\n",
    "a = [1, 2,]\n",
  ];
  for (const text of corpus) {
    let ours: unknown;
    let theirs: unknown;
    let oursFailed = false;
    let theirsFailed = false;
    try {
      ours = parse(text);
    } catch {
      oursFailed = true;
    }
    try {
      theirs = oracleParse(text);
    } catch {
      theirsFailed = true;
    }
    assert.equal(oursFailed, theirsFailed, `refusal differs for ${JSON.stringify(text)}`);
    if (!oursFailed) {
      assert.deepEqual(plain(ours), plain(theirs), `value differs for ${JSON.stringify(text)}`);
    }
  }
});
