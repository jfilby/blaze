/**
 * An x86-64 instruction encoder.
 *
 * This is the layer under `ir-machine.ts`: it turns an instruction into the
 * bytes a processor reads, and it knows nothing about what an instruction
 * computes. Every encoding is written out rather than driven from a table of
 * every encoding the processor has, because the set a backend needs is small
 * and fixed, and a table that covered the rest would be a second document to
 * keep true.
 *
 * Two things are not bytes and are left to the object writer: a jump to a
 * label the code has not reached yet, and the displacement of an address no
 * object knows until the linker places it. The first is a fixup this file
 * settles in `finish`, the second is a relocation handed on.
 */

import { CompilerError } from "../core/errors.ts";

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

function setFieldOn(value: unknown, key: string, next: unknown): void {
  (value as Record<string, unknown>)[key] = next;
}

/* -------------------------------------------------------------------------- */
/* Registers                                                                    */
/* -------------------------------------------------------------------------- */

/** A general purpose register, numbered as the encoding numbers them. */
export const RAX = 0;
export const RCX = 1;
export const RDX = 2;
export const RSP = 4;
export const RBP = 5;
export const RSI = 6;
export const RDI = 7;
export const R8 = 8;
export const R9 = 9;
export const R10 = 10;
export const R11 = 11;
export const RBX = 3;
export const R12 = 12;
export const R13 = 13;
export const R14 = 14;
export const R15 = 15;

/** An SSE register, numbered as the encoding numbers them. */
export const XMM0 = 0;
export const XMM1 = 1;
export const XMM2 = 2;
export const XMM3 = 3;
export const XMM4 = 4;
export const XMM5 = 5;
export const XMM6 = 6;
export const XMM7 = 7;
export const XMM8 = 8;
export const XMM9 = 9;
export const XMM10 = 10;
export const XMM11 = 11;
export const XMM12 = 12;
export const XMM13 = 13;
export const XMM14 = 14;
export const XMM15 = 15;

/** The integer argument registers of the System V AMD64 convention, in order. */
export const INTEGER_ARGUMENTS: readonly number[] = [RDI, RSI, RDX, RCX, R8, R9];

/** The floating point argument registers of the convention, in order. */
export const SSE_ARGUMENTS: readonly number[] = [XMM0, XMM1, XMM2, XMM3, XMM4, XMM5, XMM6, XMM7];

/**
 * A vector register the convention says a callee leaves as it found it, and the
 * frame slot its value is written to on the way in and read back from on the
 * way out. There is no push for a vector register, so it is spilled to a slot
 * of the frame rather than onto the stack the way a whole number is.
 */
export interface VectorSave {
  register: number;
  offset: number;
  /** The value is a single, and only the low half of the register is its own. */
  single: boolean;
}

/** The width an operand is read and written at. */
export type Width = 1 | 2 | 4 | 8;

/** The conditions a jump or a comparison may be written for. */
export type Condition =
  | "e"
  | "ne"
  | "z"
  | "nz"
  | "l"
  | "le"
  | "g"
  | "ge"
  | "b"
  | "be"
  | "a"
  | "ae"
  | "s"
  | "ns"
  | "p"
  | "np";

/** The arithmetic and logic the encoder writes, by the name the IR gives them. */
export type Binary = "add" | "sub" | "and" | "or" | "xor" | "cmp" | "adc" | "sbb";

/** The shifts the encoder writes. */
export type Shift = "shl" | "shr" | "sar";

/** The floating point arithmetic the encoder writes, at either precision. */
export type Float = "add" | "sub" | "mul" | "div";

/* -------------------------------------------------------------------------- */
/* Memory                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * An address as the encoder writes one: a base register, an index scaled by a
 * power of two, and a displacement. A null register is the one that is not part
 * of the address, and a displacement of zero is left out wherever the encoding
 * allows it.
 */
export interface Memory {
  readonly base: number | null;
  readonly index: number | null;
  readonly scale: 1 | 2 | 4 | 8;
  readonly disp: number;
}

/** `[base + disp]`. */
export function mem(base: number, disp = 0): Memory {
  return { base, index: null, scale: 1, disp };
}

/** `[base + index * scale + disp]`. */
export function indexed(base: number, index: number, scale: 1 | 2 | 4 | 8, disp = 0): Memory {
  return { base, index, scale, disp };
}

/**
 * What a slot in the frame is addressed as: its distance up from the stack
 * pointer, which the prologue has already moved down past the frame.
 *
 * The frame is laid out upwards from the stack pointer rather than downwards
 * from a frame pointer, so a slot's address is settled when the slot is
 * reserved and does not move when the frame goes on to grow around it. That is
 * what lets the prologue write its `sub` before the body has decided how large
 * the frame is, and so what lets a function have no frame pointer at all: the
 * push, the move and the two that undo them are four instructions paid on
 * every call, which a function the program calls fifteen million times pays
 * fifteen million times over.
 */
export function frame(disp: number): Memory {
  return mem(RSP, disp);
}

/* -------------------------------------------------------------------------- */
/* Relocations                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One address the linker has to fill in: a call reaches a symbol another object
 * defines, and a literal in the read-only data sits at an address no object
 * knows until they are placed together.
 */
export interface Relocation {
  /**
   * Where the displacement field starts. It is written against the optimistic
   * layout and moved to where the field really is by the relaxation sweep, so
   * a widening jump before it carries it along.
   */
  offset: number;
  /** The symbol the address is of. */
  readonly symbol: string;
  readonly kind: "call" | "address";
}

interface Fixup {
  /** Where the jump is written, which is the byte its opcode is at. */
  readonly at: number;
  readonly label: string;
  /** The condition of a conditional jump, or null for an unconditional one. */
  readonly condition: Condition | null;
  /** Whether the displacement has been widened out of its short form. */
  wide: boolean;
}

/** A word the code is written with a placeholder for and given later. */
interface Patch {
  readonly at: number;
  readonly value: number;
}

/**
 * A word the code is written with a placeholder for and given the place of a
 * label in this same object, which is what an address of the code itself is.
 */
interface Place {
  readonly at: number;
  readonly label: string;
}

/* -------------------------------------------------------------------------- */
/* Opcode tables                                                                */
/* -------------------------------------------------------------------------- */


const CONDITION: Record<Condition, number> = {
  e: 0x4,
  ne: 0x5,
  // `z` and `nz` are the same conditions as `e` and `ne` (zero flag set / clear),
  // written by the lowering when it branches on a comparison's zero flag.
  z: 0x4,
  nz: 0x5,
  l: 0xc,
  le: 0xe,
  g: 0xf,
  ge: 0xd,
  b: 0x2,
  be: 0x6,
  a: 0x7,
  ae: 0x3,
  s: 0x8,
  ns: 0x9,
  p: 0xa,
  np: 0xb,
};

/** The opcode extension of each operation when it writes a memory operand. */
const BINARY: Record<Binary, number> = { add: 0, or: 1, adc: 2, sbb: 3, and: 4, sub: 5, xor: 6, cmp: 7 };

/** The opcode of each operation when it writes a register from an operand. */

/**
 * The two operations that consume the carry the one before them left, which is
 * what a number wider than one register is carried out with.
 *
 * `adc` is an add that takes the carry in as well and `sbb` is a subtract that
 * takes the borrow in as well, so a chain of them over the limbs of a wide
 * number is one instruction per limb after the first: no branch, and no memory
 * round trip in the middle of it. Neither is a different operation from `add`
 * and `sub` — it is the same one with the flag the previous limb left folded
 * in — which is why they belong to the same type here rather than to a separate
 * one, so that a carry chain is written with the same calls as anything else.
 */
const BINARY_TO_REGISTER: Record<Binary, number> = { add: 0x03, or: 0x0b, and: 0x23, sub: 0x2b, xor: 0x33, cmp: 0x3b, adc: 0x13, sbb: 0x1b };

