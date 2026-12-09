/**
 * The TOML parser the compiler reads a project with.
 *
 * The project files a build reads are a small TOML surface: tables, string,
 * number and boolean values, arrays, inline tables and comments. This parser
 * reads that surface directly so a compiled compiler does not have to carry a
 * package whose writer needs a host global.
 */

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

function setFieldOn(value: unknown, key: string, next: unknown): void {
  (value as Record<string, unknown>)[key] = next;
}

class TomlReader {
  private readonly text: string;
  private at = 0;
  /** The tables the source wrote a header for, by their dotted name. */
  private readonly defined = new Set<string>();

  constructor(text: string) {
    this.text = text;
  }

  parse(): Record<string, unknown> {
    const root: Record<string, unknown> = {};
    let table = root;
    while (this.at < this.text.length) {
      this.skip();
      if (this.at >= this.text.length) break;
      if (this.peek(0) === "[") {
        table = this.readTable(root);
        continue;
      }
      const parts = this.readKeyPath();
      this.skip();
      if (this.peek(0) !== "=") this.fail("expected = after a key");
      this.at += 1;
      this.skip();
      const value = this.readValue();
      let target = table;
      for (let index = 0; index < parts.length - 1; index += 1) {
        const part = parts[index] as string;
        const held = Object.hasOwn(target, part) ? fieldOf(target, part) : undefined;
        if (held === undefined) {
          const made: Record<string, unknown> = {};
          setFieldOn(target, part, made);
          target = made;
          continue;
        }
        if (typeof held !== "object" || held === null || Array.isArray(held)) this.fail("a dotted key writes through a value that is not a table");
        target = held as Record<string, unknown>;
      }
      const key = parts[parts.length - 1] as string;
      this.refuseDangerousKey(key);
      if (Object.hasOwn(target, key)) this.fail("a key is written twice");
      setFieldOn(target, key, value);
      this.skip();
    }
    return root;
  }

  private peek(offset: number): string {
    return this.text.slice(this.at + offset, this.at + offset + 1);
  }

