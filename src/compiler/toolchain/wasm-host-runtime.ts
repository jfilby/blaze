/**
 * The host ABI of a WebAssembly module.
 *
 * A module reaches the runtime through imports: the host provides the linear
 * memory the module reads and writes, and one function per service the module
 * uses. The table below is the runtime ABI (`runtime/abi.ts`) with the C types
 * replaced by the WebAssembly ones, so the mapping from one to the other is one
 * to one and the spelling of a call carries over unchanged:
 *
 * - a pointer is an `i32` offset into the shared memory;
 * - a `size_t` and a `long long` are an `i64`;
 * - an `int` is an `i32`;
 * - a `double` is an `f64`;
 * - a tagged `BlazeValue` is the 16-byte record `WASM_VALUE_ABI` declares,
 *   whose tag and kind come from the one ABI table the other backends use.
 *
 * The runtime here is the host's own: the generated `.mjs` that runs a module
 * carries the implementations of the services the module imports, and the
 * managed representation is the one the C runtime uses — a typed handle into a
 * registry whose entry states the kind, the length, the ownership and the
 * generation of the slot. A value the module holds and a value the host holds
 * are therefore the same kind of thing.
 *
 * The wide arithmetic is not a service of the runtime ABI but of the kernel
 * beside it, and it is here for the same reason: a module has no instruction
 * that carries a two hundred and fifty six bit number, so it calls the kernel
 * the other two backends call.
 */

import { HANDLE_KINDS, VALUE_LAYOUT, VALUE_TAGS, valueAbiWasmDeclaration } from "../runtime/value-abi.ts";
import {
  WASM_PAGE_SIZE,
  WASM_HOST_HEADER_BYTES,
  WASM_HOST_COUNT_BYTES,
  WASM_HOST_OVERHEAD,
  WASM_REGION_ALIGNMENT,
} from "./wasm-memory.ts";

/**
 * The memory contract the compiler hands the host.
 *
 * `dataBase` is the first address the host may hand out, which is the plan's
 * runtime region; `capacity` is the first address past it, where allocation
 * must fail rather than write over memory the module owns.
 */
export interface WasmHostRuntimeConfig {
  readonly dataBase: number;
  readonly capacity: number;
}

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

/**
 * The tagged value layout and tag numbers for a module, generated from the one
 * ABI table the C header and the Nim adapter use. A value in linear memory is
 * an i64 payload followed by an i32 tag and an i32 kind; no service may infer
 * a value's type from the size of its payload.
 */
export const WASM_VALUE_ABI = valueAbiWasmDeclaration();


/** One service of the host ABI: the name a module imports it under, and its signature. */
export interface HostService {
  /** The name the module imports the service under, which is the runtime's own. */
  readonly symbol: string;
  /** The WebAssembly types of the parameters, in order. */
  readonly params: readonly string[];
  /** The WebAssembly type of the answer, or null where the service answers nothing. */
  readonly result: string | null;
  /** True when the call never comes back to the module that made it. */
  readonly noreturn?: boolean;
}

/**
 * The WebAssembly type of a C type of the runtime ABI.
 *
 * A pointer is an offset into the shared memory and so is an `i32`; a count
 * and a whole number are an `i64`; a `double` is an `f64`; and a function that
 * answers nothing answers nothing at all.
 */

/**
 * The services of the runtime ABI a module may import.
 *
 * The list is the runtime's own: a service that is not here is one a module
 * cannot reach, and the boundary check refuses a module that imports one. The
 * ones that are left out are the ones that are not services of a program but
 * of a host — a promise, a thread team, a region, the command line the host
 * sets up — and a module has no host to ask.
 */
export const EXPOSED_SERVICES: readonly string[] = [
  "blaze_rt_allocate",
  "blaze_rt_allocate_uninitialized",
  "blaze_rt_reallocate",
  "blaze_rt_retain",
  "blaze_rt_release",
  "blaze_rt_string_new",
  "blaze_rt_string_append",
  "blaze_rt_string_clone",
  "blaze_rt_string_length",
  "blaze_rt_text_length",
  "blaze_rt_text_compare",
  "blaze_rt_array_new",
  "blaze_rt_array_resize",
  "blaze_rt_object_new",
  "blaze_rt_object_size",
  "blaze_rt_object_describe",
  "blaze_rt_object_has_field",
  "blaze_rt_fround",
  "blaze_rt_print_text",
  "blaze_rt_print_error_text",
  "blaze_rt_print_text_n",
  "blaze_rt_print_number",
  "blaze_rt_print_whole",
  "blaze_rt_print_newline",
  "blaze_rt_raise",
  "blaze_rt_to_text",
  "blaze_rt_type_of",
  "blaze_rt_to_number",
  "blaze_rt_format_number",
  "blaze_rt_format_number_fixed",
  "blaze_rt_format_number_precision",
  "blaze_rt_random",
  "blaze_rt_monotonic_ms",
  "blaze_rt_monotonic_ns",
  "blaze_rt_argv_count",
  "blaze_rt_argv",
  "blaze_rt_json_parse",
  "blaze_rt_json_stringify",
  "blaze_rt_json_get",
  "blaze_rt_dyn_array_new",
  "blaze_rt_is_array",
  "blaze_rt_box_number",
  "blaze_rt_box_bool",
  "blaze_rt_box_string",
  "blaze_rt_box_null",
  "blaze_rt_array_push",
  "blaze_rt_array_get",
  "blaze_rt_array_set",
  "blaze_rt_array_length",
  "blaze_rt_length",
  "blaze_rt_md5_create",
  "blaze_rt_md5_update",
  "blaze_rt_md5_digest",
  "blaze_rt_file_read",
  "blaze_rt_file_write",
  "blaze_rt_file_exists",
  "blaze_rt_file_kind",
  "blaze_rt_path_exists",
  "blaze_rt_path_kind",
  "blaze_rt_file_size",
  "blaze_rt_dir_list",
  "blaze_rt_dir_make",
  "blaze_rt_path_rename",
  "blaze_rt_path_remove",
  "blaze_rt_file_copy",
  "blaze_rt_file_append",
  "blaze_rt_file_read_text",
  "blaze_rt_file_sync",
  "blaze_rt_host_platform",
  "blaze_rt_host_architecture",
  "blaze_rt_process_run",
  "blaze_rt_stream_is_tty",
  "blaze_rt_set_exit_code",
  "blaze_rt_exit_code",
  "blaze_rt_read_line",
  "blaze_rt_cwd",
  "blaze_rt_process_id",
  "blaze_rt_cpu_count",
  "blaze_rt_sleep_ms",
  "blaze_rt_env_get",
  "blaze_rt_path_dirname",
  "blaze_rt_path_normalize",
  "blaze_rt_path_join",
];

/**
 * The wide arithmetic, which is the kernel beside the runtime ABI rather than
 * a part of it: a module has no instruction that carries a two hundred and
 * fifty six bit number, so it calls the kernel the other two backends call.
 */