/** The opcode of each operation when both of its operands are bytes. */
const BYTE_BINARY: Record<Binary, number> = { add: 0x00, or: 0x08, and: 0x20, sub: 0x28, xor: 0x30, cmp: 0x38, adc: 0x10, sbb: 0x18 };

/** The opcode extension of each shift, which all three take the count in `cl`. */

const SHIFT: Record<Shift, number> = { shl: 4, shr: 5, sar: 7 };

const FLOAT: Record<Float, number> = { add: 0x58, sub: 0x5c, mul: 0x59, div: 0x5e };

const DIVIDE: Record<"idiv" | "div", number> = { idiv: 7, div: 6 };

/* -------------------------------------------------------------------------- */
/* The encoder                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One function's instructions, as bytes.
 *
 * The state is the code written so far, the labels it binds and the jumps
 * waiting on one, and there is nothing else. A caller that wants its labels not
 * to collide with anything passes names the compiler generated, which is what
 * `ir-machine.ts` does.
 */
export class Encoder {
  /** The code written so far. */
  readonly code: number[] = [];

  /** Every address the object writer has to fill in. */
  readonly relocations: Relocation[] = [];

  private readonly labels = new Map<string, number>();
  /** The sites `deferDisp` is holding, one for each address it was asked for. */
  private readonly deferred: number[] = [];
  /** The one `deferDisp` asked for that has not been written yet, or -1. */
  private awaitingDisp = -1;
  private readonly fixups: Fixup[] = [];
  /** The words `patchWord` was given, applied once the layout has settled. */
  private readonly patches: Patch[] = [];
  /** The words an address of this code is held in, applied once the layout has settled. */
  private readonly places: Place[] = [];
  private serial = 0;

  /**
   * How much code is written, which is what a caller records a fact about the
   * instructions before it against: anything written since moves this on.
   */
  get written(): number {
    return this.code.length;
  }

  /** A label name no other label holds, built from the one a caller passed. */
  label(prefix: string): string {
    this.serial += 1;
    return `.L${prefix}${this.serial}`;
  }

  /**
   * The label of the jump the code ends with, or null when it ends with
   * anything else. `bind` reads it to take out a jump that lands where it
   * already is, which is the one jump no reader of the code expects to find.
   */
  pendingJump: string | null = null;
  /**
   * How many labels were bound when that jump was written. Taking the jump out
   * moves every address after it down by two, which is safe only while no
   * label has been bound since: a label bound in between has already been
   * given the address the jump is still occupying the start of, so dropping
   * the jump leaves that label pointing two bytes into the instruction it was
   * meant to begin.
   */
  pendingBinds = 0;
  binds = 0;

  /**
   * Told that a name has been bound to the place the code has reached.
   *
   * A bound name is a place control can arrive at from somewhere other than the
   * instruction in front of it — the target of a jump, and a loop header that
   * is entered again on its second turn — so whatever a caller worked out about
   * the state of the machine at the end of the instruction before it holds only
   * on the path that fell through, and not at all on the way back round.
   *
   * This is how that caller is told rather than by its counting instructions. A
   * jump written and then taken back out moves no code at all, so a count reads
   * a closed loop as though nothing had happened on it, and a jump is exactly
   * what closes one.
   */
  onBind: ((ignored?: unknown) => void) | null = null;

  /** Binds a name to the place the code has reached. */
  bind(name: string): void {
    // A jump to the address this binds is a jump to the instruction after it:
    // it moves control to where control already is, so it is taken back out
    // rather than written. This is what ends every function whose last block
    // returns — the jump to the epilogue lands on the epilogue — and any arm
    // that leaves for a block bound straight after it. An arm that binds a
    // label of its own and then falls out of itself into the end is the one
    // case where the two are not the same place: the jump skips that arm, so
    // it is written even though nothing follows it.
    if (String(fieldOf(this, "pendingJump")) === name && Number(fieldOf(this, "binds")) === Number(fieldOf(this, "pendingBinds"))) {
      setFieldOn(this, "pendingJump", null);
      this.fixups.pop();
      this.code.length -= 2;
    }
    setFieldOn(this, "binds", Number(fieldOf(this, "binds")) + 1);
    this.labels.set(name, this.code.length);
    if (this.onBind !== null) this.onBind(undefined);
  }

  /**
   * The jump the code ends with is one a block ended with rather than one this
   * lowering laid out to reach the next thing written. Its label is elsewhere
   * in the function, so taking it out would let the block fall out of the end
   * of itself into whatever happened to be written next.
   */
  sealJump(): void {
    setFieldOn(this, "pendingJump", null);
  }

  /**
   * The bytes, once every jump has been given the distance it names.
   *
   * A jump is written short — a one byte displacement — and widened here if
   * the label it names is further away than a signed byte reaches. Widening
   * makes the jump three bytes longer, which moves everything after it and so
   * can push a later jump out of range in turn, so the decision is made by
   * repeating the sweep until nothing more has to widen. That terminates
   * because a jump only ever widens once, and the code is far shorter than the
   * two gigabytes a four byte displacement reaches.
   *
   * The code is therefore not written where it was written. Everything that
   * names a place in it — a label, a patch, a relocation — is carried across
   * by the same map the sweep builds, which is why they are all recorded
   * against the optimistic layout and resolved here.
   */
  finish(): Uint8Array {
    for (const fixup of this.fixups) {
      const label = String(fieldOf(fixup, "label"));
      if (!this.labels.has(label)) {
        throw new CompilerError("AssemblyError", "assemble", `the machine code jumps to ${label}, which is never bound`, "", "", "", "");
      }
    }
    for (const place of this.places) {
      const label = String(fieldOf(place, "label"));
      if (!this.labels.has(label)) {
        throw new CompilerError("AssemblyError", "assemble", `the machine code takes the address of ${label}, which is never bound`, "", "", "", "");
      }
    }
    // Widening one jump moves everything after it, which can put a later jump
    // out of reach in turn, so the decision is repeated until a sweep changes
    // nothing. It ends because a jump only ever widens once.
    for (;;) {
      const shift = this.layout();
      let widened = false;
      for (const fixup of this.fixups) {
        if (fieldOf(fixup, "wide") === true) continue;
        const target = this.labels.get(String(fieldOf(fixup, "label"))) as number;
        const at = Number(fieldOf(fixup, "at"));
        const distance = shift[target] - (shift[at] + 1);
        if (distance < -128 || distance > 127) {
          setFieldOn(fixup, "wide", true);
          widened = true;
        }
      }
      if (!widened) break;
    }
    const shift = this.layout();
    const code = new Uint8Array(shift[this.code.length]);
    for (let at = 0; at < this.code.length; at += 1) code[shift[at]] = this.code[at];
    for (const fixup of this.fixups) {
      const at = shift[Number(fieldOf(fixup, "at"))];
      const condition = fieldOf(fixup, "condition") as Condition | null;
      const wide = fieldOf(fixup, "wide") === true;
      // The wide form of a conditional jump carries an extra opcode byte, so
      // its displacement field starts one byte later than a plain jump's.
      const field = wide ? at + (condition === null ? 0 : 1) : at;
      if (wide) {
        // The short opcode and its one byte field become the long opcode and
        // a four byte field, which is where the extra bytes came from.
        if (condition === null) code[at - 1] = 0xe9;
        else {
          code[at - 1] = 0x0f;
          code[at] = 0x80 + Number(fieldOf(CONDITION, String(condition)));
        }
      }
      // A displacement is measured from the end of the field it is written in.
      const distance = shift[this.labels.get(String(fieldOf(fixup, "label"))) as number] - (field + (wide ? 4 : 1));
      for (let index = 0; index < (wide ? 4 : 1); index += 1) {
        code[field + index] = (distance >> (index * 8)) & 0xff;
      }
    }
    for (const patch of this.patches) {
      const at = shift[Number(fieldOf(patch, "at"))];
      for (let index = 0; index < 4; index += 1) code[at + index] = (Number(fieldOf(patch, "value")) >> (index * 8)) & 0xff;
    }
    for (const place of this.places) {
      const at = shift[Number(fieldOf(place, "at"))];
      // An address is measured from the end of its own field, the same place a
      // jump's displacement is, because the encoding is the relative one.
      const distance = shift[this.labels.get(String(fieldOf(place, "label"))) as number] - (at + 4);
      for (let index = 0; index < 4; index += 1) {
        code[at + index] = (distance >> (index * 8)) & 0xff;
      }
    }
    for (const relocation of this.relocations) {
      const offset = Number(fieldOf(relocation, "offset"));
      setFieldOn(relocation, "offset", shift[offset]);
    }
    return code;
  }