  private skip(): void {
    while (this.at < this.text.length) {
      const c = this.peek(0);
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        this.at += 1;
        continue;
      }
      if (c === "#") {
        while (this.at < this.text.length && this.peek(0) !== "\n") this.at += 1;
        continue;
      }
      break;
    }
  }

  private readTable(root: Record<string, unknown>): Record<string, unknown> {
    this.at += 1;
    const arrayTable = this.peek(0) === "[";
    if (arrayTable) this.at += 1;
    const parts = this.readKeyPath();
    if (this.peek(0) !== "]") this.fail("expected ] after a table name");
    this.at += 1;
    if (arrayTable) {
      if (this.peek(0) !== "]") this.fail("expected ]] after a table name");
      this.at += 1;
    }
    const name = parts.join(".");
    if (!arrayTable) {
      if (this.defined.has(name)) this.fail("a table is defined twice");
      this.defined.add(name);
    }
    let table = root;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] as string;
      this.refuseDangerousKey(part);
      const last = index === parts.length - 1;
      const held = Object.hasOwn(table, part) ? fieldOf(table, part) : undefined;
      if (last && arrayTable) {
        let list = held as unknown[] | undefined;
        if (list === undefined) {
          list = [];
          setFieldOn(table, part, list);
        }
        const made: Record<string, unknown> = {};
        list[list.length] = made;
        table = made;
        continue;
      }
      if (held === undefined) {
        const made: Record<string, unknown> = {};
        setFieldOn(table, part, made);
        table = made;
        continue;
      }
      table = held as Record<string, unknown>;
    }
    return table;
  }

  /** A dotted key: the parts the source wrote, each a key of its own. */
  private readKeyPath(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.skip();
      parts[parts.length] = this.readKey();
      this.skip();
      if (this.peek(0) !== ".") return parts;
      this.at += 1;
    }
  }

  /** A key a plain object cannot hold without writing through its prototype. */
  private refuseDangerousKey(key: string): void {
    if (key === "__proto__") this.fail("a key named __proto__ is not one a project holds");
  }

  private readKey(): string {
    const quote = this.peek(0);
    if (quote === '"' || quote === "'") return this.readString();
    const start = this.at;
    while (this.at < this.text.length) {
      const c = this.peek(0);
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "=" || c === "." || c === "]" || c === ",") break;
      this.at += 1;
    }
    if (this.at === start) this.fail("expected a key");
    return this.text.slice(start, this.at);
  }

  private readValue(): unknown {
    const c = this.peek(0);
    if (c === '"' || c === "'") return this.readString();
    if (c === "[") return this.readArray();
    if (c === "{") return this.readInlineTable();
    if (this.text.slice(this.at, this.at + 4) === "true") {
      this.at += 4;
      return true;
    }
    if (this.text.slice(this.at, this.at + 5) === "false") {
      this.at += 5;
      return false;
    }
    return this.readNumber();
  }

  private readString(): string {
    const quote = this.peek(0);
    const multiline = this.peek(1) === quote && this.peek(2) === quote;
    this.at += multiline ? 3 : 1;
    let out = "";
    // A newline immediately after a multiline string's opening delimiter is
    // part of the layout, not of the string.
    if (multiline && this.peek(0) === "\r") this.at += 1;
    if (multiline && this.peek(0) === "\n") this.at += 1;
    while (this.at < this.text.length) {
      const c = this.peek(0);
      if (multiline) {
        if (c === quote && this.peek(1) === quote && this.peek(2) === quote) {
          this.at += 3;
          return out;
        }
      } else if (c === quote) {
        this.at += 1;
        return out;
      }
      if (c === "\\" && quote === '"') {
        const next = this.peek(1);
        if (next === "b") out += String.fromCodePoint(8);
        else if (next === "t") out += String.fromCodePoint(9);
        else if (next === "n") out += String.fromCodePoint(10);
        else if (next === "f") out += String.fromCodePoint(12);
        else if (next === "r") out += String.fromCodePoint(13);
        else if (next === '"') out += '"';
        else if (next === "\\") out += "\\";
        else if (next === "u" || next === "U") {
          const digits = next === "u" ? 4 : 8;
          this.at += 2;
          const code = this.readHex(digits);
          if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail("an escape is not a Unicode scalar");
          out += String.fromCodePoint(code);
          continue;
        } else if (multiline && (next === "\n" || next === "\r")) {
          // A backslash at the end of a line trims the newline and the white
          // space the next line begins with.
          this.at += 2;
          if (next === "\r" && this.peek(0) === "\n") this.at += 1;
          while (this.peek(0) === " " || this.peek(0) === "\t" || this.peek(0) === "\r" || this.peek(0) === "\n") this.at += 1;
          continue;
        } else {
          this.fail("an unknown escape in a basic string");
        }
        this.at += 2;
        continue;
      }
      if (!multiline && (c === "\n" || c === "\r")) this.fail("a basic string ends at its line");
      out += c;
      this.at += 1;
    }
    this.fail("unterminated string");
    return "";
  }

  /** The value of `count` hexadecimal digits at the position. */
  private readHex(count: number): number {
    let value = 0;
    for (let at = 0; at < count; at += 1) {
      const c = this.peek(0);
      const code = c.charCodeAt(0);
      const digit = code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 102 ? code - 87 : code >= 65 && code <= 70 ? code - 55 : -1;
      if (digit < 0) this.fail("expected a hexadecimal digit");
      value = value * 16 + digit;
      this.at += 1;
    }
    return value;
  }

  private readNumber(): number {
    const prefix = this.text.slice(this.at, this.at + 2);
    if (prefix === "0x" || prefix === "0o" || prefix === "0b") {
      const base = prefix === "0x" ? 16 : prefix === "0o" ? 8 : 2;
      this.at += 2;
      const digitsStart = this.at;
      while (this.at < this.text.length) {
        const c = this.peek(0);
        const code = c.charCodeAt(0);
        const hex = (code >= 48 && code <= 57) || (code >= 97 && code <= 102) || (code >= 65 && code <= 70);
        const digit = base === 16 ? hex : base === 8 ? code >= 48 && code <= 55 : code === 48 || code === 49;
        if (!digit && c !== "_") break;
        this.at += 1;
      }
      const digits = this.text.slice(digitsStart, this.at).split("_").join("");
      if (digits === "") this.fail("expected a number after the radix");
      const value = Number.parseInt(digits, base);
      if (Number.isNaN(value)) this.fail("expected a number");
      return value;
    }
    const start = this.at;
    while (this.at < this.text.length) {
      const c = this.peek(0);
      if ((c >= "0" && c <= "9") || c === "+" || c === "-" || c === "." || c === "e" || c === "E" || c === "_") this.at += 1;
      else break;
    }
    if (this.at === start) this.fail("expected a value");
    let text = this.text.slice(start, this.at);
    text = text.split("_").join("");
    const value = Number(text);
    if (Number.isNaN(value)) this.fail("expected a number");
    return value;
  }

  private readArray(): unknown[] {
    this.at += 1;
    const out: unknown[] = [];
    for (;;) {
      this.skip();
      if (this.peek(0) === "]") {
        this.at += 1;
        return out;
      }
      out[out.length] = this.readValue();
      this.skip();
      if (this.peek(0) === ",") {
        this.at += 1;
        continue;
      }
      if (this.peek(0) !== "]") this.fail("expected , or ] in an array");
    }
  }

  private readInlineTable(): Record<string, unknown> {
    this.at += 1;
    const out: Record<string, unknown> = {};
    for (;;) {
      this.skip();
      if (this.peek(0) === "}") {
        this.at += 1;
        return out;
      }
      const parts = this.readKeyPath();
      this.skip();
      if (this.peek(0) !== "=") this.fail("expected = in an inline table");
      this.at += 1;
      this.skip();
      const value = this.readValue();
      let target = out;
      for (let index = 0; index < parts.length - 1; index += 1) {
        const part = parts[index] as string;
        const held = Object.hasOwn(target, part) ? fieldOf(target, part) : undefined;
        if (held === undefined) {
          const made: Record<string, unknown> = {};
          setFieldOn(target, part, made);
          target = made;
          continue;
        }
        if (typeof held !== "object" || held === null || Array.isArray(held)) this.fail("a dotted key writes through a value that is not a table");
        target = held as Record<string, unknown>;
      }
      const key = parts[parts.length - 1] as string;
      this.refuseDangerousKey(key);
      if (Object.hasOwn(target, key)) this.fail("a key is written twice");
      setFieldOn(target, key, value);
      this.skip();
      if (this.peek(0) === ",") {
        this.at += 1;
        continue;
      }
      if (this.peek(0) !== "}") this.fail("expected , or } in an inline table");
    }
  }

  private fail(message: string): void {
    throw new Error(`TOML: ${message} at offset ${this.at}`);
  }
}

export function parse(text: string): Record<string, unknown> {
  return new TomlReader(text).parse();
}