export const WIDE_SERVICES: readonly HostService[] = [
  { symbol: "blaze_rt_u256_from_u64", params: ["i32", "i64"], result: null },
  { symbol: "blaze_rt_u256_from_u64x2", params: ["i32", "i64", "i64"], result: null },
  { symbol: "blaze_rt_u256_from_u64x4", params: ["i32", "i64", "i64", "i64", "i64"], result: null },
  { symbol: "blaze_rt_u256_mul", params: ["i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_div", params: ["i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_mod", params: ["i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_invert_mod", params: ["i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_add_mod", params: ["i32", "i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_sub_mod", params: ["i32", "i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_mul_mod", params: ["i32", "i32", "i32", "i32"], result: null },
  { symbol: "blaze_rt_u256_less", params: ["i32", "i32"], result: "i32" },
  { symbol: "blaze_rt_u256_equal", params: ["i32", "i32"], result: "i32" },
  { symbol: "blaze_rt_print_u256", params: ["i32"], result: null },
];

/**
 * The services whose WebAssembly signature is not the C one with its types
 * replaced.
 *
 * The C ABI carries a text into the dynamic side as a double: the pointer is
 * put in a double because everything on that side of the wall is a double, and
 * the runtime reads the pointer back out of it. The WebAssembly ABI has a
 * pointer of its own — an offset into the shared memory — and every other
 * service of the table that takes a text takes it that way. So this one
 * service takes the offset itself, and the host reads the text at it.
 */
export const SIGNATURE_OVERRIDES: Record<string, { params: readonly string[]; result: string | null }> = {
  blaze_rt_json_parse: { params: ["i32"], result: "f64" },
};

/**
 * The text helpers, which stand beside the runtime ABI the way the wide
 * kernel does: they are not services a host of the ABI provides but
 * operations over the texts the runtime lays out, and they are here so a
 * module reads a text apart the way a native program does.
 *
 * The indexes travel as numbers, which is what a module carries an index of
 * a text as on this side of the wall: everything else it holds there is a
 * number too, and the host reads the whole number off it.
 */
export const TEXT_SERVICES: readonly HostService[] = [
  { symbol: "blaze_rt_parse_int", params: ["i32", "f64"], result: "f64" },
  { symbol: "blaze_rt_from_code_point", params: ["f64"], result: "i32" },
  { symbol: "blaze_rt_text_code_point_at", params: ["i32", "f64"], result: "f64" },
  { symbol: "blaze_rt_text_bytes", params: ["i32"], result: "i32" },
  { symbol: "blaze_rt_view_load_float", params: ["i32", "f64", "f64"], result: "f64" },
  { symbol: "blaze_rt_view_store_float", params: ["i32", "f64", "f64", "f64"], result: null },
  { symbol: "blaze_rt_text_index_of", params: ["i32", "i32"], result: "f64" },
  { symbol: "blaze_rt_text_slice", params: ["i32", "f64", "f64"], result: "i32" },
  { symbol: "blaze_rt_text_trim", params: ["i32"], result: "i32" },
  { symbol: "blaze_rt_text_trim_start", params: ["i32"], result: "i32" },
  { symbol: "blaze_rt_text_trim_end", params: ["i32"], result: "i32" },
  { symbol: "blaze_rt_text_lower", params: ["i32"], result: "i32" },
  { symbol: "blaze_rt_text_upper", params: ["i32"], result: "i32" },
];

/**
 * The services of the host ABI, by the name they are imported under.
 *
 * The table is the runtime ABI with the C types replaced by the WebAssembly
 * ones, so the mapping from one to the other is one to one and the spelling of
 * a call carries over unchanged.
 */
export const HOST_SERVICES: readonly HostService[] = [
  {
    "symbol": "blaze_rt_allocate",
    "params": [
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_allocate_uninitialized",
    "params": [
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_fround",
    "params": [
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_json_parse",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_json_stringify",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_md5_create",
    "params": [],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_md5_update",
    "params": [
      "f64",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_md5_digest",
    "params": [
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_read",
    "params": [
      "i32",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_write",
    "params": [
      "i32",
      "i32",
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_exists",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_size",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_kind",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_dir_make",
    "params": [
      "i32",
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_copy",
    "params": [
      "i32",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_process_id",
    "params": [],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_host_platform",
    "params": [],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_cpu_count",
    "params": [],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_sync",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_sleep_ms",
    "params": [
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_env_get",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_path_dirname",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_path_normalize",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_path_join",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_array_push",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_array_get",
    "params": [
      "i32",
      "f64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_array_length",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_array_set",
    "params": [
      "i32",
      "f64",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_dyn_array_new",
    "params": [],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_is_array",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_to_text",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_type_of",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_box_number",
    "params": [
      "f64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_box_bool",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_box_string",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_box_null",
    "params": [],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_json_get",
    "params": [
      "f64",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_random",
    "params": [],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_monotonic_ms",
    "params": [],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_monotonic_ns",
    "params": [],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_to_number",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_reallocate",
    "params": [
      "i32",
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_string_append",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_retain",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_release",
    "params": [
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_string_new",
    "params": [
      "i32",
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_string_length",
    "params": [
      "i32"
    ],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_text_length",
    "params": [
      "i32"
    ],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_string_clone",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_compare",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_array_new",
    "params": [
      "i64",
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_array_resize",
    "params": [
      "i32",
      "i64",
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_object_new",
    "params": [
      "i64",
      "i64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_object_size",
    "params": [
      "i32"
    ],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_object_describe",
    "params": [
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_object_has_field",
    "params": [
      "i32",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_argv_count",
    "params": [],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_argv",
    "params": [
      "i64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_print_text",
    "params": [
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_print_error_text",
    "params": [
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_print_text_n",
    "params": [
      "i32",
      "i64"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_print_number",
    "params": [
      "f64"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_print_whole",
    "params": [
      "i64",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_format_number",
    "params": [
      "f64",
      "i32",
      "i64"
    ],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_format_number_fixed",
    "params": [
      "f64",
      "i32",
      "i32",
      "i64"
    ],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_format_number_precision",
    "params": [
      "f64",
      "i32",
      "i32",
      "i64"
    ],
    "result": "i64"
  },
  {
    "symbol": "blaze_rt_print_newline",
    "params": [],
    "result": null
  },
  {
    "symbol": "blaze_rt_raise",
    "params": [
      "i32"
    ],
    "result": null,
    "noreturn": true
  },
  {
    "symbol": "blaze_rt_cwd",
    "params": [],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_dir_list",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_exit_code",
    "params": [],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_append",
    "params": [
      "i32",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_file_read_text",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_host_architecture",
    "params": [],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_length",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_path_exists",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_path_kind",
    "params": [
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_path_remove",
    "params": [
      "i32",
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_path_rename",
    "params": [
      "i32",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_process_run",
    "params": [
      "i32",
      "i32",
      "f64",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_read_line",
    "params": [],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_set_exit_code",
    "params": [
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_stream_is_tty",
    "params": [
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_u256_from_u64",
    "params": [
      "i32",
      "i64"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_from_u64x2",
    "params": [
      "i32",
      "i64",
      "i64"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_from_u64x4",
    "params": [
      "i32",
      "i64",
      "i64",
      "i64",
      "i64"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_mul",
    "params": [
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_div",
    "params": [
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_mod",
    "params": [
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_invert_mod",
    "params": [
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_add_mod",
    "params": [
      "i32",
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_sub_mod",
    "params": [
      "i32",
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_mul_mod",
    "params": [
      "i32",
      "i32",
      "i32",
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_u256_less",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_u256_equal",
    "params": [
      "i32",
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_print_u256",
    "params": [
      "i32"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_parse_int",
    "params": [
      "i32",
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_from_code_point",
    "params": [
      "f64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_code_point_at",
    "params": [
      "i32",
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_text_bytes",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_view_load_float",
    "params": [
      "i32",
      "f64",
      "f64"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_view_store_float",
    "params": [
      "i32",
      "f64",
      "f64",
      "f64"
    ],
    "result": null
  },
  {
    "symbol": "blaze_rt_text_index_of",
    "params": [
      "i32",
      "i32"
    ],
    "result": "f64"
  },
  {
    "symbol": "blaze_rt_text_slice",
    "params": [
      "i32",
      "f64",
      "f64"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_trim",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_trim_start",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_trim_end",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_lower",
    "params": [
      "i32"
    ],
    "result": "i32"
  },
  {
    "symbol": "blaze_rt_text_upper",
    "params": [
      "i32"
    ],
    "result": "i32"
  }
];
/** Every service by name, so a lowering asks for one without searching. */
/** The service a symbol names, or null where the host does not implement it. */
export function hostServiceBySymbol(symbol: string): HostService | null {
  for (const service of HOST_SERVICES) {
    if (service.symbol === symbol) return service;
  }
  return null;
}

/** The name the memory is imported under, which is not a service. */
export const MEMORY_IMPORT = "memory";

/** The name the power is imported under, which is not a service either. */
export const POW_IMPORT = "pow";

/**
 * The signature of a service, as the type section writes it: the parameters and
 * the result, or null where the service answers nothing.
 */
export function serviceSignature(service: HostService): { params: readonly string[]; result: string | null } {
  return { params: fieldOf(service, "params") as readonly string[], result: fieldOf(service, "result") as string | null };
}

/* -------------------------------------------------------------------------- */
/* The runtime the host carries                                                 */
/* -------------------------------------------------------------------------- */

/**
 * One part of the runtime the generated host carries.
 *
 * A part with a service is the implementation of that service and is written
 * only when the module imported it: a service the module did not import is not
 * implemented and not paid for. A part with no service is a helper every
 * implementation needs, and is written once.
 */
interface RuntimePart {
  /** The service this part implements, or null for a helper. */
  readonly service: string | null;
  readonly source: string;
}

/**
 * The runtime helpers, as the source of the generated host.
 *
 * The memory is the host's and the host's allocator is the one that hands out
 * memory: a module never grows the memory itself and never writes below the
 * boundary the plan gives it, except into the scratch the module owns. A host
 * built without a plan starts at the boundary the module publishes.
 */
function runtimeHelpers(config: WasmHostRuntimeConfig | undefined): string {
  const dataBase = config === undefined ? WASM_PAGE_SIZE : config.dataBase;
  const limit = config === undefined ? Number.MAX_SAFE_INTEGER : config.capacity;
  return `
/* The managed representation: a forty-eight byte header, a count word and the
   payload, in that order, so a value the module holds and a value the host
   holds are the same kind of thing.

   The count word is the one thing the C runtime does not have: a C buffer is
   handed over with its length beside it, and a WebAssembly buffer is a bare
   offset into the memory, so the count is written in the word the offset sits
   one before. The module reads the length of a buffer from there, and the host
   writes it there for a buffer it hands over and for one the module makes. */
const PAGE = ${WASM_PAGE_SIZE};
const HEADER = ${WASM_HOST_HEADER_BYTES};
const COUNT = ${WASM_HOST_COUNT_BYTES};
const OVERHEAD = ${WASM_HOST_OVERHEAD};
const MAGIC = 0x424c415a45525400n;
const ALIGNMENT = ${WASM_REGION_ALIGNMENT};

let memory = null;
let cursor = ${dataBase};
const ALLOC_LIMIT = ${limit};
let textStyle = 0;
let lastError = "";
const freeBlocks = new Map();
/* Slot 0 stays reserved: 0 is not a dynamic value, it is the nothing a
   missing field answers, the way the C runtime reserves it. */
const dynValues = [null];

/* The arguments the program was given. A module has no process of its own, so
   the arguments it reads are the ones the host was started with. */
let programArguments = [];

/* One command line argument as the number the source reads it as. The source
   reads an argument the way the language reads a string as a number: the
   spaces around it are not part of it, a base written before the digits is
   read in that base, and an argument that is not a number at all is NaN
   rather than a zero the source never wrote. */
function programNumberOf(text) {
  const trimmed = String(text).trim();
  if (trimmed === "") return 0;
  /* A base written before the digits is read in that base, one digit at a
     time: 0b101 is five, 0o17 is fifteen, and a prefix with no digits behind
     it is not a number. */
  const base = trimmed.length > 2 && trimmed[0] === "0"
    ? trimmed[1] === "x" || trimmed[1] === "X" ? 16
      : trimmed[1] === "o" || trimmed[1] === "O" ? 8
      : trimmed[1] === "b" || trimmed[1] === "B" ? 2
      : 0
    : 0;
  if (base !== 0) {
    let value = 0;
    for (const digit of trimmed.slice(2)) {
      const letter = digit.codePointAt(0);
      const place = letter >= 48 && letter <= 57 ? letter - 48
        : letter >= 97 && letter <= 122 ? letter - 97 + 10
        : letter >= 65 && letter <= 90 ? letter - 65 + 10
        : -1;
      if (place < 0 || place >= base) return NaN;
      value = value * base + place;
    }
    return value;
  }
  /* What is left is a decimal, which is the one form a sign is written in front
     of, and the one word a decimal may spell. */
  let body = trimmed;
  let negative = false;
  if (body.startsWith("+") || body.startsWith("-")) {
    negative = body.startsWith("-");
    body = body.slice(1);
  }
  if (body === "") return NaN;
  if (body === "Infinity") return negative ? -Infinity : Infinity;
  /* A base is never written behind a sign, and a base with no digits behind it
     is not a number: neither is anything the language does not read as one. */
  if (!/^[0-9.]/.test(body)) return NaN;
  if (body[0] === "0" && "xXoObB".includes(body[1] ?? "")) return NaN;
  const value = Number(body);
  if (Number.isNaN(value)) return NaN;
  return negative ? -value : value;
}

/* The host tells the runtime what the program was given, the way the driver of
   a native program tells it. The count the runtime answers is the length of
   process.argv: the program, the file it runs, and the arguments it was
   given, so the first argument is at the index two. */
export function setArguments(values) {
  programArguments = values.map((value) => programNumberOf(value));
}

/* A raise is the runtime's own way of stopping a program, and it is not a
   fault: the host catches it and reports it the way the C runtime does. */
export class BlazeError extends Error {}

/* The memory the module and the host share. The host creates it and hands it
   over; a reader of the runtime that is not the host sets it itself. */
export function setMemory(value) {
  memory = value;
}


function view() {
  return new DataView(memory.buffer);
}

/* The tagged value a module writes into linear memory. The payload, tag and
   kind are placed there by the lowering, which knows the type of the value;
   the host reads them instead of inferring a type from the payload. */
function taggedValueAt(address) {
  const bytes = view();
  const payload = bytes.getFloat64(address, true);
  const tag = bytes.getInt32(address + ${VALUE_LAYOUT.tag.offset}, true);
  const kind = bytes.getInt32(address + ${VALUE_LAYOUT.kind.offset}, true);
  return { payload, tag, kind };
}

/* The number a tagged record carries: a number or a truth keeps its IEEE bits,
   a handle is the slot index the registry gave it. */
function taggedPayloadAt(address) {
  return taggedValueAt(address).payload;
}

/* A handle the host answered, stored as the integer slot in the payload. */
function writeTaggedHandle(handle, kind) {
  const address = block(16, 8, false);
  const bytes = view();
  bytes.setFloat64(address, handle, true);
  bytes.setInt32(address + ${VALUE_LAYOUT.tag.offset}, ${VALUE_TAGS.handle}, true);
  bytes.setInt32(address + ${VALUE_LAYOUT.kind.offset}, kind, true);
  return address;
}

/* The other direction: a value the host answered, written into memory as the
   same 16-byte record the module writes. */
function writeTagged(payload, tag, kind) {
  const address = block(16, 8, false);
  const bytes = view();
  if (typeof payload === "number") bytes.setFloat64(address, payload, true);
  else bytes.setBigUint64(address, BigInt(payload), true);
  bytes.setInt32(address + ${VALUE_LAYOUT.tag.offset}, tag, true);
  bytes.setInt32(address + ${VALUE_LAYOUT.kind.offset}, kind, true);
  return address;
}

function alignUp(value, at) {
  const rest = value % at;
  return rest === 0 ? value : value + (at - rest);
}

function growTo(end) {
  if (!Number.isSafeInteger(end) || end > ALLOC_LIMIT) {
    throw new Error("blaze: the WebAssembly host has exhausted its planned memory region");
  }
  const bytes = memory.buffer.byteLength;
  if (end > bytes) memory.grow(Math.ceil((end - bytes) / PAGE) + 1);
}

/* The size class a block of so many bytes is pooled under. A block is taken
   again when one of its class is free, so a loop that builds a value per turn
   does not ask the host for a new page every turn. */
function classOf(bytes) {
  if (bytes > ${WASM_PAGE_SIZE}) return bytes;
  let size = 16;
  while (size < bytes) size *= 2;
  return size;
}

function readHeader(pointer) {
  const at = pointer - OVERHEAD;
  const data = view();
  return {
    magic: data.getBigUint64(at, true),
    length: Number(data.getBigUint64(at + 16, true)),
    alignment: Number(data.getBigUint64(at + 24, true)),
    references: Number(data.getBigUint64(at + 32, true)),
    capacity: Number(data.getBigUint64(at + 40, true)),
    descriptor: Number(data.getBigUint64(at + 48, true)),
  };
}

function writeHeader(pointer, length, alignment, references, capacity) {
  const at = pointer - OVERHEAD;
  const data = view();
  data.setBigUint64(at, MAGIC, true);
  data.setBigUint64(at + 8, BigInt(pointer), true);
  data.setBigUint64(at + 16, BigInt(length), true);
  data.setBigUint64(at + 24, BigInt(alignment), true);
  data.setBigUint64(at + 32, BigInt(references), true);
  data.setBigUint64(at + 40, BigInt(capacity), true);
  data.setBigUint64(at + 48, 0n, true);
  data.setBigUint64(at + 56, 0n, true);
}

/* The field names a descriptor holds, NUL separated and ending in an empty
   name. */
function descriptorHasField(descriptor, wanted) {
  const bytes = new Uint8Array(memory.buffer);
  let at = descriptor;
  while (at < bytes.length && bytes[at] !== 0) {
    let end = at;
    while (end < bytes.length && bytes[end] !== 0) end += 1;
    if (new TextDecoder().decode(bytes.slice(at, end)) === wanted) return true;
    at = end + 1;
  }
  return false;
}

/* The count of the elements a buffer holds, which is the word the offset sits
   one before. */
function writeCount(pointer, count) {
  view().setBigUint64(pointer - COUNT, BigInt(count), true);
}

function readCount(pointer) {
  return Number(view().getBigUint64(pointer - COUNT, true));
}

/* A block of the host's memory: the header, the count word and the payload,
   in that order, with the payload at the address the module is handed. */
function block(bytes, alignment, cleared) {
  const size = Math.max(1, bytes);
  const cls = classOf(size);
  const pooled = freeBlocks.get(cls);
  if (pooled !== undefined && pooled.length > 0) {
    const pointer = pooled.pop();
    writeHeader(pointer, size, alignment, 1, cls);
    writeCount(pointer, 0);
    if (cleared) new Uint8Array(memory.buffer, pointer, size).fill(0);
    return pointer;
  }
  const pointer = alignUp(cursor + OVERHEAD, alignment);
  const end = pointer + size;
  growTo(end);
  cursor = end;
  writeHeader(pointer, size, alignment, 1, cls);
  writeCount(pointer, 0);
  if (cleared) new Uint8Array(memory.buffer, pointer, size).fill(0);
  return pointer;
}

/* The bytes of a text, whether the runtime allocated it or the compiler wrote
   it out. A managed text carries its length in the header in front of it; a
   literal has no header and is measured by scanning it. */
function textBytes(pointer) {
  if (pointer === 0) return new Uint8Array(0);
  const bytes = new Uint8Array(memory.buffer);
  const header = readHeader(pointer);
  if (header.magic === MAGIC) {
    const length = Math.max(0, header.length - 1);
    return bytes.slice(pointer, pointer + length);
  }
  let at = pointer;
  while (at < bytes.length && bytes[at] !== 0) at += 1;
  return bytes.slice(pointer, at);
}

/* A text of its own, laid out in the host's memory the way the runtime lays
   one out: the bytes, and a terminator the length does not count. */
function makeText(text) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  const pointer = block(bytes.length + 1, ALIGNMENT, false);
  const target = new Uint8Array(memory.buffer, pointer, bytes.length + 1);
  target.set(bytes, 0);
  target[bytes.length] = 0;
  return pointer;
}

/* A dynamic text handle carries the bytes of its text, not a decoded string:
   a file can hold bytes that are not UTF-8, and a text is its bytes. Handles
   the JSON services make from a JavaScript string carry that string instead,
   so both shapes are read through these helpers. */
function textHandleBytes(boxed) {
  if (boxed === null || boxed === undefined) return new Uint8Array(0);
  if (boxed.bytes !== undefined) return boxed.bytes;
  return new TextEncoder().encode(typeof boxed.text === "string" ? boxed.text : "");
}

function textHandleString(boxed) {
  if (boxed !== null && boxed !== undefined && typeof boxed.text === "string") return boxed.text;
  return new TextDecoder().decode(textHandleBytes(boxed));
}

function dynRegister(value) {
  /* Handle 0 is not a dynamic value: it is the nothing a missing field
     answers. The slot stays reserved, the way the C runtime reserves it. */
  dynValues.push(value);
  return dynValues.length - 1;
}

function dynLookup(handle) {
  const at = Math.trunc(handle);
  if (at <= 0 || !Number.isFinite(at) || at >= dynValues.length) return null;
  return dynValues[at];
}

/* The shortest decimal that reads back as a value, placed the way the source
   language places it: in full from 1e-6 up to 1e21, and in exponential form
   outside that range. The C runtime writes the same number the same way, and
   the two hosts have to agree. */
function formatNumber(value) {
  if (Number.isNaN(value)) return textStyle === 1 ? "nan" : "NaN";
  if (!Number.isFinite(value)) {
    const infinity = textStyle === 1 ? "inf" : "Infinity";
    return value < 0 ? "-" + infinity : infinity;
  }
  if (value === 0) return textStyle === 1 ? (Object.is(value, -0) ? "-0.0" : "0.0") : "0";
  const negative = value < 0;
  const magnitude = negative ? -value : value;
  let written;
  if (magnitude < 9007199254740992 && Number.isInteger(magnitude)) {
    written = BigInt(magnitude).toString();
    if (textStyle === 1) written += ".0";
  } else {
    const scientific = magnitude.toExponential();
    const mark = scientific.indexOf("e");
    const exponent = Number(scientific.slice(mark + 1));
    const digits = scientific.slice(0, mark).replace(".", "");
    const count = digits.length;
    const point = exponent + 1;
    const lowest = textStyle === 1 ? -3 : -5;
    const highest = textStyle === 1 ? 16 : 21;
    if (point >= lowest && point <= highest) {
      if (point <= 0) written = "0." + "0".repeat(-point) + digits;
      else if (point >= count) written = digits + "0".repeat(point - count) + (textStyle === 1 ? ".0" : "");
      else written = digits.slice(0, point) + "." + digits.slice(point);
    } else {
      const scale = point - 1;
      written = count > 1 ? digits[0] + "." + digits.slice(1) : digits;
      written += "e" + (scale < 0 ? "-" : "+") + String(Math.abs(scale));
    }
  }
  return negative ? "-" + written : written;
}

/* A number written at a fixed number of digits after the point, which is what
   x.toFixed(d) writes: the same digits every time, rounded at the last of
   them, and never the exponent form the shortest writing falls back on. */
function formatNumberFixed(value, digits) {
  if (Number.isNaN(value) || !Number.isFinite(value) || Math.abs(value) >= 1e21) return formatNumber(value);
  const wanted = digits < 0 ? 0 : digits > 100 ? 100 : digits;
  let written = value.toFixed(wanted);
  if (written.startsWith("-") && Number(value) === 0) written = written.slice(1);
  return written;
}

/* A number written at a count of significant digits, which is what
   x.toPrecision(p) writes: p digits from the first one that is not zero, in
   full unless the decimal exponent is below -6 or at least p. The language's
   own method writes it, so the host and a compiled program agree. */
function formatNumberPrecision(value, digits) {
  if (!Number.isFinite(value)) return formatNumber(value);
  const wanted = digits < 1 ? 1 : digits > 100 ? 100 : digits;
  return value.toPrecision(wanted);
}

/* POSIX path work, the twin of the C runtime's: a path is the text the source
   wrote, and the three operations answer the text the language reads it as. */
function pathNormalize(path) {
  const absolute = path.startsWith("/");
  const trailing = path.endsWith("/");
  const parts = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  if (parts.length === 0) return absolute ? "/" : trailing ? "./" : ".";
  const joined = (absolute ? "/" : "") + parts.join("/");
  return trailing ? joined + "/" : joined;
}

function pathDirname(path) {
  if (path === "") return ".";
  const hasRoot = path.startsWith("/");
  let end = -1;
  let matchedSlash = true;
  for (let at = path.length - 1; at >= 1; at -= 1) {
    if (path[at] === "/") {
      if (!matchedSlash) {
        end = at;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? "/" : ".";
  if (hasRoot && end === 1) return "//";
  return path.slice(0, end);
}

function pathJoin(left, right) {
  if (left === "") return pathNormalize(right);
  if (right === "") return pathNormalize(left);
  return pathNormalize(left + "/" + right);
}

function writeOut(bytes) {
  process.stdout.write(Buffer.from(bytes));
}

/* The error stream is the runtime's own, and it is not buffered with the
   output: a program that prints a line and then fails has both. */
function writeError(bytes) {
  process.stderr.write(Buffer.from(bytes));
}
`;
}

/** The implementation of each service, as the source of the generated host. */
const RUNTIME_SERVICES: readonly RuntimePart[] = [
  {
    service: "blaze_rt_allocate",
    source: `
export function blaze_rt_allocate(bytes) {
  return block(Number(bytes), ALIGNMENT, true);
}
`,
  },
  {
    service: "blaze_rt_allocate_uninitialized",
    source: `
export function blaze_rt_allocate_uninitialized(bytes) {
  return block(Number(bytes), ALIGNMENT, false);
}
`,
  },
  {
    service: "blaze_rt_reallocate",
    source: `
export function blaze_rt_reallocate(pointer, bytes) {
  const size = Number(bytes);
  if (pointer === 0) return block(size, ALIGNMENT, true);
  const header = readHeader(pointer);
  if (size <= header.capacity) {
    if (size > header.length) new Uint8Array(memory.buffer, pointer + header.length, size - header.length).fill(0);
    writeHeader(pointer, size, header.alignment, header.references, header.capacity);
    return pointer;
  }
  const wanted = header.capacity + Math.floor(header.capacity / 2) + 16;
  const grown = block(size < wanted ? wanted : size, header.alignment, false);
  new Uint8Array(memory.buffer, grown, header.length).set(new Uint8Array(memory.buffer, pointer, header.length));
  /* The block that was moved is released, and a release is the runtime's own
     counting, so the header is written here rather than through a call the
     module may not have imported. */
  const at = pointer - OVERHEAD;
  view().setBigUint64(at, 0n, true);
  const pooled = freeBlocks.get(header.capacity);
  if (pooled === undefined) freeBlocks.set(header.capacity, [pointer]);
  else pooled.push(pointer);
  return grown;
}
`,
  },
  {
    service: "blaze_rt_retain",
    source: `
export function blaze_rt_retain(pointer) {
  if (pointer === 0) return 0;
  const header = readHeader(pointer);
  writeHeader(pointer, header.length, header.alignment, header.references + 1, header.capacity);
  return pointer;
}
`,
  },
  {
    service: "blaze_rt_release",
    source: `
export function blaze_rt_release(pointer) {
  if (pointer === 0) return;
  const header = readHeader(pointer);
  if (header.references > 1) {
    writeHeader(pointer, header.length, header.alignment, header.references - 1, header.capacity);
    return;
  }
  const at = pointer - OVERHEAD;
  view().setBigUint64(at, 0n, true);
  const cls = header.capacity;
  const pooled = freeBlocks.get(cls);
  if (pooled === undefined) freeBlocks.set(cls, [pointer]);
  else pooled.push(pointer);
}
`,
  },
  {
    service: "blaze_rt_string_new",
    source: `
export function blaze_rt_string_new(bytes, length) {
  const count = Number(length);
  const source = bytes === 0 ? new Uint8Array(0) : new Uint8Array(memory.buffer, bytes, count);
  return makeText(source);
}
`,
  },
  {
    service: "blaze_rt_string_append",
    source: `
export function blaze_rt_string_append(left, right) {
  const one = textBytes(left);
  const two = textBytes(right);
  const joined = new Uint8Array(one.length + two.length);
  joined.set(one, 0);
  joined.set(two, one.length);
  return makeText(joined);
}
`,
  },
  {
    service: "blaze_rt_string_clone",
    source: `
export function blaze_rt_string_clone(text) {
  return makeText(textBytes(text));
}
`,
  },
  {
    service: "blaze_rt_string_length",
    source: `
export function blaze_rt_string_length(text) {
  if (text === 0) return 0n;
  return BigInt(readHeader(text).length - 1);
}
`,
  },
  {
    service: "blaze_rt_text_length",
    source: `
export function blaze_rt_text_length(text) {
  return BigInt(textBytes(text).length);
}
`,
  },
  {
    service: "blaze_rt_text_compare",
    source: `
export function blaze_rt_text_compare(left, right) {
  /* Two texts are compared by what they say and not by where they are: a text
     built at run time and one written out are two addresses that can say the
     same thing. A text that is nothing is the smaller of the two, so two
     texts that are nothing are the same thing. The bytes are compared as the
     C library compares them: one byte at a time, the first difference
     deciding, and a byte read as the unsigned number it is. */
  if (left === 0 || right === 0) {
    if (left === right) return 0;
    return left === 0 ? -1 : 1;
  }
  const one = textBytes(left);
  const two = textBytes(right);
  const shared = Math.min(one.length, two.length);
  for (let at = 0; at < shared; at += 1) {
    if (one[at] !== two[at]) return one[at] < two[at] ? -1 : 1;
  }
  if (one.length === two.length) return 0;
  return one.length < two.length ? -1 : 1;
}
`,
  },
  {
    service: "blaze_rt_array_new",
    source: `
export function blaze_rt_array_new(count, elementSize) {
  const elements = Number(count);
  const width = Number(elementSize);
  const pointer = block(elements * width, ALIGNMENT, true);
  /* The count of the elements is the word the offset sits one before, which is
     where the module reads the length of a buffer from. */
  writeCount(pointer, elements);
  return pointer;
}
`,
  },
  {
    service: "blaze_rt_array_resize",
    source: `
export function blaze_rt_array_resize(pointer, count, elementSize) {
  return blaze_rt_reallocate(pointer, Number(count) * Number(elementSize));
}
`,
  },
  {
    service: "blaze_rt_object_new",
    source: `
export function blaze_rt_object_new(bytes, alignment) {
  const at = Number(alignment) === 0 ? ALIGNMENT : Number(alignment);
  return block(Number(bytes), at, true);
}
`,
  },
  {
    service: "blaze_rt_object_describe",
    source: `
export function blaze_rt_object_describe(object, descriptor) {
  if (Number(object) === 0) return;
  view().setBigUint64(Number(object) - OVERHEAD + 48, BigInt(descriptor), true);
}
`,
  },
  {
    service: "blaze_rt_object_has_field",
    source: `
export function blaze_rt_object_has_field(object, field) {
  const pointer = Number(object);
  if (pointer === 0) return 0;
  const descriptor = Number(view().getBigUint64(pointer - OVERHEAD + 48, true));
  if (descriptor === 0) return 0;
  const wanted = new TextDecoder().decode(textBytes(Number(field)));
  return descriptorHasField(descriptor, wanted) ? 1 : 0;
}
`,
  },
  {
    service: "blaze_rt_object_size",
    source: `
export function blaze_rt_object_size(pointer) {
  if (pointer === 0) return 0n;
  return BigInt(readHeader(pointer).length);
}
`,
  },
  {
    service: "blaze_rt_fround",
    source: `
export function blaze_rt_fround(value) {
  return Math.fround(value);
}
`,
  },
  {
    service: "blaze_rt_print_text",
    source: `
export function blaze_rt_print_text(text) {
  writeOut(textBytes(text));
}
`,
  },
  {
    service: "blaze_rt_print_error_text",
    source: `
export function blaze_rt_print_error_text(text) {
  writeError(textBytes(text));
}
`,
  },
  {
    service: "blaze_rt_print_text_n",
    source: `
export function blaze_rt_print_text_n(text, length) {
  const count = Number(length);
  if (text === 0) return;
  writeOut(new Uint8Array(memory.buffer, text, count));
}
`,
  },
  {
    service: "blaze_rt_print_number",
    source: `
export function blaze_rt_print_number(value) {
  if (value === 0 && Object.is(value, -0)) {
    writeOut(new TextEncoder().encode(textStyle === 1 ? "-0.0" : "-0"));
    return;
  }
  writeOut(new TextEncoder().encode(formatNumber(value)));
}
`,
  },
  {
    service: "blaze_rt_print_whole",
    source: `
export function blaze_rt_print_whole(value, bigint) {
  const magnitude = value < 0n ? -value : value;
  let written = magnitude.toString();
  if (value < 0n) written = "-" + written;
  if (bigint !== 0 && textStyle !== 1) written += "n";
  writeOut(new TextEncoder().encode(written));
}
`,
  },
  {
    service: "blaze_rt_print_newline",
    source: `
export function blaze_rt_print_newline() {
  process.stdout.write("\\n");
}
`,
  },
  {
    service: "blaze_rt_raise",
    source: `
export function blaze_rt_raise(message) {
  lastError = new TextDecoder().decode(textBytes(message));
  throw new BlazeError(lastError);
}
`,
  },
  {
    service: "blaze_rt_to_text",
    source: `
export function blaze_rt_to_text(address) {
  const tagged = taggedValueAt(address);
  if (tagged.kind === ${HANDLE_KINDS.string}) return makeText(textBytes(tagged.payload));
  const value = tagged.payload;
  const boxed = dynLookup(value);
  if (boxed === null) return makeText(formatNumber(value));
  if (boxed.kind === "number") return makeText(formatNumber(boxed.number));
  if (boxed.kind === "bool") return makeText(boxed.number ? (textStyle === 1 ? "True" : "true") : (textStyle === 1 ? "False" : "false"));
  if (boxed.kind === "text") return makeText(textHandleBytes(boxed));
  if (boxed.kind === "null") return makeText(textStyle === 1 ? "None" : "null");
  if (boxed.kind === "array") {
    const parts = boxed.items.map((item) => {
      const inner = dynLookup(item);
      const text = new TextDecoder().decode(textBytes(blaze_rt_to_text(item)));
      return inner !== null && inner.kind === "text" ? '"' + text + '"' : text;
    });
    return makeText("[" + parts.join(",") + "]");
  }
  if (boxed.kind === "object") return makeText(jsonText(value));
  if (boxed.kind === "value") {
    /* A value a parse read is the JavaScript value it parsed to, and the text
       the language writes it as is that value's own: a string is its text and
       not the quoted JSON of it, a number its digits. What is left is a tree,
       which is the JSON it was read from. */
    const inner = boxed.value;
    if (inner === null) return makeText(textStyle === 1 ? "None" : "null");
    if (typeof inner === "string") return makeText(inner);
    if (typeof inner === "number") return makeText(formatNumber(inner));
    if (typeof inner === "boolean") return makeText(inner ? (textStyle === 1 ? "True" : "true") : (textStyle === 1 ? "False" : "false"));
    return makeText(jsonText(value));
  }
  return makeText("null");
}
`,
  },
  {
    service: "blaze_rt_type_of",
    source: `
export function blaze_rt_type_of(address) {
  const value = taggedValueAt(address);
  if (value.tag === ${VALUE_TAGS.number} || value.kind === ${HANDLE_KINDS.number}) return makeText("number");
  if (value.tag === ${VALUE_TAGS.boolean} || value.kind === ${HANDLE_KINDS.boolean}) return makeText("boolean");
  if (value.kind === ${HANDLE_KINDS.string}) return makeText("string");
  if (value.tag === ${VALUE_TAGS.handle}) {
    const boxed = dynLookup(value.payload);
    // A parse read answers a handle whose static kind is the document it came
    // from, not the kind of the value it parsed to. Ask the value itself, the
    // way the C runtime asks the dynamic handle's kind, so the typeof question
    // on a parsed string answers "string" rather than "object".
    if (boxed !== null && boxed.kind === "value") {
      const inner = boxed.value;
      if (typeof inner === "string") return makeText("string");
      if (typeof inner === "number") return makeText("number");
      if (typeof inner === "boolean") return makeText("boolean");
    }
  }
  return makeText("object");
}
`,
  },
  {
    service: "blaze_rt_to_number",
    source: `
export function blaze_rt_to_number(value) {
  value = taggedPayloadAt(value);
  const boxed = dynLookup(value);
  if (boxed === null) return value;
  if (boxed.kind === "number" || boxed.kind === "bool") return boxed.number;
  if (boxed.kind === "text") {
    /* The number the text states, and zero where it states none: the C
       runtime reads it with atof, which reads the digits it finds and stops
       there, and answers zero for a text that holds no digits at all. */
    const parsed = Number.parseFloat(textHandleString(boxed));
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return value;
}
`,
  },
  {
    service: "blaze_rt_format_number",
    source: `
export function blaze_rt_format_number(value, buffer, size) {
  return writeNumber(formatNumber(value), buffer, size);
}
`,
  },
  {
    service: "blaze_rt_format_number_fixed",
    source: `
export function blaze_rt_format_number_fixed(value, digits, buffer, size) {
  return writeNumber(formatNumberFixed(value, digits), buffer, size);
}
`,
  },
  {
    service: "blaze_rt_format_number_precision",
    source: `
export function blaze_rt_format_number_precision(value, digits, buffer, size) {
  return writeNumber(formatNumberPrecision(value, digits), buffer, size);
}
`,
  },
  {
    service: "blaze_rt_random",
    source: `
export function blaze_rt_random() {
  return Math.random();
}
`,
  },
  {
    service: "blaze_rt_monotonic_ms",
    source: `
export function blaze_rt_monotonic_ms() {
  return Number(process.hrtime.bigint()) / 1000000;
}
`,
  },
  {
    service: "blaze_rt_monotonic_ns",
    source: `
export function blaze_rt_monotonic_ns() {
  return process.hrtime.bigint();
}
`,
  },
  {
    service: "blaze_rt_argv_count",
    source: `
export function blaze_rt_argv_count() {
  return BigInt(programArguments.length + 2);
}
`,
  },
  {
    service: "blaze_rt_argv",
    source: `
export function blaze_rt_argv(index) {
  const at = Number(index);
  if (at < 2) return NaN;
  const argument = at - 2;
  if (argument >= programArguments.length) return NaN;
  return programArguments[argument];
}
`,
  },
  {
    service: "blaze_rt_json_parse",
    source: `
export function blaze_rt_json_parse(address) {
  /* The service takes a tagged value, as the C ABI does. A text keeps its
     bytes; the other tags are read as the text JavaScript would parse: a
     number in decimal, a truth as true or false, and a nothing as null. A
     handle the runtime boxes is read through the runtime's own to-text, so a
     boxed number, truth, text or null says what the language writes it as. */
  const tagged = taggedValueAt(address);
  let source;
  if (tagged.tag === ${VALUE_TAGS.number}) source = formatNumber(tagged.payload);
  else if (tagged.tag === ${VALUE_TAGS.boolean}) source = tagged.payload !== 0 ? "true" : "false";
  else if (tagged.tag === ${VALUE_TAGS.null}) source = "null";
  else if (tagged.kind === ${HANDLE_KINDS.string}) {
    /* A text the compiler wrote holds the offset of its bytes, while a text
       the runtime boxed holds the handle its entry was registered under. */
    const boxed = dynLookup(tagged.payload);
    source = boxed !== null && boxed.kind === "text"
      ? textHandleString(boxed)
      : new TextDecoder().decode(textBytes(tagged.payload));
  } else source = new TextDecoder().decode(textBytes(blaze_rt_to_text(address)));
  try {
    return writeTaggedHandle(dynRegister({ kind: "value", value: JSON.parse(source) }), ${HANDLE_KINDS.object});
  } catch (error) {
    blaze_rt_raise("invalid JSON");
    return writeTaggedHandle(dynRegister({ kind: "null" }), ${HANDLE_KINDS.nil});
  }
}
`,
  },
  {
    service: "blaze_rt_json_stringify",
    source: `
export function blaze_rt_json_stringify(address) {
  const value = taggedPayloadAt(address);
  const boxed = dynLookup(value);
  const text = makeText(JSON.stringify(boxed === null ? value : plainValue(boxed)));
  return writeTaggedHandle(text, ${HANDLE_KINDS.string});
}
`,
  },
  {
    service: "blaze_rt_json_get",
    source: `
export function blaze_rt_json_get(value, field) {
  const boxed = dynLookup(value);
  const name = new TextDecoder().decode(textBytes(field));
  const inner = boxed === null ? null : boxed.value;
  if (inner === null || typeof inner !== "object" || Array.isArray(inner)) return dynRegister({ kind: "null" });
  const found = Object.prototype.hasOwnProperty.call(inner, name) ? inner[name] : null;
  return dynRegister(jsonValue(found));
}
`,
  },
  {
    service: "blaze_rt_dyn_array_new",
    source: `
export function blaze_rt_dyn_array_new() {
  return writeTaggedHandle(dynRegister({ kind: "array", items: [] }), ${HANDLE_KINDS.array});
}
`,
  },
  {
    service: "blaze_rt_is_array",
    source: `
export function blaze_rt_is_array(value) {
  value = taggedPayloadAt(value);
  const boxed = dynLookup(value);
  if (boxed === null) return 0;
  if (boxed.kind === "array") return 1;
  /* A value a parse read is the JavaScript value it parsed to, so the array it
     is is the array the language would answer for. */
  if (boxed.kind === "value") return Array.isArray(boxed.value) ? 1 : 0;
  return 0;
}
`,
  },
  {
    service: "blaze_rt_box_number",
    source: `
export function blaze_rt_box_number(value) {
  return writeTaggedHandle(dynRegister({ kind: "number", number: value }), ${HANDLE_KINDS.number});
}
`,
  },
  {
    /* A truth is boxed under BLAZE_HANDLE_BOOLEAN, the kind the value ABI gives
       a boolean handle. Both the module and the host read the same entry. */
    service: "blaze_rt_box_bool",
    source: `
export function blaze_rt_box_bool(truth) {
  return writeTaggedHandle(dynRegister({ kind: "bool", number: truth !== 0 ? 1 : 0 }), ${HANDLE_KINDS.boolean});
}
`,
  },
  {
    service: "blaze_rt_box_string",
    source: `
export function blaze_rt_box_string(value) {
  const handle = dynRegister({ kind: "text", bytes: textBytes(value).slice() });
  return writeTaggedHandle(handle, ${HANDLE_KINDS.string});
}
`,
  },
  {
    service: "blaze_rt_box_null",
    source: `
export function blaze_rt_box_null() {
  return writeTaggedHandle(dynRegister({ kind: "null" }), ${HANDLE_KINDS.nil});
}
`,
  },
  {
    service: "blaze_rt_array_push",
    source: `
export function blaze_rt_array_push(address, valueAddress) {
  const array = taggedPayloadAt(address);
  const value = taggedPayloadAt(valueAddress);
  const boxed = dynLookup(array);
  if (boxed === null || boxed.kind !== "array") {
    const fresh = dynRegister({ kind: "array", items: [] });
    dynLookup(fresh).items.push(value);
    return writeTaggedHandle(fresh, ${HANDLE_KINDS.array});
  }
  boxed.items.push(value);
  return writeTaggedHandle(array, ${HANDLE_KINDS.array});
}
`,
  },
  {
    service: "blaze_rt_array_get",
    source: `
export function blaze_rt_array_get(address, index) {
  const array = taggedPayloadAt(address);
  const boxed = dynLookup(array);
  if (boxed === null || boxed.kind !== "array") return 0;
  const at = Number(index);
  if (at < 0 || at >= boxed.items.length) return 0;
  const item = boxed.items[at];
  const inner = dynLookup(item);
  if (inner !== null) return writeTaggedHandle(item, inner.kind === "array" ? ${HANDLE_KINDS.array} : ${HANDLE_KINDS.object});
  return writeTagged(item, ${VALUE_TAGS.number}, 0);
}
`,
  },
  {
    service: "blaze_rt_array_set",
    source: `
export function blaze_rt_array_set(address, index, valueAddress) {
  const array = taggedPayloadAt(address);
  const value = taggedPayloadAt(valueAddress);
  const boxed = dynLookup(array);
  if (boxed === null || boxed.kind !== "array") return;
  const at = Number(index);
  if (at < 0 || at >= boxed.items.length) return;
  boxed.items[at] = value;
}
`,
  },
  {
    service: "blaze_rt_length",
    source: `
export function blaze_rt_length(value) {
  value = taggedPayloadAt(value);
  const boxed = dynLookup(value);
  if (boxed !== null) {
    if (boxed.kind === "array") return boxed.items.length;
    if (boxed.kind === "object") {
      const inner = boxed.value;
      if (inner === null || typeof inner !== "object") return 0;
      return Object.keys(inner).length;
    }
    if (boxed.kind === "text") return textHandleBytes(boxed).length;
    return 0;
  }
  if (Number(value) === 0) return 0;
  return textBytes(value).length;
}
`,
  },
  {
    service: "blaze_rt_array_length",
    source: `
export function blaze_rt_array_length(array) {
  array = taggedPayloadAt(array);
  const boxed = dynLookup(array);
  if (boxed === null) return 0;
  if (boxed.kind === "object") {
    const inner = boxed.value;
    if (inner === null || typeof inner !== "object") return 0;
    return Object.keys(inner).length;
  }
  if (boxed.kind !== "array") return 0;
  return boxed.items.length;
}
`,
  },
  {
    service: "blaze_rt_md5_create",
    source: `
export function blaze_rt_md5_create() {
  return dynRegister({ kind: "hasher", chunks: [] });
}
`,
  },
  {
    service: "blaze_rt_md5_update",
    source: `
export function blaze_rt_md5_update(hasher, text) {
  const boxed = dynLookup(hasher);
  if (boxed === null || boxed.kind !== "hasher") return hasher;
  boxed.chunks.push(new TextDecoder().decode(textBytes(text)));
  return hasher;
}
`,
  },
  {
    service: "blaze_rt_md5_digest",
    source: `
export function blaze_rt_md5_digest(hasher) {
  const boxed = dynLookup(hasher);
  if (boxed === null || boxed.kind !== "hasher") return dynRegister({ kind: "text", text: "" });
  return dynRegister({ kind: "text", text: md5(boxed.chunks.join("")) });
}
`,
  },
  {
    service: "blaze_rt_file_read_text",
    source: `
export function blaze_rt_file_read_text(path, mode) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    return makeText(new Uint8Array(readFileSync(name)));
  } catch {
    return makeText("");
  }
}
`,
  },
  {
    service: "blaze_rt_file_sync",
    source: `
export function blaze_rt_file_sync(path) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    const descriptor = openSync(name, "r");
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return 1;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_host_platform",
    source: `
export function blaze_rt_host_platform() {
  return makeText(process.platform);
}
`,
  },
  {
    service: "blaze_rt_host_architecture",
    source: `
export function blaze_rt_host_architecture() {
  return makeText(process.arch);
}
`,
  },
  {
    service: "blaze_rt_process_run",
    source: `
export function blaze_rt_process_run(command, input, timeoutMs, cwd) {
  const line = new TextDecoder().decode(textBytes(command));
  const text = new TextDecoder().decode(textBytes(input));
  const directory = new TextDecoder().decode(textBytes(cwd));
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : undefined;
  try {
    const result = spawnSync("/bin/sh", ["-c", line], {
      input: text,
      timeout: limit,
      cwd: directory === "" ? undefined : directory,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return makeText(
      JSON.stringify({
        code: typeof result.status === "number" ? result.status : -1,
        signal: result.signal === null ? 0 : 1,
        timedOut: result.error !== undefined && result.error.code === "ETIMEDOUT",
        overflow: result.error !== undefined && result.error.code === "ENOBUFS",
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      }),
    );
  } catch (error) {
    return makeText(
      JSON.stringify({ code: -1, signal: 0, timedOut: false, overflow: false, stdout: "", stderr: String(error) }),
    );
  }
}
`,
  },
  {
    service: "blaze_rt_stream_is_tty",
    source: `
export function blaze_rt_stream_is_tty(stream) {
  const target = Number(stream) === 2 ? process.stderr : process.stdout;
  return target.isTTY === true ? 1 : 0;
}
`,
  },
  {
    service: "blaze_rt_set_exit_code",
    source: `
export function blaze_rt_set_exit_code(code) {
  process.exitCode = Number(code);
  return code;
}
`,
  },
  {
    service: "blaze_rt_exit_code",
    source: `
export function blaze_rt_exit_code() {
  return Number(process.exitCode ?? 0);
}
`,
  },
  {
    service: "blaze_rt_read_line",
    source: `
let blazeInputLines = null;
export function blaze_rt_read_line() {
  if (blazeInputLines === null) {
    try {
      blazeInputLines = readFileSync(0, "utf8").split("\\n");
    } catch {
      blazeInputLines = [];
    }
  }
  const line = blazeInputLines.length > 0 ? blazeInputLines.shift() : "";
  return makeText(line);
}
`,
  },
  {
    service: "blaze_rt_cwd",
    source: `
export function blaze_rt_cwd() {
  return makeText(process.cwd());
}
`,
  },
  {
    service: "blaze_rt_process_id",
    source: `
export function blaze_rt_process_id() {
  return process.pid;
}
`,
  },
  {
    service: "blaze_rt_cpu_count",
    source: `
export function blaze_rt_cpu_count() {
  return os.cpus().length;
}
`,
  },
  {
    service: "blaze_rt_sleep_ms",
    source: `
export function blaze_rt_sleep_ms(milliseconds) {
  if (milliseconds > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  }
  return 1;
}
`,
  },
  {
    service: "blaze_rt_path_remove",
    source: `
export function blaze_rt_path_remove(path, recursive) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    rmSync(name, { recursive: Number(recursive) !== 0, force: true });
    return 1;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_file_append",
    source: `
export function blaze_rt_file_append(path, text) {
  const name = new TextDecoder().decode(textBytes(path));
  const bytes = textBytes(text);
  try {
    appendFileSync(name, bytes);
    return bytes.length;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_file_copy",
    source: `
export function blaze_rt_file_copy(from, to) {
  const source = new TextDecoder().decode(textBytes(from));
  const target = new TextDecoder().decode(textBytes(to));
  try {
    copyFileSync(source, target);
    return 1;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_dir_make",
    source: `
export function blaze_rt_dir_make(path, recursive) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    mkdirSync(name, { recursive: true });
    return statSync(name).isDirectory() ? 1 : 0;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_path_rename",
    source: `
export function blaze_rt_path_rename(from, to) {
  const source = new TextDecoder().decode(textBytes(from));
  const target = new TextDecoder().decode(textBytes(to));
  try {
    renameSync(source, target);
    return 1;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_dir_list",
    source: `
export function blaze_rt_dir_list(path) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    const entries = readdirSync(name, { withFileTypes: true })
      .filter((entry) => entry.name !== "." && entry.name !== "..")
      .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? 2 : entry.isFile() ? 1 : 3 }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    return makeText(JSON.stringify(entries));
  } catch {
    return makeText("[]");
  }
}
`,
  },
  {
    service: "blaze_rt_path_kind",
    source: `
export function blaze_rt_path_kind(path) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    const info = statSync(name);
    if (info.isDirectory()) return 2;
    if (info.isFile()) return 1;
    return 3;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_file_size",
    source: `
export function blaze_rt_file_size(path) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    return statSync(name).size;
  } catch {
    return -1;
  }
}
`,
  },
  {
    service: "blaze_rt_file_exists",
    source: `
export function blaze_rt_file_exists(path) {
  return blaze_rt_path_exists(path);
}
`,
  },
  {
    service: "blaze_rt_file_kind",
    source: `
export function blaze_rt_file_kind(path) {
  return blaze_rt_path_kind(path);
}
`,
  },
  {
    service: "blaze_rt_path_exists",
    source: `
export function blaze_rt_path_exists(path) {
  const name = new TextDecoder().decode(textBytes(path));
  return existsSync(name) ? 1 : 0;
}
`,
  },
  {
    service: "blaze_rt_file_write",
    source: `
export function blaze_rt_file_write(path, text, append) {
  const name = new TextDecoder().decode(textBytes(path));
  const bytes = textBytes(text);
  try {
    if (Number(append) !== 0) appendFileSync(name, bytes);
    else writeFileSync(name, bytes);
    return 1;
  } catch {
    return 0;
  }
}
`,
  },
  {
    service: "blaze_rt_file_read",
    source: `
export function blaze_rt_file_read(path, mode) {
  const name = new TextDecoder().decode(textBytes(path));
  try {
    return dynRegister({ kind: "text", bytes: new Uint8Array(readFileSync(name)) });
  } catch (error) {
    blaze_rt_raise("file not found");
    return dynRegister({ kind: "null" });
  }
}
`,
  },
  {
    service: "blaze_rt_env_get",
    source: `
export function blaze_rt_env_get(name) {
  const variable = new TextDecoder().decode(textBytes(name));
  const value = globalThis.process !== undefined ? globalThis.process.env[variable] : undefined;
  return makeText(typeof value === "string" ? value : "");
}
`,
  },
  {
    service: "blaze_rt_path_dirname",
    source: `
export function blaze_rt_path_dirname(path) {
  return makeText(pathDirname(new TextDecoder().decode(textBytes(path))));
}
`,
  },
  {
    service: "blaze_rt_path_normalize",
    source: `
export function blaze_rt_path_normalize(path) {
  return makeText(pathNormalize(new TextDecoder().decode(textBytes(path))));
}
`,
  },
  {
    service: "blaze_rt_path_join",
    source: `
export function blaze_rt_path_join(left, right) {
  const first = new TextDecoder().decode(textBytes(left));
  const second = new TextDecoder().decode(textBytes(right));
  return makeText(pathJoin(first, second));
}
`,
  },
  {
    service: "blaze_rt_u256_from_u64",
    source: `
export function blaze_rt_u256_from_u64(out, value) {
  writeWide(out, [BigInt.asUintN(64, value), 0n, 0n, 0n]);
}
`,
  },
  {
    service: "blaze_rt_u256_from_u64x2",
    source: `
export function blaze_rt_u256_from_u64x2(out, low, high) {
  writeWide(out, [BigInt.asUintN(64, low), BigInt.asUintN(64, high), 0n, 0n]);
}
`,
  },
  {
    service: "blaze_rt_u256_from_u64x4",
    source: `
export function blaze_rt_u256_from_u64x4(out, l0, l1, l2, l3) {
  writeWide(out, [BigInt.asUintN(64, l0), BigInt.asUintN(64, l1), BigInt.asUintN(64, l2), BigInt.asUintN(64, l3)]);
}
`,
  },
  {
    service: "blaze_rt_u256_mul",
    source: `
export function blaze_rt_u256_mul(out, left, right) {
  writeWide(out, wideMul(readWide(left), readWide(right)));
}
`,
  },
  {
    service: "blaze_rt_u256_div",
    source: `
export function blaze_rt_u256_div(out, left, right) {
  const divisor = readWide(right);
  if (divisor.every((limb) => limb === 0n)) blaze_rt_raise("division by zero");
  writeWide(out, wideDiv(readWide(left), divisor));
}
`,
  },
  {
    service: "blaze_rt_u256_mod",
    source: `
export function blaze_rt_u256_mod(out, left, right) {
  const divisor = readWide(right);
  if (divisor.every((limb) => limb === 0n)) blaze_rt_raise("division by zero");
  writeWide(out, wideMod(readWide(left), divisor));
}
`,
  },
  {
    service: "blaze_rt_u256_invert_mod",
    source: `
export function blaze_rt_u256_invert_mod(out, value, mod) {
  const modulus = wideToBig(readWide(mod));
  if (modulus === 0n || (modulus & 1n) === 0n) {
    writeWide(out, [0n, 0n, 0n, 0n]);
    return;
  }
  const whole = wideToBig(readWide(value)) % modulus;
  writeWide(out, wideFromBig(wideInvertMod(whole, modulus)));
}
`,
  },
  {
    service: "blaze_rt_u256_add_mod",
    source: `
export function blaze_rt_u256_add_mod(out, left, right, mod) {
  const divisor = readWide(mod);
  if (divisor.every((limb) => limb === 0n)) blaze_rt_raise("division by zero");
  writeWide(out, wideMod(wideAdd(readWide(left), readWide(right)), divisor));
}
`,
  },
  {
    service: "blaze_rt_u256_sub_mod",
    source: `
export function blaze_rt_u256_sub_mod(out, left, right, mod) {
  const divisor = readWide(mod);
  if (divisor.every((limb) => limb === 0n)) blaze_rt_raise("division by zero");
  const difference = wideSub(readWide(left), readWide(right));
  writeWide(out, wideMod(difference, divisor));
}
`,
  },
  {
    service: "blaze_rt_u256_mul_mod",
    source: `
export function blaze_rt_u256_mul_mod(out, left, right, mod) {
  const divisor = readWide(mod);
  if (divisor.every((limb) => limb === 0n)) blaze_rt_raise("division by zero");
  writeWide(out, wideMod(wideMul(readWide(left), readWide(right)), divisor));
}
`,
  },
  {
    service: "blaze_rt_u256_less",
    source: `
export function blaze_rt_u256_less(left, right) {
  return wideLess(readWide(left), readWide(right)) ? 1 : 0;
}
`,
  },
  {
    service: "blaze_rt_u256_equal",
    source: `
export function blaze_rt_u256_equal(left, right) {
  const one = readWide(left);
  const two = readWide(right);
  for (let limb = 0; limb < 4; limb += 1) if (one[limb] !== two[limb]) return 0;
  return 1;
}
`,
  },
  {
    service: "blaze_rt_print_u256",
    source: `
export function blaze_rt_print_u256(value) {
  writeOut(new TextEncoder().encode(wideText(readWide(value))));
}
`,
  },
  {
    service: "blaze_rt_parse_int",
    source: `
export function blaze_rt_parse_int(text, radix) {
  const str = new TextDecoder().decode(textBytes(text));
  const base = Math.trunc(radix);
  if (base < 2 || base > 36) return NaN;
  let at = 0;
  while (at < str.length && (str[at] === ' ' || str[at] === '\\t' || str[at] === '\\n' || str[at] === '\\r')) at += 1;
  if (at >= str.length) return NaN;
  let negative = false;
  if (str[at] === '-') { negative = true; at += 1; }
  else if (str[at] === '+') at += 1;
  if (at >= str.length) return NaN;
  let answer = 0;
  let digits = 0;
  while (at < str.length) {
    const ch = str.charCodeAt(at);
    let digit;
    if (ch >= 48 && ch <= 57) digit = ch - 48;
    else if (ch >= 97 && ch <= 122) digit = ch - 87;
    else if (ch >= 65 && ch <= 90) digit = ch - 55;
    else break;
    if (digit >= base) break;
    answer = answer * base + digit;
    digits += 1;
    at += 1;
  }
  if (digits === 0) return NaN;
  return negative ? -answer : answer;
}
`,
  },
  {
    service: "blaze_rt_from_code_point",
    source: `
export function blaze_rt_from_code_point(value) {
  const code = Math.trunc(value);
  if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return makeText(new TextEncoder().encode("\\uFFFD"));
  return makeText(new TextEncoder().encode(String.fromCodePoint(code)));
}
`,
  },
  {
    service: "blaze_rt_view_load_float",
    source: `
export function blaze_rt_view_load_float(block, at, width) {
  const offset = Math.trunc(at);
  const data = view();
  if (block === 0) return 0;
  if (width === 4) return data.getFloat32(block + offset, true);
  if (width === 8) return data.getFloat64(block + offset, true);
  return 0;
}
`,
  },
  {
    service: "blaze_rt_view_store_float",
    source: `
export function blaze_rt_view_store_float(block, at, value, width) {
  if (block === 0) return;
  const offset = Math.trunc(at);
  const data = view();
  if (width === 4) data.setFloat32(block + offset, value, true);
  else if (width === 8) data.setFloat64(block + offset, value, true);
}
`,
  },
  {
    service: "blaze_rt_text_bytes",
    source: `
export function blaze_rt_text_bytes(text) {
  const bytes = textBytes(text);
  const pointer = block(Math.max(1, bytes.length), ALIGNMENT, false);
  if (bytes.length > 0) new Uint8Array(memory.buffer, pointer, bytes.length).set(bytes, 0);
  /* A text of no bytes is a block of no elements: the length the allocator
     wrote is the one byte it had to ask for, and the count is the answer. */
  if (bytes.length === 0) view().setBigUint64(pointer - OVERHEAD + 16, 0n, true);
  return pointer;
}
`,
  },
  {
    service: "blaze_rt_text_code_point_at",
    source: `
export function blaze_rt_text_code_point_at(text, at) {
  const bytes = textBytes(text);
  const pos = Math.trunc(at);
  if (pos < 0 || pos >= bytes.length) return NaN;
  const b0 = bytes[pos];
  if (b0 < 0x80) return b0;
  if ((b0 & 0xe0) === 0xc0 && pos + 1 < bytes.length) {
    const b1 = bytes[pos + 1];
    if ((b1 & 0xc0) === 0x80) return ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    return NaN;
  }
  if ((b0 & 0xf0) === 0xe0 && pos + 2 < bytes.length) {
    const b1 = bytes[pos + 1];
    const b2 = bytes[pos + 2];
    if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) return ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    return NaN;
  }
  if ((b0 & 0xf8) === 0xf0 && pos + 3 < bytes.length) {
    const b1 = bytes[pos + 1];
    const b2 = bytes[pos + 2];
    const b3 = bytes[pos + 3];
    if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) return ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    return NaN;
  }
  return NaN;
}
`,
  },
  {
    service: "blaze_rt_text_index_of",
    source: `
export function blaze_rt_text_index_of(text, needle) {
  const haystack = new TextDecoder().decode(textBytes(text));
  const part = new TextDecoder().decode(textBytes(needle));
  return haystack.indexOf(part);
}
`,
  },
  {
    service: "blaze_rt_text_slice",
    source: `
export function blaze_rt_text_slice(text, start, stop) {
  const bytes = textBytes(text);
  const length = bytes.length;
  let from = Math.trunc(start);
  let to = Math.trunc(stop);
  if (from < 0) from += length;
  if (to < 0) to += length;
  if (from < 0) from = 0;
  if (to > length) to = length;
  if (to <= from) return makeText(new Uint8Array(0));
  return makeText(bytes.slice(from, to));
}
`,
  },
  {
    service: "blaze_rt_text_trim",
    source: `
function blaze_rt_text_is_space(byte) {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13 || byte === 11 || byte === 12;
}

export function blaze_rt_text_trim(text) {
  const bytes = textBytes(text);
  let start = 0;
  let stop = bytes.length;
  while (start < stop && blaze_rt_text_is_space(bytes[start])) start += 1;
  while (stop > start && blaze_rt_text_is_space(bytes[stop - 1])) stop -= 1;
  return makeText(bytes.slice(start, stop));
}
`,
  },
  {
    service: "blaze_rt_text_trim_start",
    source: `
function blaze_rt_trim_start_space(byte) {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13 || byte === 11 || byte === 12;
}

export function blaze_rt_text_trim_start(text) {
  const bytes = textBytes(text);
  let start = 0;
  while (start < bytes.length && blaze_rt_trim_start_space(bytes[start])) start += 1;
  return makeText(bytes.slice(start));
}
`,
  },
  {
    service: "blaze_rt_text_trim_end",
    source: `
function blaze_rt_trim_end_space(byte) {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13 || byte === 11 || byte === 12;
}

export function blaze_rt_text_trim_end(text) {
  const bytes = textBytes(text);
  let stop = bytes.length;
  while (stop > 0 && blaze_rt_trim_end_space(bytes[stop - 1])) stop -= 1;
  return makeText(bytes.slice(0, stop));
}
`,
  },
  {
    service: "blaze_rt_text_lower",
    source: `
export function blaze_rt_text_lower(text) {
  const bytes = textBytes(text);
  const out = new Uint8Array(bytes.length);
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at];
    out[at] = byte >= 65 && byte <= 90 ? byte + 32 : byte;
  }
  return makeText(out);
}
`,
  },
  {
    service: "blaze_rt_text_upper",
    source: `
export function blaze_rt_text_upper(text) {
  const bytes = textBytes(text);
  const out = new Uint8Array(bytes.length);
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at];
    out[at] = byte >= 97 && byte <= 122 ? byte - 32 : byte;
  }
  return makeText(out);
}
`,
  },
];

/**
 * The helpers the wide services need: the limbs of a wide number are read out
 * of the memory the module and the host share, and written back the same way,
 * and the arithmetic over them is the kernel's.
 */
const RUNTIME_WIDE = `
function readWide(pointer) {
  const at = pointer;
  const data = view();
  const limbs = [];
  for (let limb = 0; limb < 4; limb += 1) limbs.push(data.getBigUint64(at + limb * 8, true));
  return limbs;
}

function writeWide(pointer, limbs) {
  const data = view();
  for (let limb = 0; limb < 4; limb += 1) data.setBigUint64(pointer + limb * 8, BigInt.asUintN(64, limbs[limb]), true);
}

const WIDE_MODULUS = 1n << 256n;

function wideAdd(left, right) {
  const out = [];
  let carry = 0n;
  for (let limb = 0; limb < 4; limb += 1) {
    const sum = left[limb] + right[limb] + carry;
    out.push(BigInt.asUintN(64, sum));
    carry = sum >> 64n;
  }
  return out;
}

function wideSub(left, right) {
  const out = [];
  let borrow = 0n;
  for (let limb = 0; limb < 4; limb += 1) {
    const difference = left[limb] - right[limb] - borrow;
    out.push(BigInt.asUintN(64, difference));
    borrow = difference < 0n ? 1n : 0n;
  }
  return out;
}

function wideMul(left, right) {
  const out = [0n, 0n, 0n, 0n];
  for (let i = 0; i < 4; i += 1) {
    let carry = 0n;
    for (let j = 0; i + j < 4; j += 1) {
      const product = out[i + j] + left[i] * right[j] + carry;
      out[i + j] = BigInt.asUintN(64, product);
      carry = product >> 64n;
    }
  }
  return out;
}

function wideCompare(left, right) {
  for (let limb = 3; limb >= 0; limb -= 1) {
    if (left[limb] < right[limb]) return -1;
    if (left[limb] > right[limb]) return 1;
  }
  return 0;
}

function wideLess(left, right) {
  return wideCompare(left, right) < 0;
}

function wideToBig(left) {
  let whole = 0n;
  for (let limb = 3; limb >= 0; limb -= 1) whole = (whole << 64n) | left[limb];
  return whole;
}

function wideFromBig(whole) {
  const out = [];
  let rest = whole & (WIDE_MODULUS - 1n);
  for (let limb = 0; limb < 4; limb += 1) {
    out.push(rest & 0xffffffffffffffffn);
    rest >>= 64n;
  }
  return out;
}

function wideDiv(left, right) {
  return wideFromBig(wideToBig(left) / wideToBig(right));
}

function wideMod(left, right) {
  return wideFromBig(wideToBig(left) % wideToBig(right));
}

function wideInvertMod(value, modulus) {
  let u = value % modulus;
  let v = modulus;
  let x1 = 1n;
  let x2 = 0n;
  if (u === 0n) return 0n;
  for (let turn = 0; turn < 1024; turn += 1) {
    if (u === 1n) return x1;
    if (v === 1n) return x2;
    if (u === 0n || v === 0n) return 0n;
    if ((u & 1n) === 0n) {
      u >>= 1n;
      x1 = (x1 & 1n) === 0n ? x1 >> 1n : (x1 + modulus) >> 1n;
      continue;
    }
    if ((v & 1n) === 0n) {
      v >>= 1n;
      x2 = (x2 & 1n) === 0n ? x2 >> 1n : (x2 + modulus) >> 1n;
      continue;
    }
    if (u < v) {
      v -= u;
      x2 = (x2 - x1 + modulus) % modulus;
    } else {
      u -= v;
      x1 = (x1 - x2 + modulus) % modulus;
    }
  }
  return 0n;
}

function wideText(left) {
  return wideToBig(left).toString();
}
`;

/**
 * The helpers the services that write text and read JSON need.
 */
const RUNTIME_TEXT = `
function writeNumber(text, buffer, size) {
  const count = Number(size);
  if (count === 0) return 0n;
  const bytes = new TextEncoder().encode(text);
  const written = bytes.length < count - 1 ? bytes.length : count - 1;
  new Uint8Array(memory.buffer, buffer, written).set(bytes.subarray(0, written));
  new Uint8Array(memory.buffer, buffer + written, 1)[0] = 0;
  return BigInt(written);
}

function jsonValue(value) {
  if (value === null || value === undefined) return { kind: "null" };
  if (typeof value === "number") return { kind: "number", number: value };
  if (typeof value === "boolean") return { kind: "bool", number: value ? 1 : 0 };
  if (typeof value === "string") return { kind: "text", text: value };
  if (Array.isArray(value)) return { kind: "array", items: value.map((item) => dynRegister(jsonValue(item))) };
  return { kind: "object", value: value };
}

function jsonText(value) {
  const boxed = dynLookup(value);
  return JSON.stringify(boxed === null ? value : plainValue(boxed));
}

/* The value a dynamic value holds, as the tree JSON writes.
 *
 * The entry a number is registered under carries the number in its number
 * field, and one an object is registered under carries the object in its
 * value field. Reading value alone wrote undefined for every number, so a
 * stringify of a boxed number answered nothing at all. */
function plainValue(boxed) {
  if (boxed === null || boxed === undefined) return null;
  if (boxed.kind === "number") return boxed.number;
  if (boxed.kind === "bool") return boxed.number !== 0;
  if (boxed.kind === "text") return textHandleString(boxed);
  if (boxed.kind === "null") return null;
  if (boxed.kind === "array") return boxed.items.map((item) => plainValue(dynLookup(item)));
  if (boxed.kind === "value") return boxed.value;
  if (boxed.kind === "object") return boxed.value === undefined ? null : boxed.value;
  return null;
}
`;

/**
 * The helpers the services that hash need: an MD5 of the text a hasher was
 * fed, which is the digest the C runtime writes.
 */
const RUNTIME_HASH = `
function md5(text) {
  return createHash("md5").update(text, "utf8").digest("hex");
}
`;

/**
 * The source of the runtime the host carries, with the services the module
 * imported and nothing else.
 */
export function hostRuntimeSource(services: readonly string[], config?: WasmHostRuntimeConfig): string {
  const wanted = new Set(services);
  const parts: string[] = [runtimeHelpers(config)];
  const wide = services.filter((symbol) => symbol.startsWith("blaze_rt_u256_") || symbol === "blaze_rt_print_u256");
  if (wide.length > 0) parts.push(RUNTIME_WIDE);
  const text = services.filter(
    (symbol) =>
      symbol.startsWith("blaze_rt_json_") ||
      symbol === "blaze_rt_to_text" ||
      symbol === "blaze_rt_format_number" ||
      symbol === "blaze_rt_format_number_fixed" ||
      symbol === "blaze_rt_format_number_precision",
  );
  if (text.length > 0) parts.push(RUNTIME_TEXT);
  const hash = services.filter((symbol) => symbol.startsWith("blaze_rt_md5_"));
  if (hash.length > 0) parts.push(RUNTIME_HASH);
  for (const part of RUNTIME_SERVICES) {
    if (part.service === null) continue;
    /* A parse reads a boxed value through to-text and reports bad input through
       raise, both the runtime's own: the host needs those services even when
       the module never imports them directly. */
    if (
      !wanted.has(part.service) &&
      !(
        wanted.has("blaze_rt_json_parse") &&
        (part.service === "blaze_rt_to_text" || part.service === "blaze_rt_raise")
      )
    ) continue;
    parts.push(part.source);
  }
  return parts.join("\n");
}

/** The services the runtime source implements, which is what the host can offer. */
export const IMPLEMENTED_SERVICES: readonly string[] = [
  "blaze_rt_allocate",
  "blaze_rt_allocate_uninitialized",
  "blaze_rt_reallocate",
  "blaze_rt_retain",
  "blaze_rt_release",
  "blaze_rt_string_new",
  "blaze_rt_string_append",
  "blaze_rt_string_clone",
  "blaze_rt_string_length",
  "blaze_rt_text_length",
  "blaze_rt_text_compare",
  "blaze_rt_array_new",
  "blaze_rt_array_resize",
  "blaze_rt_object_new",
  "blaze_rt_object_describe",
  "blaze_rt_object_has_field",
  "blaze_rt_object_size",
  "blaze_rt_fround",
  "blaze_rt_print_text",
  "blaze_rt_print_error_text",
  "blaze_rt_print_text_n",
  "blaze_rt_print_number",
  "blaze_rt_print_whole",
  "blaze_rt_print_newline",
  "blaze_rt_raise",
  "blaze_rt_to_text",
  "blaze_rt_type_of",
  "blaze_rt_to_number",
  "blaze_rt_format_number",
  "blaze_rt_format_number_fixed",
  "blaze_rt_format_number_precision",
  "blaze_rt_random",
  "blaze_rt_monotonic_ms",
  "blaze_rt_monotonic_ns",
  "blaze_rt_argv_count",
  "blaze_rt_argv",
  "blaze_rt_json_parse",
  "blaze_rt_json_stringify",
  "blaze_rt_json_get",
  "blaze_rt_dyn_array_new",
  "blaze_rt_is_array",
  "blaze_rt_box_number",
  "blaze_rt_box_bool",
  "blaze_rt_box_string",
  "blaze_rt_box_null",
  "blaze_rt_array_push",
  "blaze_rt_array_get",
  "blaze_rt_array_set",
  "blaze_rt_length",
  "blaze_rt_array_length",
  "blaze_rt_md5_create",
  "blaze_rt_md5_update",
  "blaze_rt_md5_digest",
  "blaze_rt_file_read_text",
  "blaze_rt_file_sync",
  "blaze_rt_host_platform",
  "blaze_rt_host_architecture",
  "blaze_rt_process_run",
  "blaze_rt_stream_is_tty",
  "blaze_rt_set_exit_code",
  "blaze_rt_exit_code",
  "blaze_rt_read_line",
  "blaze_rt_cwd",
  "blaze_rt_process_id",
  "blaze_rt_cpu_count",
  "blaze_rt_sleep_ms",
  "blaze_rt_path_remove",
  "blaze_rt_file_append",
  "blaze_rt_file_copy",
  "blaze_rt_dir_make",
  "blaze_rt_path_rename",
  "blaze_rt_dir_list",
  "blaze_rt_path_kind",
  "blaze_rt_file_size",
  "blaze_rt_file_exists",
  "blaze_rt_file_kind",
  "blaze_rt_path_exists",
  "blaze_rt_file_write",
  "blaze_rt_file_read",
  "blaze_rt_env_get",
  "blaze_rt_path_dirname",
  "blaze_rt_path_normalize",
  "blaze_rt_path_join",
  "blaze_rt_u256_from_u64",
  "blaze_rt_u256_from_u64x2",
  "blaze_rt_u256_from_u64x4",
  "blaze_rt_u256_mul",
  "blaze_rt_u256_div",
  "blaze_rt_u256_mod",
  "blaze_rt_u256_invert_mod",
  "blaze_rt_u256_add_mod",
  "blaze_rt_u256_sub_mod",
  "blaze_rt_u256_mul_mod",
  "blaze_rt_u256_less",
  "blaze_rt_u256_equal",
  "blaze_rt_print_u256",
  "blaze_rt_parse_int",
  "blaze_rt_from_code_point",
  "blaze_rt_view_load_float",
  "blaze_rt_view_store_float",
  "blaze_rt_text_bytes",
  "blaze_rt_text_code_point_at",
  "blaze_rt_text_index_of",
  "blaze_rt_text_slice",
  "blaze_rt_text_trim",
  "blaze_rt_text_trim_start",
  "blaze_rt_text_trim_end",
  "blaze_rt_text_lower",
  "blaze_rt_text_upper"
];