  /**
   * Where every byte of the optimistic code ends up once the jumps that have
   * widened have taken their extra bytes.
   *
   * A widened jump replaces its opcode and its one byte field with a longer
   * instruction, so every byte from the second field onwards moves by the
   * bytes that were added: three for a jump, four for a conditional one,
   * which is the extra opcode byte `0F` that comes with the four byte form.
   *
   * The table is indexed by a place in the optimistic code and holds the place
   * that byte ends up at; the entry at `code.length` is where the end of the
   * code ends up, which is the length of the finished code.
   */
  private layout(): Int32Array {
    const widened = this.fixups
      .filter((fixup) => fieldOf(fixup, "wide") === true)
      .map((fixup) => ({ at: Number(fieldOf(fixup, "at")), extra: fieldOf(fixup, "condition") === null ? 3 : 4 }))
      .sort((a, b) => Number(fieldOf(a, "at")) - Number(fieldOf(b, "at")));
    const shift = new Int32Array(this.code.length + 1);
    let running = 0;
    let next = 0;
    for (let at = 0; at <= this.code.length; at += 1) {
      while (next < widened.length && Number(fieldOf(widened[next], "at")) + 1 <= at) {
        running += Number(fieldOf(widened[next], "extra"));
        next += 1;
      }
      shift[at] = at + running;
    }
    return shift;
  }

  /* ---------------------------------------------------------------------- */
  /* Fields                                                                 */
  /* ---------------------------------------------------------------------- */

  byte(value: number): void {
    // Anything written at all means the last instruction has ended, so a jump
    // is no longer the last thing in the code.
    setFieldOn(this, "pendingJump", null);
    this.code.push(value & 0xff);
  }

  private word(value: number): void {
    this.byte(value);
    this.byte(value >> 8);
    this.byte(value >> 16);
    this.byte(value >> 24);
  }

  private rex(w: boolean, reg: number, rm: number | { base: number | null; index: number | null }): void {
    const memory = typeof rm === "number" ? null : rm;
    const base = typeof rm === "number" ? rm : Number(fieldOf(rm, "base") ?? 0);
    const index = memory === null ? 0 : Number(fieldOf(memory, "index") ?? 0);
    const bits =
      (w ? 0b1000 : 0) |
      (reg >= 8 ? 0b100 : 0) |
      (index >= 8 ? 0b10 : 0) |
      (base >= 8 ? 0b1 : 0);
    if (bits !== 0) this.byte(0x40 | bits);
  }

  /**
   * The extension prefix for an instruction that names a byte register.
   *
   * Four of the byte registers below eight share their number with a word
   * register, and which of the two is meant is decided by the prefix alone:
   * without it, register six is `dh` and never `sil`, register four is `spl`
   * and never `ah`. A prefix carrying no bits is still a prefix, and writing
   * it is what says a byte register is what is named.
   */
  private rexByte(reg: number, rm: number | { base: number | null; index: number | null }): void {
    const before = this.code.length;
    this.rex(false, reg, rm);
    if (this.code.length === before) this.byte(0x40);
  }

  /** The modrm byte, and the SIB byte an indexed address needs. */
  private modrm(rm: number | Memory, reg: number): void {
    if (typeof rm === "number") {
      this.byte(0xc0 | ((reg & 7) << 3) | (rm & 7));
      return;
    }
    const base = fieldOf(rm, "base") as number | null;
    const index = fieldOf(rm, "index") as number | null;
    const scale = Number(fieldOf(rm, "scale"));
    const disp = Number(fieldOf(rm, "disp"));
    const needsSib = index !== null || (base !== null && (base & 7) === RSP);
    const low = base ?? 0;
    let mod = 0;
    if (disp !== 0 || (base !== null && (base & 7) === RBP)) {
      mod = disp >= -128 && disp <= 127 ? 1 : 2;
    }
    // An address whose displacement is a function of a frame size the body has
    // not filled yet is written as the four byte form whatever its value is
    // now, and the displacement itself is written by `word` below with the
    // place it was written kept for `patchDisp` to fill in.
    const deferred = this.awaitingDisp;
    if (deferred !== -1) {
      this.awaitingDisp = -1;
      mod = 2;
    }
    this.byte((mod << 6) | ((reg & 7) << 3) | (needsSib ? 4 : low & 7));
    if (needsSib) {
      const scaleBits = scale === 1 ? 0 : scale === 2 ? 1 : scale === 4 ? 2 : 3;
      // The scale is in the highest two bits, the index register in the three
      // below them and the base register in the lowest three. An address with
      // no index says so with 100 in the index field: 000 is `rax`, the
      // register number zero, so writing the absent index as its number made
      // every unindexed address that needs a SIB read one register further than
      // it was written. Only `rsp` needs a SIB without an index, because its
      // low three bits are the SIB escape, so this is the stack.
      const indexBits = index === null ? 4 : index & 7;
      this.byte((scaleBits << 6) | (indexBits << 3) | (low & 7));
    }
    if (mod === 1) this.byte(disp & 0xff);
    if (mod === 2) {
      if (deferred !== -1) this.deferred[deferred] = this.code.length;
      this.word(disp);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* The frame                                                               */
  /* ---------------------------------------------------------------------- */

  push(register: number): void {
    // The opcode carries the low three bits of the register, so a register above
    // seven needs the extension prefix to say which one of those eight it is.
    this.rex(false, 0, { base: register, index: null });
    this.byte(0x50 + (register & 7));
  }

  pop(register: number): void {
    this.rex(false, 0, { base: register, index: null });
    this.byte(0x58 + (register & 7));
  }

  /**
   * The end of a function, which leaves the frame and the caller as it was.
   *
   * `frameBytes` is what the stack pointer was moved down by for the frame, so
   * giving the frame back and popping the registers the prologue pushed are the
   * two halves of one return to where the caller was: the last register pushed
   * is the word the stack is on once the frame is gone, so the pops come back
   * in the order the pushes went on. `vectors` are a float's own — a vector
   * register has no push, so the prologue spilled it into the frame and it is
   * read back from there before the frame is given up.
   */
  epilogue(pinned: readonly number[], vectors: readonly VectorSave[], frameBytes: number): void {
    for (const saved of vectors) {
      this.movsLoad(Number(fieldOf(saved, "register")), frame(Number(fieldOf(saved, "offset"))), fieldOf(saved, "single") === true);
    }
    if (frameBytes > 0) this.aluImm("add", RSP, frameBytes);
    for (let index = pinned.length - 1; index >= 0; index -= 1) this.pop(pinned[index]);
    this.ret();
  }

  /** A vector register a prologue wrote into the frame, and where it put it. */
  saveVector(register: number, offset: number, single: boolean): void {
    this.movsStore(frame(offset), register, single);
  }

  /* ---------------------------------------------------------------------- */
  /* Moves                                                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * A value written down, as wide as the value is.
   *
   * Three forms answer it and the shortest one that holds the value is the one
   * written. A zero is an exclusive-or of a register with itself, which is two
   * bytes against the seven the immediate form spends, and every function that
   * zeroes a counter or a total writes one. A value that fits a 32 bit unsigned
   * register is the `B8` form, which is five bytes against the seven the
   * sign-extended immediate spends.
   */
  movRegImm(register: number, value: bigint): void {
    if (value === 0n) {
      this.alu("xor", register, register, false);
      return;
    }
    if (value >= 0n && value <= 0xffff_ffffn) {
      // The `B8` form carries the destination in the opcode's low three bits,
      // which the extension's B bit is what lifts above seven.
      this.rex(false, 0, register);
      this.byte(0xb8 + (register & 7));
      this.word(Number(value));
      return;
    }
    if (value >= -0x8000_0000n && value <= 0x7fff_ffffn) {
      this.rex(true, 0, register);
      this.byte(0xc7);
      this.modrm(register, 0);
      this.word(Number(value));
      return;
    }
    this.rex(true, 0, register);
    this.byte(0xb8 + (register & 7));
    for (let index = 0; index < 8; index += 1) this.byte(Number((value >> BigInt(index * 8)) & 0xffn));
  }

  /**
   * Room taken from the stack by a number that is not known when the
   * instruction is written: a frame is reserved before the body that fills it
   * has been read, so the field is left for `patchWord` to fill in.
   */
  subRegImmLater(register: number): number {
    this.rex(true, 0, register);
    this.byte(0x81);
    this.modrm(register, BINARY.sub);
    const at = this.code.length;
    this.word(0);
    return at;
  }

  /**
   * Takes the `sub` of `subRegImmLater` back out, for a frame the body turned
   * out to need none of: what that method wrote is the extension prefix, the
   * opcode and the modrm byte before the field it handed back, and the
   * immediate after it, so seven bytes go.
   *
   * Every place the code is recorded at is written against where the
   * instruction was, and what follows it moves down by those seven: a label, a
   * jump, a field left for a later patch and a relocation. One of them left
   * where it was would name a place in the middle of another instruction, so
   * whatever new kind of place this class records is carried across here too.
   */
  unwriteSub(at: number): void {
    const from = at - 3;
    const bytes = 7;
    this.code.splice(from, bytes);
    for (const [name, where] of this.labels) this.labels.set(name, where > from ? where - bytes : where);
    for (const [index, fixup] of this.fixups.entries()) {
      const at = Number(fieldOf(fixup, "at"));
      if (at > from) {
        this.fixups[index] = {
          at: at - bytes,
          label: String(fieldOf(fixup, "label")),
          condition: fieldOf(fixup, "condition") as Condition | null,
          wide: fieldOf(fixup, "wide") === true,
        };
      }
    }
    for (const [index, patch] of this.patches.entries()) {
      const at = Number(fieldOf(patch, "at"));
      if (at > from) {
        this.patches[index] = { at: at - bytes, value: Number(fieldOf(patch, "value")) };
      }
    }
    for (const [index, relocation] of this.relocations.entries()) {
      const offset = Number(fieldOf(relocation, "offset"));
      if (offset > from) {
        this.relocations[index] = {
          offset: offset - bytes,
          symbol: String(fieldOf(relocation, "symbol")),
          kind: fieldOf(relocation, "kind") as "call" | "address",
        };
      }
    }
  }

  /**
   * The number a field left for later is given. It is held rather than written
   * straight in, because a widening jump earlier in the code moves the field
   * this one is in; the relaxation sweep carries it to where it ends up.
   */
  patchWord(at: number, value: number): void {
    this.patches.push({ at, value });
  }

  /**
   * Leaves the displacement of the next address written to a later patch, and
   * hands back the index that patch is given by.
   *
   * An argument that arrived on the stack sits above the return address, and
   * how far above the stack pointer is a function of the frame the body went
   * on to reserve — a size nothing has read when the address is written. The
   * four byte form is written now and the displacement is filled in by
   * `patchDisp` once the frame is settled, the same way the frame's own `sub`
   * is.
   */
  deferDisp(): number {
    this.deferred.push(-1);
    this.awaitingDisp = this.deferred.length - 1;
    return this.awaitingDisp;
  }

  /** The displacement an address left for later is given. */
  patchDisp(index: number, disp: number): void {
    this.patchWord(this.deferred[index], disp);
  }

  /**
   * A whole register moved into another: the first is where the value ends up
   * and the second is what it is copied from, which is the other way round from
   * what the two names say — the instruction's register field carries the
   * source and its base field carries the destination.
   */
  movRegReg(destination: number, source: number): void {
    // The two extension bits follow the two fields, and a register above seven
    // is only named by the bit beside its field: the register field is the
    // source, so the source is what the extension's R bit says, and the base
    // field is the destination, so the destination is what its B bit says.
    this.rex(true, source, { base: destination, index: null });
    this.byte(0x89);
    this.modrm(destination, source);
  }

  /** A move at half the width, which reads as clearing the whole register. */
  movRegReg32(destination: number, source: number): void {
    this.rex(false, source, destination);
    this.byte(0x89);
    this.modrm(destination, source);
  }

  movRegMem(register: number, address: Memory | number): void {
    this.rex(true, register, address);
    this.byte(0x8b);
    this.modrm(address, register);
  }

  movMemReg(address: Memory, register: number): void {
    this.rex(true, register, address);
    this.byte(0x89);
    this.modrm(address, register);
  }

  /**
   * A value read at its own width and widened to fill the register: a signed
   * one is sign extended and an unsigned one is zero extended, so a register
   * always holds the value its type names rather than the bits of something
   * wider.
   */
  movRegMemSized(register: number, address: Memory | number, width: Width, signed: boolean): void {
    // Every widening form needs the extension's W bit: without it `MOVSXD` and
    // `MOVSX` name a 32 bit destination, which clears the upper half instead of
    // filling it with the sign, and a negative `i32` reads back as a positive.
    this.rex(width === 8 || (width === 4 && signed), register, address);
    if (width === 8) {
      this.byte(0x8b);
    } else if (width === 4) {
      // The wide form is the one that sign extends; the narrow one already
      // clears the upper half of the register.
      this.byte(signed ? 0x63 : 0x8b);
    } else {
      this.byte(0x0f);
      this.byte(signed ? (width === 1 ? 0xbe : 0xbf) : width === 1 ? 0xb6 : 0xb7);
    }
    this.modrm(address, register);
  }

  movMemRegSized(address: Memory, register: number, width: Width): void {
    if (width === 1) {
      this.rexByte(register, address);
      this.byte(0x88);
      this.modrm(address, register);
      return;
    }
    // The operand size prefix is a legacy prefix and the extension is not, so
    // the extension has to be written after it: REX before 0x66 leaves the 0x66
    // to be read as the opcode, which is a fault rather than a half width move.
    if (width === 2) this.byte(0x66);
    this.rex(width === 8, register, address);
    this.byte(0x89);
    this.modrm(address, register);
  }

  /** The address itself, which is what a reference in the machine is. */
  lea(register: number, address: Memory): void {
    this.rex(true, register, address);
    this.byte(0x8d);
    this.modrm(address, register);
  }

  /** The address of a label in the read-only data, which the linker places. */
  leaLabel(register: number, label: string): void {
    this.relocations.push({ offset: this.code.length + 3, symbol: label, kind: "address" });
    this.rex(true, register, { base: null, index: null });
    this.byte(0x8d);
    // `mod = 00, rm = 101` is the one address that is relative to the
    // instruction rather than to a register.
    this.byte(((register & 7) << 3) | 5);
    this.word(0);
  }

  /**
   * The address of a label in this same code, which no object has to place.
   *
   * The one label a lowering takes the address of rather than jumps to is the
   * body of a parallel turn: the runtime calls it by the address it is handed,
   * and the address is where the code stands inside this object already, so it
   * is settled here rather than left to a linker that is not asked anything.
   */
  leaOwnLabel(register: number, label: string): void {
    this.places.push({ at: this.code.length + 3, label });
    this.rex(true, register, { base: null, index: null });
    this.byte(0x8d);
    this.byte(((register & 7) << 3) | 5);
    this.word(0);
  }

  /**
   * Copies `rcx` bytes from `rdi` to `rsi`, which is what a turn does with the
   * frame it was handed before it reads a word of it.
   *
   * There is no count in the instruction: the three registers are the operands,
   * and a caller that wants a block copied writes them first. The count is the
   * whole register, so it is `rcx` that is read and cleared, not `ecx`.
   */
  repMovsb(): void {
    this.byte(0xf3);
    this.byte(0xa4);
  }

  /* ---------------------------------------------------------------------- */
  /* Jumps and calls                                                         */
  /* ---------------------------------------------------------------------- */

  /**
   * A jump written short: a one byte displacement, which is the form almost
   * every jump in a function takes. `finish` rewrites the ones that reach
   * further than a signed byte goes.
   */
  private displacement(label: string, condition: Condition | null): void {
    this.fixups.push({ at: this.code.length, label, condition, wide: false });
    this.byte(0);
  }

  jmp(label: string): void {
    this.byte(0xeb);
    this.displacement(label, null);
    setFieldOn(this, "pendingJump", label);
    setFieldOn(this, "pendingBinds", Number(fieldOf(this, "binds")));
  }

  jcc(condition: Condition, label: string): void {
    this.byte(0x70 + CONDITION[condition]);
    this.displacement(label, condition);
  }

  /** A call to a symbol, which is whatever object the linker puts it beside. */
  call(symbol: string): void {
    this.relocations.push({ offset: this.code.length + 1, symbol, kind: "call" });
    this.byte(0xe8);
    this.word(0);
  }

  ret(): void {
    this.byte(0xc3);
  }

  /* ---------------------------------------------------------------------- */
  /* Whole numbers                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * An operation of a register into a register. The opcode is the one that
   * writes the register, so the destination is the field the encoding calls the
   * register and the source the one it calls the operand.
   */
  alu(operation: Binary, destination: number, source: number, wide = true): void {
    this.rex(wide, destination, source);
    this.byte(BINARY_TO_REGISTER[operation]);
    this.modrm(source, destination);
  }

  /** An operation of a byte register into a byte register. */
  alu8(operation: Binary, destination: number, source: number): void {
    // This form writes the operand and reads the register, so the register
    // field is the source and the operand field is the destination — the
    // opposite of `alu` above, and the extension bits follow those fields.
    this.rexByte(source, destination);
    this.byte(BYTE_BINARY[operation]);
    this.modrm(destination, source);
  }

  /**
   * A value read at a narrower width and widened to fill the register, which
   * is how a whole number comes back to the width its type names.
   */
  narrow(destination: number, source: number, width: Width, signed: boolean): void {
    if (width === 8) {
      // `89` is the one form here that writes the operand rather than reading
      // it, so its register field is the source and its operand field is the
      // destination — the opposite of every form below.
      this.rex(true, source, destination);
      this.byte(0x89);
      this.modrm(destination, source);
      return;
    }
    // Every form below widens into the register field, and each of them names a
    // 32 bit destination without the extension's W bit, which clears the upper
    // half rather than filling it with the sign of the narrow value it read.
    this.rex(width === 4 && signed, destination, source);
    if (width === 4) {
      this.byte(signed ? 0x63 : 0x8b);
    } else {
      this.byte(0x0f);
      this.byte(signed ? (width === 1 ? 0xbe : 0xbf) : width === 1 ? 0xb6 : 0xb7);
    }
    this.modrm(source, destination);
  }

  /** An operation of memory into a register. */
  aluRegMem(operation: Binary, register: number, address: Memory, wide = true): void {
    this.rex(wide, register, address);
    this.byte(BINARY_TO_REGISTER[operation]);
    this.modrm(address, register);
  }

  /**
   * The address a memory operand names, written into a register.
   *
   * `lea` computes an address rather than reading what is at it, which is what a
   * call taking the address of an argument needs: three thirty-two byte values
   * are handed to the kernel as three addresses, and reading them first would
   * move ninety-six bytes to write back the three pointers to them.
   */
  leaMemReg(address: Memory, register: number): void {
    this.rex(true, register, address);
    this.byte(0x8d);
    this.modrm(address, register);
  }

  /** An operation against a number written into the instruction. */
  aluImm(operation: Binary, register: number, value: number, wide = true): void {
    this.rex(wide, 0, register);
    if (value >= -128 && value <= 127) {
      this.byte(0x83);
      this.modrm(register, BINARY[operation]);
      this.byte(value & 0xff);
      return;
    }
    this.byte(0x81);
    this.modrm(register, BINARY[operation]);
    this.word(value);
  }

  imul(destination: number, source: number, wide = true): void {
    this.rex(wide, destination, source);
    this.byte(0x0f);
    this.byte(0xaf);
    this.modrm(source, destination);
  }

  /**
   * A multiplication by a number written into the instruction, which is what a
   * literal the program multiplied by becomes. The form above needs the other
   * operand in a register, and a literal is not one.
   */
  imulImm(destination: number, value: number, wide = true): void {
    this.rex(wide, destination, destination);
    if (value >= -128 && value <= 127) {
      this.byte(0x6b);
      this.modrm(destination, destination);
      this.byte(value & 0xff);
      return;
    }
    this.byte(0x69);
    this.modrm(destination, destination);
    this.word(value);
  }

  /* ---------------------------------------------------------------------- */
  /* BMI2 (VEX-encoded)                                                     */
  /* ---------------------------------------------------------------------- */

  /**
   * The three-byte VEX prefix (C4 form): `C4`, byte2, byte3.
   *
   * Byte 2: [~R][~X][~B][mmmmm], where mmmmm selects the opcode map
   * (00001 = the 0F escape map) and R, X, B are the inverted high bits of
   * the register fields. Byte 3: [W][~vvvv][pp][L], where W selects 64 bit,
   * vvvv is an additional source register (inverted), pp is 00 and L is 0.
   *
   * `pp` is the prefix the instruction carries: 00 for none, 01 for the 66
   * prefix, 10 for the F3 prefix and 11 for the F2 prefix, and an instruction
   * in the 0F38 map names one of them or the other — `adcx` is a 66-prefixed
   * instruction, `adox` is an F3-prefixed one and `mulx` is an F2-prefixed one.
   */
  private vex3(
    w: boolean,
    vvvv: number,
    reg: number,
    rm: number | { base: number | null; index: number | null },
    map = 0b00000,
    pp = 0b00,
  ): void {
    this.byte(0xc4);
    const rBit = (reg >= 8) ? 0 : 1;
    let xBit = 1;
    let bBit: number;
    if (typeof rm === "number") {
      bBit = (rm >= 8) ? 0 : 1;
    } else {
      xBit = (Number(fieldOf(rm, "index") ?? 0) >= 8) ? 0 : 1;
      bBit = (Number(fieldOf(rm, "base") ?? 0) >= 8) ? 0 : 1;
    }
    const byte2 = (rBit << 7) | (xBit << 6) | (bBit << 5) | map;
    this.byte(byte2);
    const vvvvInv = (~vvvv) & 0xf;
    const byte3 = (w ? 0x80 : 0) | (vvvvInv << 3) | pp;
    this.byte(byte3);
  }

  /**
   * An unsigned 64×64→128 multiply that does not touch the flags:
   * `high:low = src * low`, with the high half in the extension's own field,
   * the low half in the register field and the multiplicand in the operand
   * field.
   *
   * The high half lands in `high` and the low half in `low`, which is
   * overwritten. Neither operand is read after it is written, so a chain of
   * these can run without the flag dependency that `imul` leaves behind.
   */
  mulx(high: number, low: number, src: number): void {
    this.vex3(true, high, low, src, 0b00010, 0b11);
    this.byte(0xf6);
    this.modrm(src, low);
  }

  /**
   * Add with carry into the carry flag chain, without touching the flags:
   * `dest = dest + src + CF`. The carry it reads and writes lives in CF and
   * is independent of the one `adc` uses, so two add chains can run in
   * parallel without serialising on the flags register.
   *
   * The instruction has no vector form: it is written the way it has always
   * been written, with the 66 prefix in front of the extension and the 0F38
   * escape behind it.
   */
  adcx(dest: number, src: number): void {
    this.byte(0x66);
    this.rex(true, dest, src);
    this.byte(0x0f);
    this.byte(0x38);
    this.byte(0xf6);
    this.modrm(src, dest);
  }

  /**
   * Add with carry into the overflow flag chain, without touching the flags:
   * `dest = dest + src + OF`. The carry it reads and writes lives in OF and
   * is independent of both `adc` and `adcx`, so a second carry chain can run
   * alongside the first.
   *
   * The instruction has no vector form either: it is written with the F3
   * prefix in front of the extension and the 0F38 escape behind it.
   */
  adox(dest: number, src: number): void {
    this.byte(0xf3);
    this.rex(true, dest, src);
    this.byte(0x0f);
    this.byte(0x38);
    this.byte(0xf6);
    this.modrm(src, dest);
  }

  /** A division of the accumulator by a register, signed or not. */
  divide(kind: "idiv" | "div", source: number, wide = true): void {
    this.rex(wide, 0, source);
    this.byte(0xf7);
    this.modrm(source, DIVIDE[kind]);
  }

  /** The high half of the dividend, from the sign of the low one. */
  signExtend(wide: boolean): void {
    if (wide) this.byte(0x48);
    this.byte(0x99);
  }

  shift(operation: Shift, register: number, wide = true): void {
    this.rex(wide, 0, register);
    this.byte(0xd3);
    this.modrm(register, SHIFT[operation]);
  }

  /** A shift by a number written into the instruction. */
  shiftImm(operation: Shift, register: number, amount: number, wide = true): void {
    this.rex(wide, 0, register);
    this.byte(0xc1);
    this.modrm(register, SHIFT[operation]);
    this.byte(amount & 0xff);
  }

  neg(register: number, wide = true): void {
    this.rex(wide, 0, register);
    this.byte(0xf7);
    this.modrm(register, 3);
  }

  not(register: number, wide = true): void {
    this.rex(wide, 0, register);
    this.byte(0xf7);
    this.modrm(register, 2);
  }

  test(register: number, wide = true): void {
    this.rex(wide, register, register);
    this.byte(0x85);
    this.modrm(register, register);
  }

  testImm(register: number, value: number, wide = true): void {
    this.rex(wide, 0, register);
    if (value >= -128 && value <= 127) {
      this.byte(0xf6);
      this.modrm(register, 0);
      this.byte(value & 0xff);
      return;
    }
    this.byte(0xf7);
    this.modrm(register, 0);
    this.word(value);
  }

  /* ---------------------------------------------------------------------- */
  /* Floating point                                                          */
  /* ---------------------------------------------------------------------- */

  private precision(single: boolean): void {
    this.byte(single ? 0xf3 : 0xf2);
  }

  /** A floating point operation of two registers, at one precision. */
  sse(operation: Float, destination: number, source: number, single: boolean): void {
    this.precision(single);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(FLOAT[operation]);
    this.modrm(source, destination);
  }

  /**
   * A floating point operation with one side in memory.
   *
   * The instruction reads its second operand itself, so an operation over a
   * value that is already in the frame is one instruction rather than the
   * pair that reads the value out and then operates on it.
   */
  sseMem(operation: Float, destination: number, address: Memory, single: boolean): void {
    this.precision(single);
    this.rex(false, destination, address);
    this.byte(0x0f);
    this.byte(FLOAT[operation]);
    this.modrm(address, destination);
  }

  /**
   * A floating point operation over a whole vector of doubles at once.
   *
   * The packed operation is the scalar one with the operand size prefix in front
   * of it, reading the same opcode: `addpd` is `addsd` with the `0x66` that says
   * the operand is a pair of them. There is no `single` here because a vector of
   * single precision values is twice as wide again and this backend has no use
   * for one.
   */
  packed(operation: Float, destination: number, source: number): void {
    this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(FLOAT[operation]);
    this.modrm(source, destination);
  }

  /**
   * A floating point operation over a whole vector of doubles with one side of
   * it in memory, which is the instruction a vectorised loop is built out of: the
   * product of a row of one array and a row of another is one multiply reading
   * memory, so the lanes need no register of their own before the arithmetic
   * that consumes them.
   */
  packedMem(operation: Float, destination: number, address: Memory): void {
    this.byte(0x66);
    this.rex(false, destination, address);
    this.byte(0x0f);
    this.byte(FLOAT[operation]);
    this.modrm(address, destination);
  }

  /**
   * A whole vector of doubles read out of memory, unaligned.
   *
   * The unaligned form carries no prefix at all, which is what tells it apart
   * from the scalar load of a double in the same place: `movupd` is `movsd`
   * without the `0xf2`, and moves sixteen bytes where the scalar moves eight.
   * Nothing has to be aligned for it, so an array is read at whatever address its
   * first element is at.
   */
  packedLoad(register: number, address: Memory): void {
    this.rex(false, register, address);
    this.byte(0x0f);
    this.byte(0x10);
    this.modrm(address, register);
  }

  /**
   * A whole vector of doubles moved from one register into another.
   *
   * The aligned form, which is the one for registers: every vector register is
   * sixteen-byte aligned whether it holds anything or not, and this is what the
   * C compiler writes for the same move. There is no vector-to-vector form of
   * `MOVD`, which is what the `0x6e` opcode is whichever way the prefix in
   * front of it goes — that one moves a whole number.
   */
  packedMove(destination: number, source: number): void {
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x28);
    this.modrm(source, destination);
  }

  /**
   * The high half of a vector laid over the other half of another, which is the
   * first half of adding a vector of two to one number.
   *
   * The destination must already hold the source. What the instruction leaves is
   * the high half of the source in both halves of the destination — and only in
   * both halves when the low one was already that number. Read on its own it
   * writes the high half and leaves the low one as it found it, which is what a
   * shuffle that also needed the low half would be for. So the caller copies
   * first, which is what every compiler that reduces a vector this way does.
   *
   * It is the high half that is wanted here: the low one would leave the low
   * half of the sum doubled rather than summed.
   */
  unpackHigh(destination: number, source: number): void {
    // The operand size prefix, not the one the scalar loads carry: these two
    // take a whole vector whatever the operand size prefix would say of them,
    // and there is no form of the instruction without it.
    this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x15);
    this.modrm(source, destination);
  }

  /**
   * The low half of a vector laid over the low half of another, which is the
   * mirror of `unpackHigh` and the instruction that puts a pair of numbers side
   * by side: a counter and the turn after it, or a number and a copy of itself
   * when the two lanes are to hold the same one.
   *
   * As with `unpackHigh` the destination must already hold the source, and what
   * is left is the low half of each in the low and high halves of the
   * destination. Unlike that one, the destination's low half is replaced rather
   * than kept, so a copy is not needed for the result to be right — only the
   * source's high half is ignored.
   */
  unpackLow(destination: number, source: number): void {
    this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x14);
    this.modrm(source, destination);
  }

  /**
   * A comparison that leaves the condition codes the way `cmp` leaves them. An
   * ordered one raises the parity bit on operands that are not numbers, which
   * is what keeps every comparison of a NaN false.
   */
  sseCompare(destination: number, source: number | Memory, single: boolean, ordered: boolean): void {
    // The comparison of two doubles is the one that takes the operand size
    // prefix; the comparison of two single precision values is the one that
    // does not.
    //
    // The source may be an address, because a comparison reads its source and
    // writes no register but the flags: one that is already in memory is
    // compared where it lies rather than through a copy of it in a register. The
    // destination still has to be a register, and what is in it does not matter
    // — which is what lets the side that is in memory be the one a caller wants
    // it to be without either side being moved.
    if (!single) this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(ordered ? 0x2e : 0x2f);
    this.modrm(source, destination);
  }

  /**
   * A float rounded to a whole number by one of the four directions the
   * instruction carries: nearest, towards minus infinity, towards plus
   * infinity, and towards zero. The mode is the instruction's own immediate, so
   * the direction is in the instruction rather than in the code around it.
   *
   * The operand size prefix is the one both precisions take whatever the
   * precision is, and the opcode differs between them.
   */
  roundToInteger(destination: number, source: number, mode: number, single: boolean): void {
    this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x3a);
    this.byte(single ? 0x0a : 0x0b);
    this.modrm(source, destination);
    this.byte(mode);
  }

  /** A whole number read as a float, which is a signed conversion. */
  cvtIntToFloat(destination: number, source: number, single: boolean): void {
    this.precision(single);
    this.rex(true, destination, source);
    this.byte(0x0f);
    this.byte(0x2a);
    this.modrm(source, destination);
  }

  /** A float read as a whole number, at the width it is read at. */
  cvtFloatToInt(destination: number, source: number, single: boolean, wide: boolean): void {
    this.precision(single);
    this.rex(wide, destination, source);
    this.byte(0x0f);
    this.byte(0x2c);
    this.modrm(source, destination);
  }

  /**
   * A float read at the other precision. The prefix is the one the *source* is
   * read at, which is what the two forms of this opcode mean: `F3 0F 5A`
   * widens a single into a double and `F2 0F 5A` narrows a double into a
   * single. Taking it from the destination reads the value's bits as the other
   * precision entirely and answers a number nothing asked for.
   */
  cvtFloatPrecision(destination: number, source: number, single: boolean): void {
    this.precision(single);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x5a);
    this.modrm(source, destination);
  }

  /** A float read out of memory into a register. */
  movsLoad(register: number, address: Memory | number, single: boolean): void {
    this.precision(single);
    this.rex(false, register, address);
    this.byte(0x0f);
    this.byte(0x10);
    this.modrm(address, register);
  }

  /** A float written from a register into memory. */
  movsStore(address: Memory, register: number, single: boolean): void {
    this.precision(single);
    this.rex(false, register, address);
    this.byte(0x0f);
    this.byte(0x11);
    this.modrm(address, register);
  }

  /**
   * A floating point operation whose other side is a literal in the
   * read-only data, which the instruction reaches without a register being
   * given up to hold it. A float the program added or multiplied by is the
   * same float at every use, so it is read once from the object and the
   * operation that consumes it is a single instruction.
   */
  sseMemLabel(operation: Float, destination: number, label: string, single: boolean): void {
    this.precision(single);
    this.rex(false, destination, { base: null, index: null });
    this.byte(0x0f);
    this.byte(FLOAT[operation]);
    // `mod = 00, rm = 101` is the one address that is relative to the
    // instruction rather than to a register, which is how a literal in
    // another section is reached.
    this.byte(((destination & 7) << 3) | 5);
    this.relocations.push({ offset: this.code.length, symbol: label, kind: "address" });
    this.word(0);
  }

  /**
   * A comparison of a float against a literal in the read-only data, which is
   * the same comparison against a register with the register not needed: the
   * instruction reads the other side out of memory as its own operand.
   *
   * A body that rounds a value down asks three questions of it — whether it is
   * nothing, and whether it is above or below the size a whole number reaches —
   * and each is one instruction with the bound as its operand where it is two
   * where a register is loaded first. Nothing is given up to hold the bound,
   * which is what lets the value being rounded stay in the accumulator and the
   * scratch beside it.
   */
  sseCompareLabel(destination: number, label: string, single: boolean, ordered: boolean): void {
    // The comparison of two doubles is the one that takes the operand size
    // prefix; the comparison of two single precision values is the one that
    // does not.
    if (!single) this.byte(0x66);
    this.rex(false, destination, { base: null, index: null });
    this.byte(0x0f);
    this.byte(ordered ? 0x2e : 0x2f);
    // `mod = 00, rm = 101` is the one address that is relative to the
    // instruction rather than to a register, which is how a literal in
    // another section is reached.
    this.byte(((destination & 7) << 3) | 5);
    this.relocations.push({ offset: this.code.length, symbol: label, kind: "address" });
    this.word(0);
  }

  /**
   * A float read out of the read-only data, at an address no object knows
   * until the linker places them together.
   *
   * A float the program wrote out is the same float every time it is written,
   * so it is laid down once beside the code and read from there, the way a
   * string is. Building one in a register costs two instructions and a
   * crossing from one register file to the other, and a function that writes
   * the same constant in a loop pays both on every turn.
   */
  movsLoadLabel(register: number, label: string, single: boolean): void {
    this.precision(single);
    this.rex(false, register, { base: null, index: null });
    this.byte(0x0f);
    this.byte(0x10);
    // `mod = 00, rm = 101` is the one address that is relative to the
    // instruction rather than to a register, which is what a literal in
    // another section is reached through.
    this.byte(((register & 7) << 3) | 5);
    this.relocations.push({ offset: this.code.length, symbol: label, kind: "address" });
    this.word(0);
  }

  /**
   * A pair of doubles read out of the read-only data at once, which is what a
   * vector operation wants a constant in.
   *
   * The number a program wrote out is the same number every time it is written,
   * so it is laid down once beside the code and read from there. A pair of them
   * is laid down in both halves of the pair, which is what a vector operation
   * wants: the instruction that puts a number in both halves of a register is a
   * second one, and a loop that multiplies by the same number on every turn pays
   * for it on every turn.
   *
   * The load is the aligned one, so the pair is laid down on a sixteen byte
   * boundary: the data section is aligned on sixteen bytes and the pair is
   * given an offset that is a multiple of sixteen.
   */
  packedLoadLabel(register: number, label: string): void {
    this.rex(false, register, { base: null, index: null });
    this.byte(0x0f);
    this.byte(0x28);
    // `mod = 00, rm = 101` is the one address that is relative to the
    // instruction rather than to a register, which is how a literal in
    // another section is reached through.
    this.byte(((register & 7) << 3) | 5);
    this.relocations.push({ offset: this.code.length, symbol: label, kind: "address" });
    this.word(0);
  }

  /**
   * A vector operation with one side in the read-only data, which is the pair of
   * doubles a number written out is laid down as.
   */
  packedMemLabel(operation: Float, destination: number, label: string): void {
    this.byte(0x66);
    this.rex(false, destination, { base: null, index: null });
    this.byte(0x0f);
    this.byte(FLOAT[operation]);
    this.byte(((destination & 7) << 3) | 5);
    this.relocations.push({ offset: this.code.length, symbol: label, kind: "address" });
    this.word(0);
  }

  /**
   * A float kept in a register, which is a move of the whole register.
   *
   * The move is `MOVAPD`/`MOVAPS` rather than `MOVSD`/`MOVSS`. The scalar forms
   * keep the half above the value as it was, so they wait for whatever last
   * wrote the destination as well as for the source — and in a loop the
   * destination is usually the accumulator, which the turn before left the
   * quotient of a division in. That waits for a division to answer before the
   * loop's next addition can be written, which is a chain of the divider's
   * latency per turn. The parallel move writes the whole register and depends
   * on the source alone, and nothing in this backend reads the half above a
   * scalar.
   */
  movsMove(destination: number, source: number, single: boolean): void {
    if (!single) this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x28);
    this.modrm(source, destination);
  }

  /** A whole number moved into a float register, which is how a bit is turned. */
  movdXmm(destination: number, source: number): void {
    this.byte(0x66);
    this.rex(true, destination, source);
    this.byte(0x0f);
    this.byte(0x6e);
    this.modrm(source, destination);
  }

  /** The bits of a float register moved into a whole number register. */
  movdReg(destination: number, source: number): void {
    this.byte(0x66);
    this.rex(true, source, destination);
    this.byte(0x0f);
    this.byte(0x7e);
    this.modrm(destination, source);
  }

  /** A sign bit turned over, which is a negation of a float. */
  xorFloat(destination: number, source: number): void {
    this.byte(0x66);
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0x57);
    this.modrm(source, destination);
  }

  /**
   * A vector register cleared.
   *
   * `PXOR` with a register as both of its operands is the zero idiom: the
   * processor knows the answer is zero whatever the register held, so it does
   * not wait for the last write to it. `XORPD` is not that instruction — it
   * writes what was there and waits for the last write to know what that was.
   *
   * Clearing a register before writing a conversion into it is what tells the
   * conversion that its answer does not depend on what the register held: the
   * conversion writes the low half of the register and leaves the half above it
   * as it was, so without this it waits for the last write to the register —
   * which, in a loop, is the arithmetic of the turn before it.
   */
  zeroFloat(register: number): void {
    this.byte(0x66);
    this.rex(false, register, register);
    this.byte(0x0f);
    this.byte(0xef);
    this.modrm(register, register);
  }

  /* ---------------------------------------------------------------------- */
  /* EVEX (AVX-512)                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * The opcode map code written in the low bits of EVEX byte 2. `0x01` is the
   * plain 0F map (VMOVUPD, VDIVPD, VADDPD ...), `0x02` is the 0F38 map
   * (VBROADCASTSD ...). The `0x10` bit is fixed for EVEX.
   */
  private static readonly EVEX_MAP_0F = 0x01;
  private static readonly EVEX_MAP_0F38 = 0x02;

  /**
   * The four-byte EVEX prefix: `62`, byte 2, byte 3, byte 4.
   *
   * Byte 2: `~R ~X ~B 1 0 0 0 1` for the 0F map — R, X, B are the bit-inverted
   * high bits of the destination register, the source index and the source
   * base. A register operand is a register rm, so X and B are set (not used).
   * Byte 3: `W ~vvvv 1 pp`, W selects 64 bit, vvvv is the first source register
   * (bit-inverted, low four bits here, high bit in byte 4), pp is 01 for the
   * 66 prefix. Byte 4: `0 LL 0 V' 0 0 0`, LL selects the vector length (2 =
   * 512 bit) and V' is the bit-inverted high bit of vvvv.
   */
  private evex4(
    w: boolean,
    vvvv: number,
    reg: number,
    rm: number | Memory,
    map: number,
    pp: number,
    ll: 0 | 1 | 2,
  ): void {
    this.byte(0x62);
    const rBit = reg >= 8 ? 0 : 1;
    let xBit = 1;
    let bBit = 1;
    if (typeof rm !== "number") {
      const index = fieldOf(rm, "index") as number | null;
      const base = fieldOf(rm, "base") as number | null;
      xBit = index !== null && index >= 8 ? 0 : 1;
      bBit = base !== null && base >= 8 ? 0 : 1;
    }
    this.byte((rBit << 7) | (xBit << 6) | (bBit << 5) | 0x10 | map);
    const byte3 =
      (w ? 0x80 : 0) | ((~vvvv) & 0xf) << 3 | 0x04 | pp;
    this.byte(byte3);
    const vvvvHigh = vvvv >= 16 ? 0 : 1;
    this.byte((ll << 5) | (vvvvHigh << 3));
  }

  /** `VMOVUPD zmm, [mem]` — an unaligned 512-bit load of eight doubles. */
  public evexLoad(register: number, address: Memory): void {
    this.evex4(true, 0, register, address, Encoder.EVEX_MAP_0F, 0b01, 2);
    this.byte(0x10);
    this.modrm(address, register);
  }

  /** `VMOVUPD [mem], zmm` — an unaligned 512-bit store of eight doubles. */
  public evexStore(address: Memory, register: number): void {
    this.evex4(true, 0, register, address, Encoder.EVEX_MAP_0F, 0b01, 2);
    this.byte(0x11);
    this.modrm(address, register);
  }

  /**
   * `VDIVPD zmm_dest, zmm_src1, zmm_src2/m512` — eight packed double divisions
   * at once, one per lane. `source2` may be a register or a memory address.
   */
  public evexDiv(destination: number, source: number, source2: number | Memory): void {
    this.evex4(true, source, destination, source2, Encoder.EVEX_MAP_0F, 0b01, 2);
    this.byte(0x5e);
    this.modrm(source2, destination);
  }

  /**
   * `VMULPD zmm_dest, zmm_src1, zmm_src2/m512` — eight packed double multiplications
   * at once, one per lane. `source2` may be a register or a memory address.
   */
  public evexMul(destination: number, source: number, source2: number | Memory): void {
    this.evex4(true, source, destination, source2, Encoder.EVEX_MAP_0F, 0b01, 2);
    this.byte(0x59);
    this.modrm(source2, destination);
  }

  /**
   * `VADDPD zmm_dest, zmm_src1, zmm_src2/m512` — eight packed double additions
   * at once, one per lane. `source2` may be a register or a memory address.
   */
  public evexAdd(destination: number, source: number, source2: number | Memory): void {
    this.evex4(true, source, destination, source2, Encoder.EVEX_MAP_0F, 0b01, 2);
    this.byte(0x58);
    this.modrm(source2, destination);
  }

  /** `VBROADCASTSD zmm, [m64]` — one double broadcast to all eight lanes. */
  public evexBroadcastSd(register: number, address: Memory): void {
    this.evex4(true, 0, register, address, Encoder.EVEX_MAP_0F38, 0b01, 2);
    this.byte(0x19);
    this.modrm(address, register);
  }

  /** `VMOVAPD zmm_dest, zmm_source` — a 512-bit register-to-register move. */
  public evexMovapd(destination: number, source: number): void {
    this.evex4(true, source, destination, source, Encoder.EVEX_MAP_0F, 0b01, 2);
    this.byte(0x28);
    this.modrm(source, destination);
  }

  /* ---------------------------------------------------------------------- */
  /* Conditions                                                              */
  /* ---------------------------------------------------------------------- */

  /** A condition written into one of the low byte registers. */
  setcc(condition: Condition, register: number): void {
    this.rexByte(0, register);
    this.byte(0x0f);
    this.byte(0x90 + CONDITION[condition]);
    this.modrm(register, 0);
  }

  /** A byte register widened into a whole one, so a condition is a number. */
  movzxReg8(destination: number, source: number): void {
    this.rex(false, destination, source);
    this.byte(0x0f);
    this.byte(0xb6);
    this.modrm(source, destination);
  }

  /**
   * A conditional move: the destination takes the value of the source when
   * the condition holds and keeps what it had when it does not. This is a
   * choice made without a branch, so nothing is guessed and nothing is paid
   * for guessing wrong.
   */
  cmov(condition: Condition, destination: number, source: number | Memory, wide = true): void {
    this.rex(wide, destination, source);
    this.byte(0x0f);
    this.byte(0x40 + CONDITION[condition]);
    this.modrm(source, destination);
  }

}
