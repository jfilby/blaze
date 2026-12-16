/**
 * The blaze runtime ABI.
 *
 * Blaze owns computation; a runtime owns runtime services. Generated code
 * never talks to a host implementation directly: it calls the entry points
 * below, and whichever runtime is linked provides them. `none` gets the C
 * runtime the compiler emits itself, `nim` gets the Nim adapter, and the code
 * the compiler writes is identical either way.
 *
 * This module is the single description of that boundary. The C header, the
 * standalone C runtime, the symbol allowlist and the Nim adapter are all
 * generated from RUNTIME_ABI, so the ABI cannot drift between the sides that
 * implement it.
 */

function fieldOf(value: unknown, key: string): any {
  return (value as Record<string, unknown>)[key];
}

function setFieldOn(value: unknown, key: string, next: unknown): void {
  (value as Record<string, unknown>)[key] = next;
}

import type { BuildMode, RuntimeKind } from "../core/types.ts";
import { valueAbiCDeclaration } from "./value-abi.ts";

/** The name of the C header, the Nim adapter module and the object file. */
export const RUNTIME_NAME = "blaze_rt";

/**
 * The alignment a block carries when its caller names none, which is the
 * header's `BLAZE_RT_DEFAULT_ALIGNMENT`. A field of an object is at most a
 * pointer wide, so this covers every layout the resolver lays out, and a
 * backend that allocates a block itself has to know the alignment it is
 * getting rather than assume it.
 */
export const DEFAULT_ALIGNMENT = 16;

/**
 * The regular-expression engine, embedded as C beside the rest of the
 * compiler runtime. It is reachable through the text helpers below rather
 * than through a host entry: the patterns are the compiler's own, and matching
 * one is an operation over a text the runtime already lays out.
 */
const REGEX_RUNTIME_SOURCE = `/* A small backtracking regular expression engine for the patterns a source
   writes. Bytes, not codepoints: a text is bytes and every pattern the
   compiler writes is ASCII. The engine is reachable through the compiler's
   text helpers, so it needs no host service and no new ABI entry. */

enum {
  BRX_CHAR,
  BRX_ANY,
  BRX_CLASS,
  BRX_BOL,
  BRX_EOL,
  BRX_BOUNDARY,
  BRX_GROUP,
  BRX_REPEAT,
  BRX_ALT,
};

typedef struct BrxNode BrxNode;
struct BrxNode {
  int kind;
  int capture;
  int ch;
  int min;
  int max;
  int greedy;
  unsigned char cls[32];
  BrxNode* child;
  BrxNode* next;
  BrxNode** branches;
  int branch_count;
};

typedef struct {
  char* pattern_text;
  char* flags_text;
  int groups;
  int icase;
  int multiline;
  int dotall;
  int global;
  BrxNode* root;
} BrxRegex;

typedef struct {
  const char* text;
  int length;
  const BrxRegex* re;
} BrxCtx;

#define BRX_MAX_GROUPS 32
typedef struct {
  int caps[BRX_MAX_GROUPS * 2];
} BrxState;

typedef struct {
  const char* p;
  int groups;
} BrxParser;

typedef struct BrxCont BrxCont;
enum {
  BRX_C_NODE,
  BRX_C_REPEAT,
  BRX_C_GROUP_END,
};
struct BrxCont {
  int kind;
  BrxNode* node;
  BrxNode* repeat;
  int count;
  int capture;
  BrxCont* next;
};

static char* brx_strdup(const char* s) {
  size_t n = strlen(s) + 1;
  char* out = (char*)malloc(n);
  memcpy(out, s, n);
  return out;
}

static BrxNode* brx_node(int kind) {
  BrxNode* node = (BrxNode*)calloc(1, sizeof(BrxNode));
  node->kind = kind;
  node->capture = -1;
  node->min = 0;
  node->max = -1;
  node->greedy = 1;
  return node;
}

static void brx_class_add(unsigned char* cls, unsigned char c) {
  cls[c >> 3] |= (unsigned char)(1u << (c & 7));
}

static int brx_class_has(const unsigned char* cls, unsigned char c) {
  return (cls[c >> 3] & (unsigned char)(1u << (c & 7))) != 0;
}

static void brx_class_range(unsigned char* cls, int from, int to) {
  int c;
  if (from > to) {
    int t = from;
    from = to;
    to = t;
  }
  for (c = from; c <= to; c++) brx_class_add(cls, (unsigned char)c);
}

static void brx_class_word(unsigned char* cls) {
  int c;
  for (c = 'a'; c <= 'z'; c++) brx_class_add(cls, (unsigned char)c);
  for (c = 'A'; c <= 'Z'; c++) brx_class_add(cls, (unsigned char)c);
  for (c = '0'; c <= '9'; c++) brx_class_add(cls, (unsigned char)c);
  brx_class_add(cls, '_');
}

static void brx_class_space(unsigned char* cls) {
  brx_class_add(cls, ' ');
  brx_class_add(cls, '\\t');
  brx_class_add(cls, '\\n');
  brx_class_add(cls, '\\r');
  brx_class_add(cls, '\\f');
  brx_class_add(cls, '\\v');
}

static void brx_class_digit(unsigned char* cls) {
  int c;
  for (c = '0'; c <= '9'; c++) brx_class_add(cls, (unsigned char)c);
}

static void brx_class_invert(unsigned char* cls) {
  int i;
  for (i = 0; i < 32; i++) cls[i] = (unsigned char)~cls[i];
}

static int brx_hex_value(int c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static int brx_read_hex(BrxParser* p, int count) {
  int value = 0;
  int i;
  for (i = 0; i < count; i++) {
    int digit = brx_hex_value((unsigned char)p->p[i]);
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  p->p += count;
  return value;
}

static int brx_class_escape(BrxParser* p, unsigned char* cls) {
  int c = (unsigned char)*p->p++;
  unsigned char tmp[32];
  int i;
  switch (c) {
    case 'd': brx_class_digit(cls); return 0;
    case 'D':
      memset(tmp, 0, sizeof(tmp));
      brx_class_digit(tmp);
      brx_class_invert(tmp);
      for (i = 0; i < 32; i++) cls[i] |= tmp[i];
      return 0;
    case 'w': brx_class_word(cls); return 0;
    case 'W':
      memset(tmp, 0, sizeof(tmp));
      brx_class_word(tmp);
      brx_class_invert(tmp);
      for (i = 0; i < 32; i++) cls[i] |= tmp[i];
      return 0;
    case 's': brx_class_space(cls); return 0;
    case 'S':
      memset(tmp, 0, sizeof(tmp));
      brx_class_space(tmp);
      brx_class_invert(tmp);
      for (i = 0; i < 32; i++) cls[i] |= tmp[i];
      return 0;
    case 'n': brx_class_add(cls, '\\n'); return 0;
    case 'r': brx_class_add(cls, '\\r'); return 0;
    case 't': brx_class_add(cls, '\\t'); return 0;
    case 'f': brx_class_add(cls, '\\f'); return 0;
    case 'v': brx_class_add(cls, '\\v'); return 0;
    case '0': brx_class_add(cls, 0); return 0;
    case 'x': {
      int value = brx_read_hex(p, 2);
      brx_class_add(cls, (unsigned char)(value < 0 ? 'x' : value));
      return 0;
    }
    case 'u': {
      int value = brx_read_hex(p, 4);
      brx_class_add(cls, (unsigned char)(value < 0 ? 'u' : (value & 0xff)));
      return 0;
    }
    default:
      brx_class_add(cls, (unsigned char)c);
      return 0;
  }
}

static BrxNode* brx_alternation(BrxParser* p);

static BrxNode* brx_class(BrxParser* p) {
  BrxNode* node = brx_node(BRX_CLASS);
  int negate = 0;
  int first = 1;
  if (*p->p == '^') {
    negate = 1;
    p->p++;
  }
  while (*p->p != '\\0' && (*p->p != ']' || first)) {
    int from;
    int to;
    first = 0;
    if (*p->p == '\\\\') {
      p->p++;
      if (*p->p == 'd' || *p->p == 'D' || *p->p == 'w' || *p->p == 'W' || *p->p == 's' || *p->p == 'S') {
        brx_class_escape(p, node->cls);
        continue;
      }
      from = (int)(unsigned char)*p->p;
      if (*p->p == 'n') from = '\\n';
      else if (*p->p == 'r') from = '\\r';
      else if (*p->p == 't') from = '\\t';
      else if (*p->p == 'f') from = '\\f';
      else if (*p->p == 'v') from = '\\v';
      else if (*p->p == '0') from = 0;
      else if (*p->p == 'x') {
        p->p++;
        from = brx_read_hex(p, 2);
        if (from < 0) from = 'x';
      } else if (*p->p == 'u') {
        p->p++;
        from = brx_read_hex(p, 4);
        if (from < 0) from = 'u';
        from &= 0xff;
      } else {
        p->p++;
      }
    } else {
      from = (int)(unsigned char)*p->p++;
    }
    if (*p->p == '-' && p->p[1] != ']' && p->p[1] != '\\0') {
      p->p++;
      if (*p->p == '\\\\') {
        int kind;
        p->p++;
        kind = (unsigned char)*p->p++;
        if (kind == 'n') to = '\\n';
        else if (kind == 'r') to = '\\r';
        else if (kind == 't') to = '\\t';
        else if (kind == 'f') to = '\\f';
        else if (kind == 'v') to = '\\v';
        else if (kind == '0') to = 0;
        else if (kind == 'x') { to = brx_read_hex(p, 2); if (to < 0) to = 'x'; }
        else if (kind == 'u') { to = brx_read_hex(p, 4); if (to < 0) to = 'u'; to &= 0xff; }
        else to = kind;
      } else {
        to = (int)(unsigned char)*p->p++;
      }
      brx_class_range(node->cls, from, to);
    } else {
      brx_class_add(node->cls, (unsigned char)from);
    }
  }
  if (*p->p == ']') p->p++;
  if (negate) brx_class_invert(node->cls);
  return node;
}

static BrxNode* brx_atom(BrxParser* p) {
  BrxNode* node;
  if (*p->p == '(') {
    int capture = -1;
    p->p++;
    if (p->p[0] == '?' && p->p[1] == ':') {
      p->p += 2;
    } else {
      capture = ++p->groups;
    }
    node = brx_node(BRX_GROUP);
    node->capture = capture;
    node->child = brx_alternation(p);
    if (*p->p == ')') p->p++;
    return node;
  }
  if (*p->p == '[') {
    p->p++;
    return brx_class(p);
  }
  if (*p->p == '.') {
    p->p++;
    return brx_node(BRX_ANY);
  }
  if (*p->p == '^') {
    p->p++;
    return brx_node(BRX_BOL);
  }
  if (*p->p == '$') {
    p->p++;
    return brx_node(BRX_EOL);
  }
  if (*p->p == '\\\\') {
    int c;
    p->p++;
    c = (unsigned char)*p->p++;
    if (c == 'd' || c == 'D' || c == 'w' || c == 'W' || c == 's' || c == 'S') {
      node = brx_node(BRX_CLASS);
      p->p -= 1;
      brx_class_escape(p, node->cls);
      return node;
    }
    if (c == 'b' || c == 'B') {
      node = brx_node(BRX_BOUNDARY);
      node->ch = c == 'b' ? 1 : 0;
      return node;
    }
    node = brx_node(BRX_CHAR);
    if (c == 'n') node->ch = '\\n';
    else if (c == 'r') node->ch = '\\r';
    else if (c == 't') node->ch = '\\t';
    else if (c == 'f') node->ch = '\\f';
    else if (c == 'v') node->ch = '\\v';
    else if (c == '0') node->ch = 0;
    else if (c == 'x') {
      int value = brx_read_hex(p, 2);
      node->ch = value < 0 ? 'x' : value;
    } else if (c == 'u') {
      int value = brx_read_hex(p, 4);
      node->ch = value < 0 ? 'u' : (value & 0xff);
    } else node->ch = c;
    return node;
  }
  node = brx_node(BRX_CHAR);
  node->ch = (unsigned char)*p->p++;
  return node;
}

static BrxNode* brx_repeat(BrxParser* p) {
  BrxNode* atom = brx_atom(p);
  int min = 0;
  int max = -1;
  int quantifier = 0;
  if (*p->p == '*') {
    p->p++;
    quantifier = 1;
    min = 0;
    max = -1;
  } else if (*p->p == '+') {
    p->p++;
    quantifier = 1;
    min = 1;
    max = -1;
  } else if (*p->p == '?') {
    p->p++;
    quantifier = 1;
    min = 0;
    max = 1;
  } else if (*p->p == '{') {
    const char* save = p->p;
    int low = 0;
    int high = -1;
    int any = 0;
    p->p++;
    while (isdigit((unsigned char)*p->p)) {
      low = low * 10 + (*p->p - '0');
      p->p++;
      any = 1;
    }
    if (any) {
      if (*p->p == ',') {
        p->p++;
        if (isdigit((unsigned char)*p->p)) {
          high = 0;
          while (isdigit((unsigned char)*p->p)) {
            high = high * 10 + (*p->p - '0');
            p->p++;
          }
        }
      } else {
        high = low;
      }
      if (*p->p == '}') {
        p->p++;
        quantifier = 1;
        min = low;
        max = high;
      } else {
        p->p = save;
      }
    } else {
      p->p = save;
    }
  }
  if (!quantifier) return atom;
  {
    BrxNode* repeat = brx_node(BRX_REPEAT);
    repeat->child = atom;
    repeat->min = min;
    repeat->max = max;
    repeat->greedy = *p->p == '?' ? 0 : 1;
    if (*p->p == '?') p->p++;
    return repeat;
  }
}

static BrxNode* brx_sequence(BrxParser* p) {
  BrxNode* head = NULL;
  BrxNode* tail = NULL;
  while (*p->p != '\\0' && *p->p != '|' && *p->p != ')') {
    BrxNode* atom = brx_repeat(p);
    if (head == NULL) head = atom;
    else tail->next = atom;
    tail = atom;
  }
  return head;
}

static BrxNode* brx_alternation(BrxParser* p) {
  BrxNode* first = brx_sequence(p);
  BrxNode** branches = NULL;
  int count = 0;
  if (*p->p != '|') return first;
  branches = (BrxNode**)malloc(sizeof(BrxNode*) * 8);
  branches[count++] = first;
  while (*p->p == '|') {
    p->p++;
    if (count % 8 == 0) branches = (BrxNode**)realloc(branches, sizeof(BrxNode*) * (size_t)(count + 8));
    branches[count++] = brx_sequence(p);
  }
  {
    BrxNode* node = brx_node(BRX_ALT);
    node->branches = branches;
    node->branch_count = count;
    return node;
  }
}

static int brx_is_word(int c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
}

static int brx_char_equal(const BrxCtx* ctx, int pattern, int text) {
  if (pattern == text) return 1;
  if (!ctx->re->icase) return 0;
  return tolower((unsigned char)pattern) == tolower((unsigned char)text);
}

static int brx_class_match(const BrxCtx* ctx, const unsigned char* cls, int c) {
  if (brx_class_has(cls, (unsigned char)c)) return 1;
  if (!ctx->re->icase) return 0;
  if (c >= 'a' && c <= 'z') return brx_class_has(cls, (unsigned char)toupper(c));
  if (c >= 'A' && c <= 'Z') return brx_class_has(cls, (unsigned char)tolower(c));
  return 0;
}

static int brx_boundary(const BrxCtx* ctx, int pos) {
  int before = pos > 0 && brx_is_word((unsigned char)ctx->text[pos - 1]);
  int after = pos < ctx->length && brx_is_word((unsigned char)ctx->text[pos]);
  return before != after;
}

static int brx_match(BrxNode* node, int pos, const BrxCtx* ctx, BrxState* state, BrxCont* cont);

static int brx_continue(BrxCont* cont, int pos, const BrxCtx* ctx, BrxState* state);

static int brx_repeat_match(BrxNode* node, int count, int pos, const BrxCtx* ctx, BrxState* state, BrxCont* cont) {
  if (node->greedy) {
    if (node->max < 0 || count < node->max) {
      BrxState copy = *state;
      BrxCont again;
      again.kind = BRX_C_REPEAT;
      again.node = node;
      again.repeat = node;
      again.count = count + 1;
      again.capture = -1;
      again.next = cont;
      {
        int end = brx_match(node->child, pos, ctx, &copy, &again);
        if (end >= 0) {
          *state = copy;
          return end;
        }
      }
    }
    if (count >= node->min) return brx_continue(cont, pos, ctx, state);
    return -1;
  }
  if (count >= node->min) {
    BrxState copy = *state;
    int end = brx_continue(cont, pos, ctx, &copy);
    if (end >= 0) {
      *state = copy;
      return end;
    }
  }
  if (node->max < 0 || count < node->max) {
    BrxState copy = *state;
    BrxCont again;
    again.kind = BRX_C_REPEAT;
    again.node = node;
    again.repeat = node;
    again.count = count + 1;
    again.capture = -1;
    again.next = cont;
    {
      int end = brx_match(node->child, pos, ctx, &copy, &again);
      if (end >= 0) {
        *state = copy;
        return end;
      }
    }
  }
  return -1;
}

static int brx_continue(BrxCont* cont, int pos, const BrxCtx* ctx, BrxState* state) {
  if (cont == NULL) return pos;
  switch (cont->kind) {
    case BRX_C_NODE:
      return brx_match(cont->node, pos, ctx, state, cont->next);
    case BRX_C_REPEAT:
      return brx_repeat_match(cont->repeat, cont->count, pos, ctx, state, cont->next);
    case BRX_C_GROUP_END:
      if (cont->capture >= 0 && cont->capture < BRX_MAX_GROUPS) state->caps[cont->capture * 2 + 1] = pos;
      return brx_continue(cont->next, pos, ctx, state);
  }
  return -1;
}

static int brx_match(BrxNode* node, int pos, const BrxCtx* ctx, BrxState* state, BrxCont* cont) {
  BrxCont after;
  if (node == NULL) return brx_continue(cont, pos, ctx, state);
  switch (node->kind) {
    case BRX_CHAR:
      if (pos < ctx->length && brx_char_equal(ctx, node->ch, (unsigned char)ctx->text[pos])) {
        return brx_match(node->next, pos + 1, ctx, state, cont);
      }
      return -1;
    case BRX_ANY:
      if (pos < ctx->length && (ctx->re->dotall || ctx->text[pos] != '\\n')) {
        return brx_match(node->next, pos + 1, ctx, state, cont);
      }
      return -1;
    case BRX_CLASS:
      if (pos < ctx->length && brx_class_match(ctx, node->cls, (unsigned char)ctx->text[pos])) {
        return brx_match(node->next, pos + 1, ctx, state, cont);
      }
      return -1;
    case BRX_BOL:
      if (pos == 0 || (ctx->re->multiline && ctx->text[pos - 1] == '\\n')) {
        return brx_match(node->next, pos, ctx, state, cont);
      }
      return -1;
    case BRX_EOL:
      if (pos == ctx->length ||
          (ctx->re->multiline && ctx->text[pos] == '\\n') ||
          (!ctx->re->multiline && pos == ctx->length - 1 && ctx->text[pos] == '\\n')) {
        return brx_match(node->next, pos, ctx, state, cont);
      }
      return -1;
    case BRX_BOUNDARY:
      if ((brx_boundary(ctx, pos) ? 1 : 0) == node->ch) return brx_match(node->next, pos, ctx, state, cont);
      return -1;
    case BRX_ALT: {
      int i;
      for (i = 0; i < node->branch_count; i++) {
        BrxState copy = *state;
        after.kind = BRX_C_NODE;
        after.node = node->next;
        after.repeat = NULL;
        after.count = 0;
        after.capture = -1;
        after.next = cont;
        {
          int end = brx_match(node->branches[i], pos, ctx, &copy, node->next != NULL ? &after : cont);
          if (end >= 0) {
            *state = copy;
            return end;
          }
        }
      }
      return -1;
    }
    case BRX_GROUP: {
      BrxState copy = *state;
      BrxCont end;
      BrxCont afterGroup;
      if (node->capture >= 0 && node->capture < BRX_MAX_GROUPS) copy.caps[node->capture * 2] = pos;
      end.kind = BRX_C_GROUP_END;
      end.node = NULL;
      end.repeat = NULL;
      end.count = 0;
      end.capture = node->capture;
      if (node->next != NULL) {
        afterGroup.kind = BRX_C_NODE;
        afterGroup.node = node->next;
        afterGroup.repeat = NULL;
        afterGroup.count = 0;
        afterGroup.capture = -1;
        afterGroup.next = cont;
        end.next = &afterGroup;
      } else {
        end.next = cont;
      }
      {
        int answer = brx_match(node->child, pos, ctx, &copy, &end);
        if (answer < 0) return -1;
        *state = copy;
        return answer;
      }
    }
    case BRX_REPEAT: {
      BrxCont afterRepeat;
      if (node->next != NULL) {
        afterRepeat.kind = BRX_C_NODE;
        afterRepeat.node = node->next;
        afterRepeat.repeat = NULL;
        afterRepeat.count = 0;
        afterRepeat.capture = -1;
        afterRepeat.next = cont;
        return brx_repeat_match(node, 0, pos, ctx, state, &afterRepeat);
      }
      return brx_repeat_match(node, 0, pos, ctx, state, cont);
    }
  }
  return -1;
}

static BrxRegex* brx_compile(const char* pattern, const char* flags) {
  BrxRegex* re;
  BrxParser parser;
  int i;
  if (pattern == NULL) pattern = "";
  if (flags == NULL) flags = "";
  re = (BrxRegex*)calloc(1, sizeof(BrxRegex));
  for (i = 0; flags[i] != '\\0'; i++) {
    if (flags[i] == 'i') re->icase = 1;
    else if (flags[i] == 'm') re->multiline = 1;
    else if (flags[i] == 's') re->dotall = 1;
    else if (flags[i] == 'g') re->global = 1;
  }
  parser.p = pattern;
  parser.groups = 0;
  re->root = brx_alternation(&parser);
  re->groups = parser.groups;
  return re;
}

#define BRX_CACHE 64
static BrxRegex* brx_cache[BRX_CACHE];
static int brx_cache_count = 0;
static pthread_mutex_t brx_cache_lock = PTHREAD_MUTEX_INITIALIZER;

static BrxRegex* brx_cached(const char* pattern, const char* flags) {
  int i;
  BrxRegex* made;
  if (pattern == NULL) pattern = "";
  if (flags == NULL) flags = "";
  pthread_mutex_lock(&brx_cache_lock);
  for (i = 0; i < brx_cache_count; i++) {
    BrxRegex* one = brx_cache[i];
    if (strcmp(one->pattern_text, pattern) == 0 && strcmp(one->flags_text, flags) == 0) {
      pthread_mutex_unlock(&brx_cache_lock);
      return one;
    }
  }
  made = brx_compile(pattern, flags);
  made->pattern_text = brx_strdup(pattern);
  made->flags_text = brx_strdup(flags);
  if (brx_cache_count < BRX_CACHE) brx_cache[brx_cache_count++] = made;
  pthread_mutex_unlock(&brx_cache_lock);
  return made;
}

static int brx_at(const BrxRegex* re, const char* text, int length, int at, BrxState* out) {
  BrxCtx ctx;
  BrxState state;
  int i;
  int end;
  ctx.text = text;
  ctx.length = length;
  ctx.re = re;
  for (i = 0; i < BRX_MAX_GROUPS * 2; i++) state.caps[i] = -1;
  end = brx_match(re->root, at, &ctx, &state, NULL);
  if (end < 0) return -1;
  state.caps[0] = at;
  state.caps[1] = end;
  *out = state;
  return at;
}

static int brx_search(const BrxRegex* re, const char* text, int length, int from, BrxState* out) {
  int at;
  for (at = from; at <= length; at++) {
    if (brx_at(re, text, length, at, out) >= 0) return at;
  }
  return -1;
}

static char* brx_slice(const char* text, int from, int to) {
  if (from < 0) from = 0;
  if (to < from) to = from;
  return (char*)blaze_rt_string_new((const unsigned char*)text + from, (size_t)(to - from));
}

static char** brx_match_array(const BrxRegex* re, const char* text, int length, const BrxState* state) {
  (void)length;
  int count = re->groups + 1;
  char** out = (char**)blaze_rt_array_new((size_t)count, sizeof(char*));
  int i;
  for (i = 0; i < count; i++) {
    int from = state->caps[i * 2];
    int to = state->caps[i * 2 + 1];
    out[i] = from >= 0 && to >= from ? brx_slice(text, from, to) : (char*)blaze_rt_string_new(NULL, 0);
  }
  return out;
}

double blaze_rt_regex_test(const char* pattern, const char* flags, const char* text) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  if (text == NULL) text = "";
  return brx_search(re, text, (int)strlen(text), 0, &state) >= 0 ? 1.0 : 0.0;
}

double blaze_rt_regex_search(const char* pattern, const char* flags, const char* text) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  if (text == NULL) text = "";
  return (double)brx_search(re, text, (int)strlen(text), 0, &state);
}

char** blaze_rt_regex_exec(const char* pattern, const char* flags, const char* text) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  int length;
  if (text == NULL) text = "";
  length = (int)strlen(text);
  if (brx_search(re, text, length, 0, &state) < 0) return NULL;
  return brx_match_array(re, text, length, &state);
}

char** blaze_rt_regex_match(const char* pattern, const char* flags, const char* text) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  int length;
  int at;
  if (text == NULL) text = "";
  length = (int)strlen(text);
  if (!re->global) {
    if (brx_search(re, text, length, 0, &state) < 0) return NULL;
    return brx_match_array(re, text, length, &state);
  }
  {
    int count = 0;
    int from = 0;
    while (from <= length && brx_search(re, text, length, from, &state) >= 0) {
      count++;
      at = state.caps[1];
      from = at == state.caps[0] ? at + 1 : at;
    }
    if (count == 0) return NULL;
    {
      char** out = (char**)blaze_rt_array_new((size_t)count, sizeof(char*));
      int index = 0;
      from = 0;
      while (from <= length && brx_search(re, text, length, from, &state) >= 0) {
        out[index++] = brx_slice(text, state.caps[0], state.caps[1]);
        at = state.caps[1];
        from = at == state.caps[0] ? at + 1 : at;
      }
      return out;
    }
  }
}

/* A text built a piece at a time, so a replacement does not copy the whole
   answer for every match. */
typedef struct {
  char* data;
  size_t length;
  size_t room;
} BrxBuilder;

static void brx_put(BrxBuilder* out, const char* text, size_t length) {
  if (out->length + length + 1 > out->room) {
    size_t room = out->room * 2 + length + 32;
    out->data = (char*)realloc(out->data, room);
    out->room = room;
  }
  memcpy(out->data + out->length, text, length);
  out->length += length;
  out->data[out->length] = '\\0';
}

static void brx_putc(BrxBuilder* out, char c) {
  brx_put(out, &c, 1);
}

static void brx_replacement(BrxBuilder* out, const char* replacement, const char* text, int length, const BrxState* state) {
  int i = 0;
  while (replacement[i] != '\\0') {
    if (replacement[i] != '$') {
      brx_putc(out, replacement[i++]);
      continue;
    }
    i++;
    if (replacement[i] == '$') {
      brx_putc(out, '$');
      i++;
    } else if (replacement[i] == '&' || replacement[i] == '0') {
      brx_put(out, text + state->caps[0], (size_t)(state->caps[1] - state->caps[0]));
      i++;
    } else if (replacement[i] >= '1' && replacement[i] <= '9') {
      int group = replacement[i] - '0';
      int from = state->caps[group * 2];
      int to = state->caps[group * 2 + 1];
      if (from >= 0 && to >= from) brx_put(out, text + from, (size_t)(to - from));
      i++;
    } else if (replacement[i] == 96) {
      brx_put(out, text, (size_t)state->caps[0]);
      i++;
    } else if (replacement[i] == '\\'') {
      brx_put(out, text + state->caps[1], (size_t)(length - state->caps[1]));
      i++;
    } else {
      brx_putc(out, '$');
    }
  }
}

char*** blaze_rt_regex_match_all(const char* pattern, const char* flags, const char* text) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  int length;
  int count = 0;
  int from = 0;
  int at;
  char*** out;
  int index;
  if (text == NULL) text = "";
  length = (int)strlen(text);
  while (from <= length && brx_search(re, text, length, from, &state) >= 0) {
    count++;
    at = state.caps[1];
    from = at == state.caps[0] ? at + 1 : at;
  }
  out = (char***)blaze_rt_array_new((size_t)count, sizeof(char**));
  if (count == 0) return out;
  index = 0;
  from = 0;
  while (from <= length && brx_search(re, text, length, from, &state) >= 0) {
    out[index++] = brx_match_array(re, text, length, &state);
    at = state.caps[1];
    from = at == state.caps[0] ? at + 1 : at;
  }
  return out;
}

const char* blaze_rt_regex_replace(const char* pattern, const char* flags, const char* text, const char* replacement) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  BrxBuilder out;
  int length;
  int from;
  int last = 0;
  int at;
  if (text == NULL) text = "";
  if (replacement == NULL) replacement = "";
  length = (int)strlen(text);
  out.data = NULL;
  out.length = 0;
  out.room = 0;
  from = 0;
  while (from <= length && brx_search(re, text, length, from, &state) >= 0) {
    at = state.caps[0];
    brx_put(&out, text + last, (size_t)(at - last));
    brx_replacement(&out, replacement, text, length, &state);
    last = state.caps[1];
    if (!re->global) break;
    if (last == at) {
      if (last < length) {
        brx_putc(&out, text[last]);
        last++;
        from = last;
      } else {
        break;
      }
    } else {
      from = last;
    }
  }
  brx_put(&out, text + last, (size_t)(length - last));
  {
    const char* answer = blaze_rt_string_new((const unsigned char*)out.data, out.length);
    free(out.data);
    return answer;
  }
}

char** blaze_rt_regex_split(const char* pattern, const char* flags, const char* text) {
  BrxRegex* re = brx_cached(pattern, flags);
  BrxState state;
  char** parts;
  int length;
  int count = 0;
  int last = 0;
  int from = 0;
  int at;
  int i;
  if (text == NULL) text = "";
  length = (int)strlen(text);
  parts = (char**)malloc(sizeof(char*) * (size_t)(length + 1));
  while (from <= length && brx_search(re, text, length, from, &state) >= 0) {
    at = state.caps[0];
    parts[count++] = (char*)brx_slice(text, last, at);
    for (i = 1; i <= re->groups; i++) {
      int groupFrom = state.caps[i * 2];
      int groupTo = state.caps[i * 2 + 1];
      parts[count++] = groupFrom >= 0 && groupTo >= groupFrom
        ? brx_slice(text, groupFrom, groupTo)
        : (char*)blaze_rt_string_new(NULL, 0);
    }
    last = state.caps[1];
    if (last == at) {
      if (last < length) {
        from = last + 1;
      } else {
        break;
      }
    } else {
      from = last;
    }
  }
  parts[count++] = (char*)brx_slice(text, last, length);
  {
    char** out = (char**)blaze_rt_array_new((size_t)count, sizeof(char*));
    for (i = 0; i < count; i++) out[i] = parts[i];
    free(parts);
    return out;
  }
}
`;

/** Every runtime the compiler knows about, by the kind that selects it. */
export const RUNTIME_TITLES: Record<RuntimeKind, string> = {
  none: "the compiler runtime",
  nim: "the Nim host runtime",
  facil: "the facil.io HTTP server runtime",
};

/**
 * What an entry point serves. A function reaches a few of the twenty, so the
 * prompt offers the ones a contract can need and a tag is how it says which.
 */
export type RuntimeTag = "host" | "memory" | "object" | "output" | "arguments" | "lifetime" | "error";

/** One entry point of the ABI. */

export interface RuntimeEntry {
  symbol: string;
  returns: string;
  params: readonly (readonly [name: string, type: string])[];
  /** What the entry point does, in one line, for whoever calls it. */
  summary: string;
  /** Who owns what the call returns, or what it frees. */
  ownership: string;
  /** True when the call never returns to its caller. */
  noreturn?: boolean;
  /** What the entry point serves: a host calls it, or a function can. */
  tags: readonly RuntimeTag[];
}

function entry(
  symbol: string,
  returns: string,
  params: readonly (readonly [string, string])[],
  summary: string,
  ownership: string,
  extra: { noreturn?: boolean; tags: readonly RuntimeTag[] },
): RuntimeEntry {
  const made: RuntimeEntry = { symbol, returns, params, summary, ownership, tags: fieldOf(extra, "tags") as readonly RuntimeTag[] };
  if (fieldOf(extra, "noreturn") === true) setFieldOn(made, "noreturn", true);
  return made;
}

/**
 * The ABI, in call order. Managed memory is described by a 48 byte header that
 * every runtime writes in front of the payload, so `release` and `retain` are
 * implementable by any host without knowing how the memory was obtained.
 */
export const RUNTIME_ABI: readonly RuntimeEntry[] = [
  entry("blaze_rt_initialize", "void", [], "Prepares the runtime.", "Call once before any other entry point.", { tags: ["host"] }),
  entry(
    "blaze_rt_finalize",
    "void",
    [],
    "Releases what the runtime holds itself.",
    "Call once, after the last managed value has been released.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_allocate",
    "void*",
    [["bytes", "size_t"]],
    "Allocates zeroed memory aligned to at least 16 bytes.",
    "Returns a managed pointer with one reference, owned by the caller.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_allocate_uninitialized",
    "void*",
    [["bytes", "size_t"]],
    "Allocates memory aligned to at least 16 bytes, without clearing it.",
    "For a caller that writes every byte before reading any: an array literal, an object literal and a built string each write their whole payload. Returns a managed pointer with one reference, owned by the caller.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_as_int_n",
    "int64_t",
    [["bits", "double"], ["value", "int64_t"]],
    "Wraps a whole number to the signed width it names, as BigInt.asIntN does.",
    "Returns the number the low bits read back as, sign extended.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_as_uint_n",
    "int64_t",
    [["bits", "double"], ["value", "int64_t"]],
    "Wraps a whole number to the unsigned width it names, as BigInt.asUintN does.",
    "Returns the number the low bits read back as, zero extended.",
    { tags: ["object"] },
  ),
    entry(
    "blaze_rt_fround",
    "double",
    [["value", "double"]],
    "Reads a number at the single precision a float32 field holds.",
    "Returns the double the nearest single precision value is, as Math.fround answers it.",
    { tags: [] },
  ),
entry(
    "blaze_rt_now_ms",
    "double",
    [],
    "Reads the wall clock in milliseconds since the Unix epoch.",
    "Returns the number.",
    { tags: ["host"] },
  ),
  entry("blaze_rt_global_get", "BlazeValue", [["slot", "double"]], "Reads a module-level value.", "Returns the tagged value the cell holds.", { tags: ["host"] }),
  entry("blaze_rt_global_set", "BlazeValue", [["slot", "double"], ["value", "BlazeValue"]], "Writes a module-level value.", "Returns the value written.", { tags: ["host"] }),
  entry("blaze_rt_global_post_inc", "BlazeValue", [["slot", "double"]], "Steps a module-level number up.", "Returns the value before the step.", { tags: ["host"] }),
  entry("blaze_rt_global_post_dec", "BlazeValue", [["slot", "double"]], "Steps a module-level number down.", "Returns the value before the step.", { tags: ["host"] }),
  entry("blaze_rt_exec_path", "const char*", [], "The path of the running program.", "Returns a managed string holding the path the operating system started.", { tags: ["host"] }),
  entry("blaze_rt_state_get", "BlazeValue", [["key", "const char*"]], "Reads a named state cell.", "Returns the value the cell holds, or zero before it is written.", { tags: ["host"] }),
  entry("blaze_rt_state_set", "BlazeValue", [["key", "const char*"], ["value", "BlazeValue"]], "Writes a named state cell.", "Returns the value written.", { tags: ["host"] }),
  entry("blaze_rt_path_extname", "const char*", [["path", "const char*"]], "The extension of a POSIX path.", "Returns a managed string: the last dot of the last component and what follows it, or the empty text where there is none.", { tags: ["host"] }),
  entry(
    "blaze_rt_timestamp_iso",
    "const char*",
    [],
    "The current time as an ISO 8601 timestamp in UTC, to the millisecond.",
    "Returns a managed string.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_number_same",
    "double",
    [["left", "BlazeValue"], ["right", "BlazeValue"]],
    "Compares two numbers the way `Object.is` does.",
    "Two numbers are the same when their bits are: -0 and 0 are different, and a NaN is the same as itself. Returns 1 or 0.",
    { tags: ["object"] },
  ),
  entry("blaze_rt_json_parse", "BlazeValue", [["text", "BlazeValue"]], "Parses JSON into a dynamic value.", "Returns a managed dynamic value.", { tags: ["object"] }),
  entry("blaze_rt_object_copy", "BlazeValue", [["value", "BlazeValue"]], "Copies a record.", "The copy keeps the layout the record was laid out with, and is the value a spread with a field written beside it is.", { tags: ["object"] }),
  entry("blaze_rt_clone", "BlazeValue", [["value", "BlazeValue"]], "Copies a value deeply.", "A record copies its fields, a list copies its elements, a dynamic object copies its entries, and a number or a text is itself.", { tags: ["object"] }),
  entry("blaze_rt_clone_block", "void*", [["block", "void*"], ["element", "const char*"]], "Copies a block of elements deeply.", "Each element is copied at the type text the block holds, and the answer is a block of its own.", { tags: ["object"] }),
  entry("blaze_rt_object_set_text", "BlazeValue", [["object", "BlazeValue"], ["field", "const char*"], ["value", "const char*"]], "Writes a text into a field of a record.", "Returns the record. Refuses a field the record was not laid out with.", { tags: ["object"] }),
  entry("blaze_rt_object_set_ref", "BlazeValue", [["object", "BlazeValue"], ["field", "const char*"], ["value", "BlazeValue"]], "Writes a reference into a field of a record.", "Returns the record. Refuses a field the record was not laid out with.", { tags: ["object"] }),
  entry("blaze_rt_object_set_list", "BlazeValue", [["object", "BlazeValue"], ["field", "const char*"], ["value", "const void*"]], "Writes a list into a field of a record.", "Returns the record. Refuses a field the record was not laid out with.", { tags: ["object"] }),
  entry("blaze_rt_object_set_number", "BlazeValue", [["object", "BlazeValue"], ["field", "const char*"], ["value", "double"]], "Writes a number into a field of a record, at the width the field states.", "Returns the record. Refuses a field the record was not laid out with.", { tags: ["object"] }),
  entry(
    "blaze_rt_json_object",
    "const char*",
    [
      ["value", "double"],
      ["indent", "double"],
    ],
    "Writes the JSON of a value at an indent.",
    "A value with a layout is written field by field, at the indent the source asked for; any other value is the dynamic value it already is.",
    { tags: ["object"] },
  ),
  entry("blaze_rt_json_stringify", "double", [["value", "double"]], "Stringifies a dynamic value.", "The machine backend's scalar projection: a boxed string handle in a double. C and Nim use the tagged entry below.", { tags: ["object"] }),
  entry("blaze_rt_json_stringify_value", "BlazeValue", [["value", "BlazeValue"]], "Stringifies a tagged dynamic value.", "Returns a tagged string handle.", { tags: ["object"] }),
  entry("blaze_rt_md5_create", "BlazeValue", [], "Creates an MD5 hasher.", "Returns a managed hasher.", { tags: ["object"] }),
  entry("blaze_rt_md5_update", "BlazeValue", [["hasher", "BlazeValue"], ["text", "const char*"]], "Feeds text to an MD5 hasher.", "Returns the hasher.", { tags: ["object"] }),
  entry("blaze_rt_md5_digest", "BlazeValue", [["hasher", "BlazeValue"]], "Finalizes and returns the hex digest.", "Returns a managed string.", { tags: ["object"] }),
  entry("blaze_rt_sha256_create", "BlazeValue", [], "Creates a SHA-256 hasher.", "Returns a managed hasher.", { tags: ["object"] }),
  entry("blaze_rt_sha256_update", "BlazeValue", [["hasher", "BlazeValue"], ["text", "const char*"]], "Feeds text to a SHA-256 hasher.", "Returns the hasher.", { tags: ["object"] }),
  entry("blaze_rt_sha256_digest", "BlazeValue", [["hasher", "BlazeValue"]], "Finalizes and returns the SHA-256 hex digest.", "Returns a managed string.", { tags: ["object"] }),
  entry("blaze_rt_date_parse", "double", [["text", "const char*"]], "Reads an ISO date text to epoch milliseconds.", "Returns NaN where the text names no date.", { tags: [] }),
  entry("blaze_rt_file_read", "double", [["path", "const char*"], ["mode", "const char*"]], "Reads a file as text.", "Returns a managed string.", { tags: ["object"] }),
  entry(
    "blaze_rt_file_write",
    "double",
    [
      ["path", "const char*"],
      ["text", "const char*"],
      ["append", "double"],
    ],
    "Writes a text to a file, replacing what it held or appending to it.",
    "Returns 1 when the text was written and 0 when the file could not be opened.",
    { tags: ["host"] },
  ),
  entry("blaze_rt_file_exists", "double", [["path", "const char*"]], "Whether a path names a file or a directory.", "Returns 1 or 0.", { tags: ["host"] }),
  entry("blaze_rt_file_size", "double", [["path", "const char*"]], "The bytes a file holds.", "Returns the size, or -1 where the path names no file.", { tags: ["host"] }),
  entry("blaze_rt_file_kind", "double", [["path", "const char*"]], "What a path names.", "Returns 0 where nothing is there, 1 for a file, 2 for a directory and 3 for anything else.", { tags: ["host"] }),
  entry("blaze_rt_dir_make", "double", [["path", "const char*"], ["parents", "double"]], "Makes a directory, and its parents where the source asks for them.", "Returns 1 when a directory is there afterwards, 0 when it is not.", { tags: ["host"] }),
  entry("blaze_rt_file_remove", "double", [["path", "const char*"], ["recursive", "double"]], "Removes a file, or a directory and everything it holds.", "Returns 1 when nothing is left at the path, 0 when something is.", { tags: ["host"] }),
  entry("blaze_rt_file_rename", "double", [["from", "const char*"], ["to", "const char*"]], "Renames or moves a path.", "Returns 1 when the path was moved, 0 when it was not.", { tags: ["host"] }),
  entry("blaze_rt_file_copy", "double", [["from", "const char*"], ["to", "const char*"]], "Copies a file.", "Returns 1 when the copy was written, 0 when it was not.", { tags: ["host"] }),
  entry("blaze_rt_dir_count", "double", [["path", "const char*"]], "How many entries a directory lists.", "Returns the count, or -1 where the path names no directory.", { tags: ["host"] }),
  entry("blaze_rt_dir_name", "const char*", [["path", "const char*"], ["index", "double"]], "The name of one entry of a directory, in the order the host lists them.", "Returns a managed text: the name, or the empty text where the index names no entry.", { tags: ["host"] }),
  entry("blaze_rt_dir_is_dir", "double", [["path", "const char*"], ["index", "double"]], "Whether one entry of a directory is itself a directory.", "Returns 1 or 0.", { tags: ["host"] }),
  entry("blaze_rt_current_dir", "const char*", [], "The directory the program is running in.", "Returns a managed text.", { tags: ["host"] }),
  entry("blaze_rt_temp_dir", "const char*", [], "A directory temporary files belong in.", "Returns the directory the environment names, or /tmp.", { tags: ["host"] }),
  entry("blaze_rt_process_id", "double", [], "The process id.", "Returns the id of the process the program runs in.", { tags: ["host"] }),
  entry("blaze_rt_host_platform", "const char*", [], "The operating system the program runs on.", "Returns the name this compiler answers for it.", { tags: ["host"] }),
  entry("blaze_rt_host_arch", "const char*", [], "The architecture the program runs on.", "Returns the name this compiler answers for it.", { tags: ["host"] }),
  entry("blaze_rt_random_uuid", "const char*", [], "A universally unique identifier, version 4.", "Returns a managed text of thirty-six characters.", { tags: ["host"] }),
  entry("blaze_rt_env_count", "double", [], "How many variables the environment holds.", "Returns the count.", { tags: ["host"] }),
  entry("blaze_rt_env_at", "const char*", [["index", "double"]], "One variable of the environment as NAME=value.", "Returns a managed text, or the empty text where the index names no variable.", { tags: ["host"] }),
  entry("blaze_rt_cpu_count", "double", [], "How many processors the host has.", "Returns the count.", { tags: ["host"] }),
  entry("blaze_rt_file_sync", "double", [["path", "const char*"]], "Writes a file's bytes and its name out to the disk.", "Returns 1 when the path was synced and 0 when it could not be opened. A directory is synced the way a file is, which is what makes a rename durable.", { tags: ["host"] }),
  entry("blaze_rt_sleep_ms", "double", [["milliseconds", "double"]], "Waits for a number of milliseconds.", "Returns 1 once the wait is over.", { tags: ["host"] }),
  /**
   * A program started and waited for, as the command line the compiler's host
   * adapter builds: the arguments, the directory it runs in, the variables its
   * environment is set to, what it reads on standard input, and what it wrote
   * on the two streams. The handle is the runtime's, and `run` answers the exit
   * status (`-1` for a program that never started, `-3` for one a signal
   * ended); the signal, the errno of a failed start, whether the deadline
   * stopped it and what it wrote are questions about the handle afterwards.
   */
  entry("blaze_rt_command_new", "double", [], "Creates a command to be started.", "Returns a managed handle.", { tags: ["host"] }),
  entry("blaze_rt_command_arg", "double", [["command", "double"], ["text", "const char*"]], "Adds one argument to a command.", "Returns the command.", { tags: ["host"] }),
  entry("blaze_rt_command_cwd", "double", [["command", "double"], ["path", "const char*"]], "Sets the directory a command runs in.", "Returns the command.", { tags: ["host"] }),
  entry("blaze_rt_command_env", "double", [["command", "double"], ["name", "const char*"], ["value", "const char*"]], "Sets one variable of a command's environment.", "Returns the command.", { tags: ["host"] }),
  entry("blaze_rt_command_input", "double", [["command", "double"], ["text", "const char*"]], "Sets what a command reads on standard input.", "Returns the command.", { tags: ["host"] }),
  entry("blaze_rt_command_max_output", "double", [["command", "double"], ["bytes", "double"]], "Sets how much output a command may write before it is stopped.", "Returns the command.", { tags: ["host"] }),
  entry("blaze_rt_command_run", "double", [["command", "double"], ["timeout_ms", "double"]], "Starts a command and waits for it, up to a deadline.", "Returns the exit status, -1 where it never started and -3 where a signal ended it.", { tags: ["host"] }),
  entry("blaze_rt_command_signal", "double", [["command", "double"]], "The signal that ended a command.", "Returns the number, or 0 where no signal ended it.", { tags: ["host"] }),
  entry("blaze_rt_command_errno", "double", [["command", "double"]], "Why a command never started.", "Returns the errno of the failed start, or 0.", { tags: ["host"] }),
  entry("blaze_rt_command_timed_out", "double", [["command", "double"]], "Whether the deadline stopped a command.", "Returns 1 or 0.", { tags: ["host"] }),
  entry("blaze_rt_command_stdout", "const char*", [["command", "double"]], "What a command wrote on standard output.", "Returns a borrowed text valid until the command is freed.", { tags: ["host"] }),
  entry("blaze_rt_command_stderr", "const char*", [["command", "double"]], "What a command wrote on standard error.", "Returns a borrowed text valid until the command is freed.", { tags: ["host"] }),
  entry("blaze_rt_command_free", "void", [["command", "double"]], "Releases a command and what it wrote.", "Returns nothing.", { tags: ["host"] }),
  entry(
    "blaze_rt_env_get",
    "const char*",
    [["name", "const char*"]],
    "Reads an environment variable.",
    "Returns a borrowed string: the value the environment sets the name to, and the empty string where it sets nothing. The string is owned by the environment and is valid for the life of the process.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_path_dirname",
    "const char*",
    [["path", "const char*"]],
    "The directory part of a POSIX path.",
    "Returns a managed string: everything up to the last separator, '.' where the path names no directory, and '/' for a path directly under the root.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_path_normalize",
    "const char*",
    [["path", "const char*"]],
    "A POSIX path with its '.' and '..' parts resolved.",
    "Returns a managed string: repeated separators collapsed, '.' parts dropped, '..' parts cancelling the part before them where there is one, and a trailing separator removed unless the path is the root.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_path_join",
    "const char*",
    [["left", "const char*"], ["right", "const char*"]],
    "Two POSIX paths joined.",
    "Returns a managed string: the two paths joined by a separator and normalized as one path.",
    { tags: ["host"] },
  ),
  entry("blaze_rt_array_push", "BlazeValue", [["array", "BlazeValue"], ["value", "BlazeValue"]], "Appends a dynamic value to a dynamic array.", "Returns the array.", { tags: ["object"] }),
  entry("blaze_rt_array_get", "BlazeValue", [["array", "BlazeValue"], ["index", "double"]], "Reads one element of a dynamic array.", "Returns the element.", { tags: ["object"] }),
  entry("blaze_rt_array_length", "double", [["array", "BlazeValue"]], "Reads how many elements a dynamic array holds.", "Returns the count.", { tags: ["object"] }),
  entry("blaze_rt_array_set", "void", [["array", "BlazeValue"], ["index", "double"], ["value", "BlazeValue"]], "Writes one element of a dynamic array.", "Returns nothing.", { tags: ["object"] }),
  entry("blaze_rt_dyn_array_new", "BlazeValue", [], "Creates an empty dynamic array.", "Returns a managed handle.", { tags: ["object"] }),
  entry("blaze_rt_is_array", "double", [["value", "BlazeValue"]], "Asks whether a dynamic value is an array.", "Returns 1 or 0.", { tags: ["object"] }),
  entry("blaze_rt_dict_new", "double", [], "Creates an empty dictionary.", "Returns a managed handle.", { tags: ["object"] }),
  entry("blaze_rt_dict_get", "double", [["dict", "BlazeValue"], ["key", "const char*"]], "Reads one value of a dictionary by its string key.", "Returns the value, or NaN when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_set", "double", [["dict", "BlazeValue"], ["key", "const char*"], ["value", "double"]], "Writes one value of a dictionary by its string key.", "Returns the dictionary.", { tags: ["object"] }),
  /**
   * A value a program holds a reference in. A reference is carried as a double
   * like every other handle this runtime answers, so the entry is the same one
   * a number is written in: the two names say which the source meant, and let
   * the frontend type the read without a cast the generated C cannot write.
   */
  entry("blaze_rt_dict_get_ref", "double", [["dict", "BlazeValue"], ["key", "const char*"]], "Reads one reference of a dictionary by its string key.", "Returns the reference, or NaN when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_ref", "double", [["dict", "BlazeValue"], ["key", "const char*"], ["value", "double"]], "Writes one reference of a dictionary by its string key.", "Returns the dictionary.", { tags: ["object"] }),
  entry(
    "blaze_rt_dict_set_seq",
    "double",
    [["dict", "BlazeValue"], ["key", "const char*"], ["value", "void*"], ["count", "double"], ["size", "double"]],
    "Copies a block of elements into a managed block and writes it into a dictionary by its string key.",
    "The copy is a block the runtime lays out, so its length travels with it. Returns the dictionary.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_dict_get_seq",
    "void*",
    [["dict", "BlazeValue"], ["key", "const char*"]],
    "Reads one block of elements of a dictionary by its string key.",
    "Returns the block, or NULL when the key is absent. The block's length is the size the runtime laid out.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_dict_set_seq_numkey",
    "double",
    [["dict", "BlazeValue"], ["key", "double"], ["value", "void*"], ["count", "double"], ["size", "double"]],
    "Copies a block of elements into a managed block and writes it into a dictionary under a number key.",
    "The copy is a block the runtime lays out, so its length travels with it. Returns the dictionary.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_dict_get_seq_numkey",
    "void*",
    [["dict", "BlazeValue"], ["key", "double"]],
    "Reads one block of elements of a dictionary by a number key.",
    "Returns the block, or NULL when the key is absent. The block's length is the size the runtime laid out.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_dict_set_seq_refkey",
    "double",
    [["dict", "BlazeValue"], ["key", "double"], ["value", "void*"], ["count", "double"], ["size", "double"]],
    "Copies a block of elements into a managed block and writes it into a dictionary under a reference key.",
    "The copy is a block the runtime lays out, so its length travels with it. Returns the dictionary.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_dict_get_seq_refkey",
    "void*",
    [["dict", "BlazeValue"], ["key", "double"]],
    "Reads one block of elements of a dictionary by a reference key.",
    "Returns the block, or NULL when the key is absent. The block's length is the size the runtime laid out.",
    { tags: ["object"] },
  ),
  entry("blaze_rt_dict_get_text", "const char*", [["dict", "BlazeValue"], ["key", "const char*"]], "Reads one text of a dictionary by its string key.", "Returns the text, or the empty text when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_text", "double", [["dict", "BlazeValue"], ["key", "const char*"], ["value", "const char*"]], "Writes one text of a dictionary by its string key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_has", "double", [["dict", "BlazeValue"], ["key", "const char*"]], "Asks whether a dictionary holds a key.", "Returns 1 or 0.", { tags: ["object"] }),
  entry(
    "blaze_rt_own_key",
    "double",
    [
      ["value", "BlazeValue"],
      ["key", "const char*"],
    ],
    "Asks whether a value the compiler could not shape holds a key of its own.",
    "A dynamic object, a dictionary the runtime created and a record this compiler laid out answer the keys they hold; every other value answers 0.",
    { tags: ["object"] },
  ),
  entry("blaze_rt_dict_len", "double", [["dict", "BlazeValue"]], "Reads how many entries a dictionary holds.", "Returns the count.", { tags: ["object"] }),
  entry("blaze_rt_array_copy", "void*", [["block", "void*"]], "Copies a block of elements.", "Returns a block of its own holding the same bytes; the header states how many elements it holds.", { tags: ["object"] }),
  entry("blaze_rt_array_equal", "double", [["left", "void*"], ["right", "void*"]], "Compares two blocks of elements by what they hold.", "Two lists are equal when they hold the same number of bytes and every byte is the same; inlined module constants are different blocks that say the same thing.", { tags: ["object"] }),
  entry("blaze_rt_array_join", "void*", [["left", "void*"], ["right", "void*"]], "Joins two blocks of elements.", "Returns a block holding the left's bytes followed by the right's; the header states how many elements it holds.", { tags: ["object"] }),
  entry("blaze_rt_dict_values", "double*", [["dict", "BlazeValue"]], "Lays a dictionary's values down as a block.", "Returns the block, in the order the keys were first written; its header states how many values it holds.", { tags: ["object"] }),
  entry("blaze_rt_dict_values_pointers", "double*", [["handle", "double"]], "Lays a dynamic list's values down as the pointers behind them.", "Returns a block whose words are the pointers the handles name, so a reader that loads it as a list of references reads the objects the values were. A word that names no handle is left as it stands.", { tags: ["object"] }),
  entry("blaze_rt_dict_values_texts", "double*", [["handle", "double"]], "Lays a dynamic list's values down as the text pointers behind them.", "Returns a block whose words are the pointers to the texts the handles name, so a reader that loads it as a list of texts reads the bytes themselves.", { tags: ["object"] }),
  entry("blaze_rt_dict_key_at", "const char*", [["dict", "BlazeValue"], ["index", "double"]], "Reads the key of one entry of a dictionary by its position.", "Returns the key, or the empty text when the position names no entry. The key belongs to the dictionary and is valid until the entry is removed.", { tags: ["object"] }),
  entry("blaze_rt_dict_value_at", "double", [["dict", "BlazeValue"], ["index", "double"]], "Reads the value of one entry of a dictionary by its position.", "Returns the value, or zero when the position names no entry.", { tags: ["object"] }),
  entry("blaze_rt_dict_value_at_ref", "double", [["dict", "BlazeValue"], ["index", "double"]], "Reads the reference held by one entry of a dictionary by its position.", "Returns the reference, or zero when the position names no entry.", { tags: ["object"] }),
  entry("blaze_rt_dict_value_at_text", "const char*", [["dict", "BlazeValue"], ["index", "double"]], "Reads the text held by one entry of a dictionary by its position.", "Returns the text, or the empty text when the position names no entry.", { tags: ["object"] }),
  /**
   * A dictionary keyed by a reference. A reference is a handle, and an entry key
   * is the text the runtime keeps, so the handle is written as the hexadecimal
   * of the address it carries: one reference is one key, and a reference the
   * program no longer holds is not one another entry already has.
   */
  entry("blaze_rt_dict_set_refkey", "double", [["dict", "BlazeValue"], ["key", "double"], ["value", "double"]], "Writes one value of a dictionary under a reference key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_get_refkey", "double", [["dict", "BlazeValue"], ["key", "double"]], "Reads one value of a dictionary by a reference key.", "Returns the value, or NaN when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_get_refkey_text", "const char*", [["dict", "BlazeValue"], ["key", "double"]], "Reads one text of a dictionary by a reference key.", "Returns the text, or the empty text when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_get_refkey_ref", "double", [["dict", "BlazeValue"], ["key", "double"]], "Reads one reference of a dictionary by a reference key.", "Returns the reference, or NaN when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_refkey_text", "double", [["dict", "BlazeValue"], ["key", "double"], ["value", "const char*"]], "Writes one text of a dictionary under a reference key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_refkey_ref", "double", [["dict", "BlazeValue"], ["key", "double"], ["value", "double"]], "Writes one reference of a dictionary under a reference key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_has_refkey", "double", [["dict", "BlazeValue"], ["key", "double"]], "Asks whether a dictionary holds a reference key.", "Returns 1 or 0.", { tags: ["object"] }),
  entry("blaze_rt_dict_delete_refkey", "double", [["dict", "BlazeValue"], ["key", "double"]], "Removes one entry of a dictionary by a reference key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_key_ref_at", "double", [["dict", "BlazeValue"], ["index", "double"]], "Reads the reference key of one entry of a dictionary by its position.", "Returns the key as the handle it was written as, or zero when the position names no entry.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_numkey", "double", [["dict", "BlazeValue"], ["key", "double"], ["value", "double"]], "Writes one value of a dictionary under a number key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_get_numkey", "double", [["dict", "BlazeValue"], ["key", "double"]], "Reads one value of a dictionary by a number key.", "Returns the value, or NaN when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_get_numkey_text", "const char*", [["dict", "BlazeValue"], ["key", "double"]], "Reads one text of a dictionary by a number key.", "Returns the text, or the empty text when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_get_numkey_ref", "double", [["dict", "BlazeValue"], ["key", "double"]], "Reads one reference of a dictionary by a number key.", "Returns the reference, or NaN when the key is absent.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_numkey_text", "double", [["dict", "BlazeValue"], ["key", "double"], ["value", "const char*"]], "Writes one text of a dictionary under a number key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_set_numkey_ref", "double", [["dict", "BlazeValue"], ["key", "double"], ["value", "double"]], "Writes one reference of a dictionary under a number key.", "Returns the dictionary.", { tags: ["object"] }),
  entry("blaze_rt_dict_has_numkey", "double", [["dict", "BlazeValue"], ["key", "double"]], "Asks whether a dictionary holds a number key.", "Returns 1 or 0.", { tags: ["object"] }),
  entry("blaze_rt_dict_delete_numkey", "double", [["dict", "BlazeValue"], ["key", "double"]], "Removes one entry of a dictionary by a number key.", "Returns the dictionary; a key it does not hold is not an error.", { tags: ["object"] }),
  entry("blaze_rt_dict_key_num_at", "double", [["dict", "BlazeValue"], ["index", "double"]], "Reads the number key of one entry of a dictionary by its position.", "Returns the key as the number it was written as, or zero when the position names no entry.", { tags: ["object"] }),
  entry("blaze_rt_dict_delete", "double", [["dict", "BlazeValue"], ["key", "const char*"]], "Removes one entry of a dictionary by its string key.", "Returns the dictionary; a key it does not hold is not an error.", { tags: ["object"] }),
  entry("blaze_rt_to_text", "const char*", [["value", "BlazeValue"]], "Renders a dynamic value as text.", "Returns a managed string.", { tags: ["object"] }),
  entry(
    "blaze_rt_type_of",
    "const char*",
    [["value", "BlazeValue"]],
    "The name `typeof` answers for a value whose type the compiler does not know.",
    "A value the runtime registered answers the kind it was registered as; a value that is not one is a number, or a text where the number is a pointer.",
    { tags: ["object"] },
  ),
  entry("blaze_rt_box_number", "double", [["value", "double"]], "Boxes a number as a dynamic value.", "Returns a managed handle.", { tags: ["object"] }),
  entry("blaze_rt_box_bool", "double", [["truth", "int"]], "Boxes a boolean as a dynamic value.", "Returns a managed handle of kind BLAZE_HANDLE_BOOLEAN.", { tags: ["object"] }),
  entry("blaze_rt_box_string", "double", [["value", "const char*"]], "Boxes a string as a dynamic value.", "Returns a managed handle.", { tags: ["object"] }),
  entry("blaze_rt_box_null", "double", [], "Boxes null as a dynamic value.", "Returns a managed handle.", { tags: ["object"] }),
  entry(
    "blaze_rt_json_field_key",
    "const char*",
    [["object", "double"], ["index", "double"]],
    "Reads the key of one field of a dynamic object by its position.",
    "Returns the key, or the empty text when the position names no field. The fields are in the order they were parsed.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_json_field_value",
    "double",
    [["object", "double"], ["index", "double"]],
    "Reads the value of one field of a dynamic object by its position.",
    "Returns the value as the handle the runtime holds it as, or zero when the position names no field.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_box_sequence",
    "double",
    [
      ["block", "const void*"],
      ["elementSize", "size_t"],
      ["kind", "int64_t"],
    ],
    "Boxes a block of elements as a dynamic array.",
    "The elements are boxed one at a time: kind 0 is a number, kind 1 a text, and the block's header states how many there are. Returns a managed handle.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_unbox_sequence",
    "void*",
    [
      ["handle", "double"],
      ["elementSize", "size_t"],
      ["kind", "int64_t"],
    ],
    "Copies a dynamic array back into a block of the element type.",
    "The inverse of blaze_rt_box_sequence: a sequence a generic returned as a dynamic value is read where a typed block is expected. kind 0 is a number, 1 a text, 2 a truth, 3 a reference and 4 the dynamic word itself.",
    { tags: ["object"] },
  ),
  entry("blaze_rt_json_get", "double", [["obj", "double"], ["field", "const char*"]], "Reads a field from a dynamic object.", "Returns the value.", { tags: ["object"] }),
  entry("blaze_rt_random", "double", [], "Returns a pseudo-random double in [0, 1).", "Returns the value.", { tags: ["host"] }),
  entry(
    "blaze_rt_monotonic_ms",
    "double",
    [],
    "The milliseconds on a monotonic clock.",
    "Returns the milliseconds since a point the host does not name. The clock does not move backwards, so a duration measured over two readings of it is a duration.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_monotonic_ns",
    "int64_t",
    [],
    "The nanoseconds on a monotonic clock.",
    "Returns the nanoseconds since a point the host does not name, which is the same clock the milliseconds are read on. A whole count rather than a fraction: a duration of a few microseconds is a whole number of nanoseconds and would be lost by a reading that kept only milliseconds.",
    { tags: ["host"] },
  ),
  entry("blaze_rt_to_number", "double", [["value", "double"]], "Converts a dynamic value to a number.", "Returns the number.", { tags: ["object"] }),
  entry(
    "blaze_error_clear",
    "void",
    [],
    "Clears the failure a call left pending.",
    "A try block starts without one, so a failure an earlier call left behind is not mistaken for one of its own.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_had_error",
    "double",
    [],
    "Is 1 when a call left a failure pending, and 0 otherwise.",
    "The answer a catch arm reads: the call it made failed.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_last_error",
    "const char*",
    [],
    "The message of the failure that is pending.",
    "Borrowed: the message belongs to the runtime and is read at once.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_region_enter",
    "void",
    [],
    "Begins a region: every block the program allocates until it leaves is taken from this thread's region cursor.",
    "A region exists so that a turn which builds something and drops it can take the same storage again on the next turn, rather than asking for memory that has to be faulted in afresh. The compiler emits this around a loop it proved every allocation of whose turns is dead by the end of the turn. Regions nest: a turn of one marked loop may call a function whose own turn is marked too, and only the outermost one rewinds, because a rewind inside the call would hand the outer turn's blocks out a second time while it is still reading them.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_region_leave",
    "void",
    [],
    "Ends the region begun by blaze_rt_region_enter.",
    "Nothing is freed: the storage goes back to being this thread's cursor, and the next region begins at its start again. A block allocated in a region is never referenced after the turn that made it — that is what the compiler proved before it emitted this — so there is nothing to hand back and nothing that still points at it. Leaving more often than entering ends the outermost region rather than underflowing, which is what the paths that leave a turn early make necessary.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_region_begin",
    "void",
    [],
    "Begins the region of one loop invocation at the current cursor.",
    "The compiler emits this once before a marked loop, rewinds it at the top of every turn, and ends it where the loop is left. Two calls of one helper each begin their own region, so the second call cannot rewind a block the first call returned and the caller still holds.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_region_rewind",
    "void",
    [],
    "Rewinds the open region to the cursor its invocation began at.",
    "Only the blocks this invocation allocated since it began are handed back: a block the caller held before the call lies before the base and is left alone.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_region_finish",
    "void",
    [],
    "Ends the region begun by blaze_rt_region_begin.",
    "Nothing is freed at the end: the blocks of the invocation are the caller's if the region was left without a return, and the next invocation begins at the cursor this one finished at.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_parallel_for",
    "void",
    [
      ["count", "size_t"],
      // A parameter that is a pointer to a function is declared without a name:
      // the header is written as `type name`, and such a name has to sit
      // inside the declarator rather than after it.
      ["", "void (*)(void*, size_t, size_t)"],
      ["frame", "void*"],
    ],
    "Runs `turn` over the counters [0, count) on a team of threads, one call per thread with the half-open range it answers.",
    "The range is split into as many parts as there are processors and each part is run exactly once, so a turn writes what no other turn writes. The calling thread runs the last part itself and joins the rest before returning, so everything the caller reads afterwards is written by then. A count too small to divide is run on the calling thread alone. The frame is handed to each turn as it is to the caller: it is the caller's own stack frame, and a turn reads the values it was built to read out of it and copies them into a frame of its own.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_reallocate",
    "void*",
    [
      ["pointer", "void*"],
      ["bytes", "size_t"],
    ],
    "Resizes a managed block, keeping its contents and its reference.",
    "Returns the managed pointer; a null pointer allocates. A block grown within the capacity it already has is returned as it stands, with no copy. A block that has to move is one the caller holds alone: every other holder of it is left pointing at the block the move released, so a shared block is refused by name in a guarded build.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_string_append",
    "const char*",
    [
      ["left", "const char*"],
      ["right", "const char*"],
    ],
    "Joins two strings into one managed string.",
    "A null side is the empty string. Returns a managed string the caller owns. The left string is reused in place when it is the only reference to it and has room, so appending in a loop is not quadratic.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_retain",
    "void*",
    [["pointer", "void*"]],
    "Adds a reference to a managed value.",
    "Returns the same pointer; every retain needs a matching release.",
    { tags: ["lifetime"] },
  ),
  entry(
    "blaze_rt_release",
    "void",
    [["pointer", "void*"]],
    "Drops one reference, freeing the value when the last one goes.",
    "A null pointer is ignored; releasing memory the runtime never returned is an error.",
    { tags: ["lifetime"] },
  ),
  entry(
    "blaze_rt_string_new",
    "const char*",
    [
      ["bytes", "const unsigned char*"],
      ["length", "size_t"],
    ],
    "Copies length bytes into a NUL terminated managed string.",
    "Returns a managed string the caller owns; the length excludes the terminator.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_string_length",
    "size_t",
    [["text", "const char*"]],
    "The length of a managed string, without its terminator.",
    "Borrowed: the string stays owned by whoever created it.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_text_length",
    "size_t",
    [["text", "const char*"]],
    "The length of any string, managed or written out as a literal.",
    "Borrowed. A managed string is measured from the header in front of it; a literal the compiler wrote out has no header and is measured by scanning it.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_string_clone",
    "const char*",
    [["text", "const char*"]],
    "Copies a managed string into a new one.",
    "Returns a managed string the caller owns.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_encode_uri_component",
    "const char*",
    [["text", "const char*"]],
    "Percent-encodes a text as a URI component.",
    "Returns a managed string holding the encoded text.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_text_compare",
    "int",
    [
      ["left", "const char*"],
      ["right", "const char*"],
    ],
    "Compares two texts by what they say.",
    "Answers a number below zero when the left text is the smaller one, zero when the two say the same thing and a number above zero when the left text is the larger one. A text that is nothing is the smaller of the two, so two texts that are nothing are the same thing.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_array_new",
    "void*",
    [
      ["count", "size_t"],
      ["elementSize", "size_t"],
    ],
    "Allocates a zeroed managed array of count elements.",
    "Returns a managed pointer the caller owns.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_array_view",
    "void*",
    [
      ["pointer", "void*"],
      ["bytes", "size_t"],
    ],
    "Registers an array view with its exact byte length for JSON serialization.",
    "Returns the same pointer without copying or taking ownership; the caller keeps the storage alive.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_array_resize",
    "void*",
    [
      ["pointer", "void*"],
      ["count", "size_t"],
      ["elementSize", "size_t"],
    ],
    "Resizes a managed array to count elements.",
    "Returns the managed pointer; a null pointer allocates.",
    { tags: ["memory"] },
  ),
  entry(
    "blaze_rt_object_new",
    "void*",
    [
      ["bytes", "size_t"],
      ["alignment", "size_t"],
    ],
    "Allocates a zeroed managed object of bytes, aligned to alignment.",
    "Returns a managed pointer the caller owns; alignment is a power of two, 0 means 16.",
    { tags: ["object", "memory"] },
  ),
  entry(
    "blaze_rt_object_size",
    "size_t",
    [["pointer", "void*"]],
    "The usable size of a managed value, excluding its header.",
    "Borrowed.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_object_describe",
    "void",
    [
      ["object", "void*"],
      ["descriptor", "const char*"],
    ],
    "Names the layout a managed object was laid out with.",
    "The descriptor is each field's name, the offset it sits at and the type it holds, each NUL separated, ending in an empty name. The object carries it for the field-presence question and for the JSON of a value a function cannot name.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_named_layout_register",
    "void",
    [
      ["name", "const char*"],
      ["descriptor", "const char*"],
    ],
    "Registers the layout descriptor of a named record type.",
    "A nested record converted from a dynamic object finds the layout its field type names here.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_named_layout_descriptor",
    "const char*",
    [["name", "const char*"]],
    "The layout descriptor registered for a named record type, or NULL.",
    "The name is the type as a field's `ref<...>` kind writes it.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_descriptor_size",
    "size_t",
    [["descriptor", "const char*"]],
    "The byte size of a layout descriptor.",
    "Includes the tail padding the C struct of the layout has.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_descriptor_alignment",
    "size_t",
    [["descriptor", "const char*"]],
    "The alignment a layout descriptor requires.",
    "The largest alignment of the fields it names.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_number_of_ref",
    "double",
    [["ref", "BlazeValue"]],
    "Reads a named reference as the number its pointer is.",
    "A record the source views as a dictionary is the same pointer, carried as the number the runtime's dictionaries use.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_object_set_from_handle",
    "double",
    [
      ["object", "double"],
      ["field", "const char*"],
      ["value", "double"],
    ],
    "Writes one field of a record by name through the layout the record carries.",
    "Returns the record. A field the record was not laid out with is not written.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_object_get_from_handle",
    "double",
    [
      ["object", "double"],
      ["field", "const char*"],
    ],
    "Reads one field of a record by name through the layout the record carries.",
    "Returns the field as a managed handle; an object without the field answers the null handle.",
    { tags: ["object"] },
  ),
  entry(
    "blaze_rt_object_has_field",
    "double",
    [
      ["object", "const void*"],
      ["field", "const char*"],
    ],
    "Asks whether a managed object was laid out with a field of this name.",
    "Returns 1 or 0. An object that was never described, and a value that is not a managed pointer, answer 0.",
    { tags: ["object"] },
  ),

  entry(
    "blaze_rt_arguments_set",
    "void",
    [
      ["values", "const double*"],
      ["count", "size_t"],
    ],
    "Gives the runtime the arguments the program was given, as numbers.",
    "The host calls this once, before the program runs, and it reads each argument the way the source reads it: an argument that is not a number is NaN.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_argv_count",
    "size_t",
    [],
    "The length of process.argv: the program, the file it runs, and the arguments.",
    "Two more than the number of arguments the program was given.",
    { tags: ["arguments"] },
  ),
  entry(
    "blaze_rt_argv",
    "double",
    [["index", "size_t"]],
    "The argument at an index of process.argv, or NaN when there is no such argument.",
    "A number: index 0 and 1 are where the program runs and the file it runs, so index 2 is the first argument; an argument that is missing, or that the host read as not a number, is NaN.",
    { tags: ["arguments"] },
  ),
  entry(
    "blaze_rt_host_arguments_set",
    "void",
    [
      ["values", "const char*"],
      ["count", "size_t"],
    ],
    "Gives the runtime the argument texts the program was given.",
    "The host calls this once, before the program runs. The values are the host's own array of terminated texts, one per argument the program was given.",
    { tags: ["arguments", "host"] },
  ),
  entry(
    "blaze_rt_host_argument_count",
    "size_t",
    [],
    "How many argument texts the program was given.",
    "The count the host set; zero when it set none.",
    { tags: ["arguments", "host"] },
  ),
  entry(
    "blaze_rt_host_argument",
    "const char*",
    [["index", "size_t"]],
    "The argument text at an index.",
    "A managed string; a text that is not there reads as the empty string.",
    { tags: ["arguments", "host"] },
  ),
  entry(
    "blaze_rt_print_text",
    "void",
    [["text", "const char*"]],
    "Writes text to the output, as it is given.",
    "A null pointer writes nothing.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_print_error_text",
    "void",
    [["text", "const char*"]],
    "Writes text to the error stream, as it is given.",
    "A null pointer writes nothing. This is the stream the runtime reports its own failures on, and it is not buffered with the output: a program that prints a line and then fails has the line it printed and the failure apart.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_print_text_n",
    "void",
    [
      ["text", "const char*"],
      ["length", "size_t"],
    ],
    "Writes the bytes of text to the output, of which there are length.",
    "A null pointer writes nothing, whatever the length says. Bytes of text that are not terminated by a zero are written, which is the whole point: a compiler that laid the text out knows how long it is, and the count is what it knows it by.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_set_text_style",
    "void",
    [["style", "int"]],
    "Sets the style a value is written as text in.",
    "The style is set once, when the program starts, and every value the runtime writes as text is written in it: the way the language writes a number, and whether a whole number carries the marker that says which of the two kinds it is.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_rt_print_number",
    "void",
    [["value", "double"]],
    "Writes a number to the output as the shortest text that reads back as it.",
    "Writes no newline: the program decides where a line ends. A negative zero keeps its sign here, which is how the host a program was written for prints it and not how the language writes one.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_print_whole",
    "void",
    [
      ["value", "long long"],
      ["bigint", "int"],
    ],
    "Writes a whole number to the output as its own digits.",
    "A double holds every whole number only up to 2^53, so a larger one is written from the integer itself rather than through the formatter the floating numbers use. The n of a bigint is written after the digits when the value is one.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_format_number",
    "size_t",
    [
      ["value", "double"],
      ["buffer", "unsigned char*"],
      ["size", "size_t"],
    ],
    "Writes the text of a number into a buffer, NUL terminated.",
    "Writes into the caller's buffer and returns the number of bytes written, which is never more than size - 1, and 0 when size is 0. This is the text an interpolation reads a number as, and a zero of either sign is written as 0: only printing keeps the sign of a negative zero.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_format_number_fixed",
    "size_t",
    [
      ["value", "double"],
      ["digits", "int"],
      ["buffer", "unsigned char*"],
      ["size", "size_t"],
    ],
    "Writes a number as text at a fixed number of digits after the point.",
    "What x.toFixed(d) writes: the same digits every time, rounded at the last of them, and never the exponent form the shortest writing falls back on. A value that is not finite, and one of a million million million and over, is written as the language writes it rather than at the digits asked for.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_format_number_precision",
    "size_t",
    [
      ["value", "double"],
      ["digits", "int"],
      ["buffer", "unsigned char*"],
      ["size", "size_t"],
    ],
    "Writes a number as text at a number of significant digits.",
    "What x.toPrecision(p) writes: p significant digits, in full where the decimal exponent is from -6 up to p - 1 and in exponential form outside that range. A value that is not finite is written as the language writes it.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_print_newline",
    "void",
    [],
    "Ends a line of output.",
    "Writes one newline.",
    { tags: ["output"] },
  ),
  entry(
    "blaze_rt_raise",
    "void",
    [["message", "const char*"]],
    "Reports a runtime error to the host and stops the function.",
    "Never returns. The message is kept for blaze_rt_last_error.",
    { noreturn: true, tags: ["error"] },
  ),
  entry(
    "blaze_rt_last_error",
    "const char*",
    [],
    "The message of the last blaze_rt_raise, or an empty string.",
    "Borrowed: valid until the next raise.",
    { tags: ["error"] },
  ),
  entry(
    "blaze_promise_new",
    "BlazeValue",
    [],
    "Creates a promise handle.",
    "Owned by the caller until completed.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolve",
    "void",
    [
      ["promise", "BlazeValue"],
      ["value", "double"],
    ],
    "Resolves a promise with a number.",
    "The promise handle remains valid.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolve_text",
    "void",
    [
      ["promise", "BlazeValue"],
      ["value", "const char*"],
    ],
    "Resolves a promise with a string.",
    "The promise handle remains valid.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolve_null",
    "void",
    [["promise", "BlazeValue"]],
    "Resolves a promise with nothing.",
    "The promise handle remains valid.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolve_value",
    "void",
    [
      ["promise", "BlazeValue"],
      ["value", "double"],
    ],
    "Resolves a promise with a dynamic value.",
    "The promise handle remains valid.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_reject",
    "void",
    [
      ["promise", "BlazeValue"],
      ["message", "const char*"],
    ],
    "Rejects a promise with a message.",
    "The promise handle remains valid.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_await",
    "double",
    [["promise", "BlazeValue"]],
    "Reads the number a promise carries.",
    "A rejected promise leaves the failure pending, and answers 0.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_await_text",
    "const char*",
    [["promise", "BlazeValue"]],
    "Reads the string a promise carries.",
    "A rejected promise leaves the failure pending, and answers the empty text.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_await_value",
    "BlazeValue",
    [["promise", "BlazeValue"]],
    "Reads the dynamic value a promise carries.",
    "A rejected promise leaves the failure pending, and answers nothing as a dynamic value.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_await_nothing",
    "void",
    [["promise", "BlazeValue"]],
    "Reads a promise that carries nothing.",
    "A rejected promise leaves the failure pending.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolved_number",
    "BlazeValue",
    [["value", "double"]],
    "Answers a settled promise carrying a number.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolved_text",
    "BlazeValue",
    [["value", "const char*"]],
    "Answers a settled promise carrying a string.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolved_null",
    "BlazeValue",
    [],
    "Answers a settled promise carrying nothing.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_resolved_value",
    "BlazeValue",
    [["value", "double"]],
    "Answers a settled promise carrying a dynamic value.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_rejected",
    "BlazeValue",
    [["message", "const char*"]],
    "Answers a promise that has already failed.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_settled_number",
    "BlazeValue",
    [["value", "double"]],
    "Answers a settled promise carrying a number, or a failed one when the body left a failure pending.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_settled_text",
    "BlazeValue",
    [["value", "const char*"]],
    "Answers a settled promise carrying a string, or a failed one when the body left a failure pending.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_settled_null",
    "BlazeValue",
    [],
    "Answers a settled promise carrying nothing, or a failed one when the body left a failure pending.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry(
    "blaze_promise_settled_value",
    "BlazeValue",
    [["value", "double"]],
    "Answers a settled promise carrying a dynamic value, or a failed one when the body left a failure pending.",
    "Owned by the caller.",
    { tags: ["host"] },
  ),
  entry("blaze_promise_failed", "int", [["promise", "BlazeValue"]], "Is 1 when the promise failed.", "", { tags: ["host"] }),
  entry("blaze_promise_message", "const char*", [["promise", "BlazeValue"]], "The message a failed promise carries.", "Borrowed.", { tags: ["host"] }),
  entry("blaze_promise_set_current", "void", [["promise", "BlazeValue"]], "Sets the current promise.", "For resolve/reject lowering.", { tags: ["host"] }),
  entry("blaze_promise_clear_current", "void", [], "Clears the current promise.", "", { tags: ["host"] }),
  entry("blaze_promise_resolve_current", "void", [["value", "double"]], "Resolves the current promise with a number.", "", { tags: ["host"] }),
  entry("blaze_promise_resolve_current_text", "void", [["value", "const char*"]], "Resolves the current promise with a string.", "", { tags: ["host"] }),
  entry("blaze_promise_resolve_current_null", "void", [], "Resolves the current promise with nothing.", "", { tags: ["host"] }),
  entry("blaze_promise_resolve_current_value", "void", [["value", "double"]], "Resolves the current promise with a dynamic value.", "", { tags: ["host"] }),
  entry("blaze_promise_reject_current", "void", [["message", "const char*"]], "Rejects the current promise.", "", { tags: ["host"] }),
  entry(
    "blaze_rt_cwd",
    "const char*",
    [],
    "The directory the process runs in.",
    "Returns a managed string: the absolute path of the working directory.",
    { tags: ["host"] },
  ),
  
  entry("blaze_rt_date_iso", "const char*", [["milliseconds", "double"]], "Writes the ISO 8601 stamp of a date in UTC, to the millisecond.", "Returns a managed text; a date that is not a number is `Invalid Date`.", { tags: ["host"] }),
  
  entry(
    "blaze_rt_dir_list",
    "const char*",
    [["path", "const char*"]],
    "Lists the entries a directory holds, as JSON.",
    "Returns a managed string: an array of objects with the entry's name and its kind, sorted by name. An absent or unreadable directory is an empty array.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_exit_code",
    "double",
    [],
    "The status the process will leave with.",
    "Returns the code set by the last call, zero where none was set.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_file_append",
    "double",
    [["path", "const char*"], ["text", "const char*"]],
    "Appends text to a file.",
    "Returns the bytes appended, and zero where the file could not be opened.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_file_read_text",
    "const char*",
    [["path", "const char*"], ["mode", "const char*"]],
    "Reads a file as a text.",
    "Returns a managed string with the file's bytes; a file that is not there reads as the empty string.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_host_architecture",
    "const char*",
    [],
    "The architecture the process runs on.",
    "Returns a managed string: the architecture name the compiler spells, as x64 or arm64.",
    { tags: ["host"] },
  ),
  
  entry("blaze_rt_length", "double", [["value", "BlazeValue"]], "Reads how long a value is: the items of a dynamic array or object, the fields of a dictionary or record, or the characters of a text.", "Returns the count.", { tags: ["object"] }),
  
  entry(
    "blaze_rt_path_exists",
    "double",
    [["path", "const char*"]],
    "Asks whether a path names a file or a directory.",
    "Returns one where it does and zero where it does not.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_path_kind",
    "double",
    [["path", "const char*"]],
    "The kind of thing a path names.",
    "Returns zero for nothing, one for a file, two for a directory and three for anything else.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_path_remove",
    "double",
    [["path", "const char*"], ["recursive", "double"]],
    "Removes a file or directory.",
    "Returns one where the path is gone after the call, including a path that was not there, and zero where it could not be removed.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_path_rename",
    "double",
    [["from", "const char*"], ["to", "const char*"]],
    "Moves a file or directory to another path.",
    "Returns one where it moved and zero where it did not.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_process_run",
    "const char*",
    [["command", "const char*"], ["input", "const char*"], ["timeout_ms", "double"], ["cwd", "const char*"]],
    "Runs a command line through the host's shell.",
    "Returns a managed string: the JSON of the run, with its exit status, signal, whether it was stopped at its deadline, and the text it wrote to the output and error streams.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_read_line",
    "const char*",
    [],
    "Reads one line of the process's input.",
    "Returns a managed string: the line without its newline, and the empty string at the end of the input.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_set_exit_code",
    "double",
    [["code", "double"]],
    "Sets the status the process leaves with.",
    "Returns the code it set.",
    { tags: ["host"] },
  ),
  
  entry(
    "blaze_rt_stream_is_tty",
    "double",
    [["stream", "double"]],
    "Asks whether an output stream is a terminal.",
    "Returns one for the output stream or the error stream where it is a terminal, and zero where it is not.",
    { tags: ["host"] },
  ),
  

];

/**
 * The prototypes of the wide integer kernel.
 *
 * These are declared in the header for the same reason the runtime ABI is, and
 * are deliberately not part of it. `RUNTIME_ABI` is the boundary a host crosses
 * into the runtime — allocation, printing, arguments — and every entry in it is
 * implemented twice, once in C and once in the Nim adapter, so that a program
 * runs the same on either host. The wide kernel is not a service a host calls:
 * it is arithmetic that generated code itself calls, and only the C runtime
 * defines it. Putting it in the ABI would oblige the Nim adapter to restate
 * every carry and borrow, which is the one place two answers to the same
 * arithmetic could quietly disagree.
 */
const U256_DECLARATIONS: readonly string[] = [
  "void blaze_rt_u256_add(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_sub(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_mul(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_mul_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod)",
  "void blaze_rt_u256_add_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod)",
  "void blaze_rt_u256_sub_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod)",
  "void blaze_rt_u256_mul_mod_special(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, uint64_t c)",
  "void blaze_rt_u256_add_mod_special(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, uint64_t c)",
  "void blaze_rt_u256_sub_mod_special(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, uint64_t c)",
  "void blaze_rt_u256_div(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_invert_mod(blaze_u256* out, const blaze_u256* value, const blaze_u256* mod)",
  "void blaze_rt_u256_redc(blaze_u256* out, const blaze_u256* T_hi, const blaze_u256* T_lo, const blaze_u256* mod, uint64_t pinv)",
  "void blaze_rt_u256_and(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_or(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_xor(blaze_u256* out, const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_not(blaze_u256* out, const blaze_u256* value)",
  "void blaze_rt_u256_shl(blaze_u256* out, const blaze_u256* value, unsigned count)",
  "void blaze_rt_u256_shr(blaze_u256* out, const blaze_u256* value, unsigned count)",
  "int blaze_rt_u256_less(const blaze_u256* left, const blaze_u256* right)",
  "int blaze_rt_u256_equal(const blaze_u256* left, const blaze_u256* right)",
  "void blaze_rt_u256_from_u64(blaze_u256* out, uint64_t value)",
  "void blaze_rt_u256_from_u64x2(blaze_u256* out, uint64_t low, uint64_t high)",
  "void blaze_rt_u256_from_u64x4(blaze_u256* out, uint64_t l0, uint64_t l1, uint64_t l2, uint64_t l3)",
  "void blaze_rt_u256_add_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod)",
  "void blaze_rt_u256_sub_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod)",
  "void blaze_rt_u256_mul_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod)",
  "uint64_t blaze_rt_u256_to_u64(const blaze_u256* value)",
  "double blaze_rt_u256_to_double(const blaze_u256* value)",
  "size_t blaze_rt_u256_format(const blaze_u256* value, unsigned base, unsigned char* buffer, size_t size)",
  "int blaze_rt_u256_parse(blaze_u256* out, const char* text, size_t length)",
  "void blaze_rt_print_u256(const blaze_u256* value)",
  "void blaze_rt_print_u256_hex(const blaze_u256* value)",
  "double blaze_rt_box_u256(const blaze_u256* value)",
];

/* The prototypes of the signed wide integer kernel. A blaze_i256 holds the
   same four limbs as a blaze_u256, but the top limb's high bit is the sign, so
   shift-right, comparison, division and remainder are answered as signed while
   addition, subtraction, multiplication and the bitwise operations share the
   two's complement bit patterns of the unsigned form. */
const I256_DECLARATIONS: readonly string[] = [
  "void blaze_rt_i256_add(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_sub(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_mul(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_div(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_mod(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_and(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_or(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_xor(blaze_i256* out, const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_not(blaze_i256* out, const blaze_i256* value)",
  "void blaze_rt_i256_shl(blaze_i256* out, const blaze_i256* value, unsigned count)",
  "void blaze_rt_i256_shr(blaze_i256* out, const blaze_i256* value, unsigned count)",
  "int blaze_rt_i256_less(const blaze_i256* left, const blaze_i256* right)",
  "int blaze_rt_i256_equal(const blaze_i256* left, const blaze_i256* right)",
  "void blaze_rt_i256_from_i64(blaze_i256* out, int64_t value)",
  "int64_t blaze_rt_i256_to_i64(const blaze_i256* value)",
  "double blaze_rt_i256_to_double(const blaze_i256* value)",
  "size_t blaze_rt_i256_format(const blaze_i256* value, unsigned base, unsigned char* buffer, size_t size)",
  "size_t blaze_rt_format_i256_radix(const blaze_i256* value, unsigned base, unsigned char* buffer, size_t size)",
  "int blaze_rt_i256_parse(blaze_i256* out, const char* text, size_t length)",
  "void blaze_rt_print_i256(const blaze_i256* value)",
  "void blaze_rt_print_i256_hex(const blaze_i256* value)",
  "double blaze_rt_box_i256(const blaze_i256* value)",
];

/**
 * The prototypes of the text helpers. Like the wide kernel, they are not
 * services a host calls: they are operations over the texts the runtime
 * itself lays out, so only the C runtime defines them and a program reaches
 * for them where the source reads a text apart.
 */
const TEXT_DECLARATIONS: readonly string[] = [
  "double blaze_rt_parse_int(const char* text, double radix)",
  "const char* blaze_rt_from_code_point(double value)",
  "double blaze_rt_text_code_point_at(const char* text, double at)",
  "const unsigned char* blaze_rt_text_bytes(const char* text)",
  "double blaze_rt_view_load_float(const unsigned char* block, double at, double width)",
  "void blaze_rt_view_store_float(unsigned char* block, double at, double value, double width)",
  "long long blaze_rt_text_index_of(const char* text, const char* needle)",
  "const char* blaze_rt_text_slice(const char* text, long long start, long long stop)",
  "const char* blaze_rt_text_trim(const char* text)",
  "const char* blaze_rt_text_trim_start(const char* text)",
  "const char* blaze_rt_text_trim_end(const char* text)",
  "const char* blaze_rt_text_lower(const char* text)",
  "const char* blaze_rt_text_upper(const char* text)",
  "double blaze_rt_regex_test(const char* pattern, const char* flags, const char* text)",
  "double blaze_rt_regex_search(const char* pattern, const char* flags, const char* text)",
  "char** blaze_rt_regex_exec(const char* pattern, const char* flags, const char* text)",
  "char** blaze_rt_regex_match(const char* pattern, const char* flags, const char* text)",
  "char*** blaze_rt_regex_match_all(const char* pattern, const char* flags, const char* text)",
  "const char* blaze_rt_regex_replace(const char* pattern, const char* flags, const char* text, const char* replacement)",
  "char** blaze_rt_regex_split(const char* pattern, const char* flags, const char* text)",
];

/**
 * The number-writing helpers the compiler's own lowerings call. They stand
 * beside the ABI the way the wide kernel does: a number written at a radix the
 * source names is the compiler's rule rather than a host service.
 */
const NUMBER_DECLARATIONS: readonly string[] = [
  "size_t blaze_rt_format_number_radix(double value, unsigned base, unsigned char* buffer, size_t size)",
];

/**
 * The wide integer symbols, which generated code may reference alongside the
 * runtime ABI. Kept apart from `RUNTIME_SYMBOLS` because they are the compiler's
 * own arithmetic rather than a service the host provides; see
 * `U256_DECLARATIONS` for why the two are not one list.
 */
export const WIDE_SYMBOLS: Record<string, true> = Object.fromEntries(
  [...U256_DECLARATIONS, ...I256_DECLARATIONS].map((declaration) => [
    declaration.slice(declaration.indexOf("blaze_rt_"), declaration.indexOf("(")),
    true as const,
  ]),
);

/** The text-helper symbols, which stand beside the runtime ABI the way the
 *  wide kernel does: the compiler's own answer over the runtime's own texts. */
export const TEXT_SYMBOLS: Record<string, true> = Object.fromEntries(
  [...TEXT_DECLARATIONS, ...NUMBER_DECLARATIONS].map((declaration) => [
    declaration.slice(declaration.indexOf("blaze_rt_"), declaration.indexOf("(")),
    true as const,
  ]),
);

/** Symbols generated code may reference. Nothing else resolves at link time. */
function runtimeSymbolTable(): Record<string, true> {
  const symbols: Record<string, true> = {};
  for (const item of RUNTIME_ABI) symbols[String(fieldOf(item, "symbol"))] = true;
  // A lowering that carries a value as a double calls the handle-taking form
  // of a tagged service. Those forms are the compiler's own bridge over the
  // runtime, not ABI entries a host adapter implements, but generated code may
  // still name them and the validator has to know they resolve at link time.
  for (const name of HANDLE_WRAPPER_SYMBOLS) symbols[name] = true;
  return symbols;
}

export const HANDLE_WRAPPER_SYMBOLS: readonly string[] = [
  "blaze_pointer_of_handle",
  "blaze_rt_array_get_from_handle",
  "blaze_rt_array_length_from_handle",
  "blaze_rt_array_push_from_handle",
  "blaze_rt_array_set_from_handle",
  "blaze_rt_clone_from_handle",
  "blaze_rt_dict_delete_from_handle",
  "blaze_rt_dict_delete_numkey_from_handle",
  "blaze_rt_dict_delete_refkey_from_handle",
  "blaze_rt_dict_get_from_handle",
  "blaze_rt_dict_get_numkey_from_handle",
  "blaze_rt_dict_get_numkey_ref_from_handle",
  "blaze_rt_dict_get_numkey_text_from_handle",
  "blaze_rt_dict_get_ref_from_handle",
  "blaze_rt_dict_get_refkey_from_handle",
  "blaze_rt_dict_get_refkey_ref_from_handle",
  "blaze_rt_dict_get_refkey_text_from_handle",
  "blaze_rt_dict_get_text_from_handle",
  "blaze_rt_dict_has_from_handle",
  "blaze_rt_dict_has_numkey_from_handle",
  "blaze_rt_dict_has_refkey_from_handle",
  "blaze_rt_dict_key_at_from_handle",
  "blaze_rt_dict_key_num_at_from_handle",
  "blaze_rt_dict_key_ref_at_from_handle",
  "blaze_rt_dict_len_from_handle",
  "blaze_rt_dict_set_from_handle",
  "blaze_rt_dict_set_numkey_from_handle",
  "blaze_rt_dict_set_numkey_ref_from_handle",
  "blaze_rt_dict_set_numkey_text_from_handle",
  "blaze_rt_dict_set_ref_from_handle",
  "blaze_rt_dict_set_refkey_from_handle",
  "blaze_rt_dict_set_refkey_ref_from_handle",
  "blaze_rt_dict_set_refkey_text_from_handle",
  "blaze_rt_dict_set_text_from_handle",
  "blaze_rt_dict_value_at_from_handle",
  "blaze_rt_dict_value_at_ref_from_handle",
  "blaze_rt_dict_value_at_text_from_handle",
  "blaze_rt_dict_values_from_handle",
  "blaze_rt_is_array_from_handle",
  "blaze_rt_json_parse_from_handle",
  "blaze_rt_json_parse_handle",
  "blaze_rt_json_stringify_value_from_handle",
  "blaze_rt_length_from_handle",
  "blaze_rt_object_copy_from_handle",
  "blaze_rt_object_set_list_from_handle",
  "blaze_rt_object_set_number_from_handle",
  "blaze_rt_object_set_ref_from_handle",
  "blaze_rt_object_set_ref_from_handles",
  "blaze_rt_object_set_text_from_handle",
  "blaze_rt_object_set_dynamic_from_handle",
  "blaze_rt_to_text_from_handle",
  "blaze_rt_type_of_from_handle",
  "blaze_rt_object_has_field_from_handle",
  "blaze_rt_pointer_or_handle",
  "blaze_rt_handle_of_pointer",
  "blaze_rt_state_get_handle",
  "blaze_rt_state_set_handle",
  "blaze_rt_sha256_digest_handle",
  "blaze_rt_sha256_digest_text",
  "blaze_rt_sha256_create_handle",
  "blaze_rt_sha256_update_handle",
  "blaze_rt_box_u256_text",
  "blaze_rt_box_i256_text",
  "blaze_rt_unbox_u256_text",
  "blaze_rt_unbox_i256_text",
];
export const RUNTIME_SYMBOLS: Record<string, true> = runtimeSymbolTable();

/**
 * Every entry point by name, in ABI order. A host that links a candidate
 * object against a runtime names all of them, so the linker keeps the ones
 * only the candidate calls.
 */
function runtimeAnchorNames(): string[] {
  const names: string[] = [];
  for (const item of RUNTIME_ABI) names[names.length] = String(fieldOf(item, "symbol"));
  return names;
}
export const RUNTIME_ANCHOR: readonly string[] = runtimeAnchorNames();

const HEADER_PREAMBLE = `#ifndef BLAZE_RT_H
#define BLAZE_RT_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

/*
 * The managed object representation. Every value the runtime returns starts
 * with this header, so a host can retain, release and measure a value it did
 * not allocate. The payload starts ${48} bytes later and keeps the alignment
 * the allocation asked for.
 */
typedef struct blaze_rt_header {
  uint64_t magic;       /* BLAZE_RT_MAGIC while the value is live */
  void* base;           /* the address the host allocator returned */
  uint64_t length;      /* usable payload bytes */
  uint64_t alignment;   /* payload alignment, a power of two */
  uint64_t references;  /* live references, at least one */
  uint64_t capacity;    /* payload bytes the block can hold, at least length */
  /* The layout an object was laid out with: for each field its name, the
     offset it sits at and the type it holds, each NUL separated, ending in an
     empty name. The names say a field is there; the offset and the type say
     where it is and what it holds, which is what the JSON of a value a function
     cannot name is written from. NULL for a block that is not an object. */
  const char* descriptor;
  /* Padding that keeps the header a multiple of the default alignment, so the
     payload of a block out of the slab is aligned without a gap. */
  uint64_t reserved;
} blaze_rt_header;

#define BLAZE_RT_MAGIC 0x424C415A45525400ULL
#define BLAZE_RT_HEADER_SIZE 64u
#define BLAZE_RT_DEFAULT_ALIGNMENT ${DEFAULT_ALIGNMENT}u
/* The largest a request may be, so a product of a count and an element size
   that would wrap is refused rather than answered with a smaller block. */
#define BLAZE_RT_MAX_ALLOCATION (1ULL << 40)

${valueAbiCDeclaration()}

/*
 * The canonical representation of a fixed-width wide integer.
 *
 * A wide number is held as an array of 64 bit limbs, least significant first,
 * and that array is the whole ABI: every backend lays a value out in memory in
 * this order, passes it to the runtime as a pointer to it, and reads it back
 * the same way. Least-significant-first is chosen because it is the order the
 * arithmetic walks the value in — a carry or a borrow propagates from limb 0
 * upward — and because it is the order the bytes are in on every target this
 * compiler emits for, so no backend has to reverse one.
 *
 * The limbs are unsigned whatever the width of the number is. A u256 is
 * unsigned, and a further width added beside it is unsigned for the same
 * reason: a wide number is a fixed-size bag of bits whose arithmetic is defined
 * modulo 2^(64*limbs), and a signed wide number would have to be answered from
 * the sign of the top limb on every operation, which is a rule each backend
 * would then have to implement its own way.
 */
typedef struct blaze_u256 {
  uint64_t limbs[4];
} blaze_u256;

/* The number of bytes a u256 occupies, for a backend laying a frame out. */
#define BLAZE_U256_BYTES 32u

typedef struct blaze_i256 {
  /* The same four limbs as a blaze_u256; the high bit of the top limb is the
     sign, so a negative value is held in two's complement and the sign is read
     from limb 3 rather than stored beside it. */
  uint64_t limbs[4];
} blaze_i256;

/* The number of bytes an i256 occupies, for a backend laying a frame out. */
#define BLAZE_I256_BYTES 32u

`;

const HEADER_EPILOGUE = `
extern BlazeValue blaze_current_promise;
double blaze_rt_pointer_or_handle(double handle);
double blaze_rt_handle_of_pointer(void* pointer);
const char* blaze_rt_to_text_or_absent(double handle);
const char* blaze_rt_text_of_word(double word);
const char* blaze_rt_string_of_word(double word);
double blaze_rt_truth(double word);
const char* blaze_rt_record_descriptor(double handle);
double blaze_rt_dynamic_get_ref(double base, double key);
double blaze_rt_object_has_field_from_handle(double object, const char* field);
double blaze_rt_object_set_dynamic_from_handle(double handle, const char* field, double value);
double blaze_rt_state_get_handle(const char* key);
double blaze_rt_state_set_handle(const char* key, double value);
double blaze_rt_sha256_digest_handle(double hasher);
const char* blaze_rt_sha256_digest_text(double hasher);
double blaze_rt_sha256_create_handle(void);
double blaze_rt_sha256_update_handle(double hasher, const char* text);
double blaze_rt_box_u256_text(const blaze_u256* value);
double blaze_rt_box_i256_text(const blaze_i256* value);
double blaze_rt_box_u256(const blaze_u256* value);
double blaze_rt_box_i256(const blaze_i256* value);
void blaze_rt_unbox_u256_text(double handle, blaze_u256* out);
void blaze_rt_unbox_i256_text(double handle, blaze_i256* out);
#endif
`;

/** The C header a C candidate includes and the harness compiles against. */
export function runtimeHeaderSource(): string {
  const lines: string[] = [];
  for (const item of RUNTIME_ABI) {
    const suffix = fieldOf(item, "noreturn") === true ? " /* never returns */" : "";
    const ret = String(fieldOf(item, "returns"));
    const params = fieldOf(item, "params") as readonly (readonly [string, string])[];
    const written: string[] = [];
    for (const param of params) written[written.length] = `${String(param[1])} ${String(param[0])}`;
    lines[lines.length] = `${ret === "void" ? "void" : ret} ${String(fieldOf(item, "symbol"))}(${written.length === 0 ? "void" : written.join(", ")})${suffix};`;
  }
  const declarations = lines.join("\n");
  return `${HEADER_PREAMBLE}\n${declarations}\n\n${[...U256_DECLARATIONS, ...I256_DECLARATIONS, ...TEXT_DECLARATIONS, ...NUMBER_DECLARATIONS].map((declaration) => `${declaration};`).join("\n")}\n${HEADER_EPILOGUE}`;
}

/**
 * The arithmetic of a fixed-width wide integer, in one place.
 *
 * Every backend lowers a wide operation to a call into this kernel rather than
 * to instructions of its own, and that is what makes the semantics one answer
 * on every target: carry propagation, borrow propagation, the truncation of a
 * shift and the order limbs are compared in are the parts of a wide operation
 * a backend gets subtly wrong, and there is one copy of them here rather than
 * three. It is also what makes a further width cheap — `u128` is this source
 * with two limbs and `u512` with eight — because the backends hold no
 * per-operation code to extend: they only lay a value out and call in here.
 *
 * Values are in and out by pointer. A 32 byte struct is past the width a target
 * passes in registers, so passing by value would give each target its own
 * calling convention and an ABI that no longer matched the memory layout the
 * backends already use. A pointer is one argument everywhere, and the caller
 * already holds the value in memory because a wide number is never in a
 * register.
 *
 * Every operation is modulo 2^256 by definition of the type. An overflow is
 * therefore not a condition to report but the answer the source asked for,
 * which is why the carry out of the top limb is computed and dropped rather
 * than checked: there is nothing for it to be other than a discarded value.
 *
 * `out` may alias either operand. Addition and the logical operations read each
 * limb before writing it, so they are safe under aliasing; the shifts read the
 * whole value before writing any limb, so they are too.
 */
export const U256_KERNEL = `
/* The zero every operation starts from and the value an underflow produces. */
static blaze_u256 blaze_u256_zero(void) {
  blaze_u256 out;
  out.limbs[0] = 0; out.limbs[1] = 0; out.limbs[2] = 0; out.limbs[3] = 0;
  return out;
}

static blaze_u256 blaze_u256_of_u64(uint64_t value) {
  blaze_u256 out = blaze_u256_zero();
  out.limbs[0] = value;
  return out;
}

/* The carry is a full 128 bits so the sum of two limbs and a carry cannot
   overflow before the carry out of it is extracted. A 64 bit accumulator would
   lose the bit that belongs to the next limb up. */
void blaze_rt_u256_add(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  unsigned __int128 carry = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 sum = (unsigned __int128)left->limbs[i] + right->limbs[i] + carry;
    out->limbs[i] = (uint64_t)sum;
    carry = sum >> 64;
  }
}

/* The borrow is extracted from the top of the wide difference: a subtraction
   that underflowed a limb is a 128 bit value near 2^128, so its high half is 1
   exactly when the limb borrowed. Folding the borrow in as a full-width
   subtraction is what makes \`0 - 1\` the largest value rather than a value
   tested for after the fact. */
void blaze_rt_u256_sub(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  unsigned __int128 borrow = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 difference =
      (unsigned __int128)left->limbs[i] - right->limbs[i] - borrow;
    out->limbs[i] = (uint64_t)difference;
    borrow = (difference >> 64) & 1u;
  }
}

/* Schoolbook multiplication over the limbs. Every partial product is a 64x64
   product accumulated in 128 bits, so the carry out of one column of the
   product is added to the next rather than lost, and the columns above the top
   limb are dropped: they are the bits above 2^256, which is where the type
   ends. */
void blaze_rt_u256_mul(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  blaze_u256 accumulator = blaze_u256_zero();
  for (unsigned i = 0; i < 4; i += 1) {
    unsigned __int128 carry = 0;
    for (unsigned j = 0; i + j < 4; j += 1) {
      const unsigned __int128 product =
        (unsigned __int128)left->limbs[i] * right->limbs[j] + accumulator.limbs[i + j] + carry;
      accumulator.limbs[i + j] = (uint64_t)product;
      carry = product >> 64;
    }
  }
  *out = accumulator;
}

/* The full 512 bit product of two 256 bit values, in eight limbs, low first.
   The columns above the top limb are kept rather than dropped: a modular
   multiply reduces them instead of discarding them. */
static void blaze_u256_product(uint64_t prod[8], const blaze_u256* left, const blaze_u256* right) {
  for (unsigned i = 0; i < 8; i += 1) prod[i] = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    unsigned __int128 carry = 0;
    for (unsigned j = 0; j < 4; j += 1) {
      const unsigned __int128 product =
        (unsigned __int128)left->limbs[i] * right->limbs[j] + prod[i + j] + carry;
      prod[i + j] = (uint64_t)product;
      carry = product >> 64;
    }
    prod[i + 4] = (uint64_t)carry;
  }
}

/* The modulus a special prime names: 2^256 - c. A special prime is above
   2^255, which is the same thing as c being below 2^255. */
static void blaze_u256_mod_of_c(blaze_u256* mod, uint64_t c) {
  mod->limbs[0] = (uint64_t)0u - c;
  mod->limbs[1] = 0xffffffffffffffffu;
  mod->limbs[2] = 0xffffffffffffffffu;
  mod->limbs[3] = 0xffffffffffffffffu;
}

/* For a modulus of the form 2^256 - c with c < 2^64 (e.g. secp256k1's
   P = 2^256 - 2^32 - 977), 2^256 ≡ c (mod mod). A 512-bit value
   high * 2^256 + low therefore reduces to (high * c + low) mod mod.
   Since c is a single limb, high * c is just four limb-multiplies, and the
   result is at most five limbs (~320 bits). Folding the top limb down
   (top * 2^256 ≡ top * c) terminates in at most three iterations, then one
   final conditional subtraction of mod. This replaces 512 bit-by-bit shift
   and compare iterations with a handful of limb operations. */
static __attribute__((always_inline)) inline void mul_mod_special(blaze_u256* out, const uint64_t prod[8], const blaze_u256* mod, uint64_t c) {
  uint64_t t[5] = {0, 0, 0, 0, 0};
  /* t = high * c, schoolbook with c as a single limb. */
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 product =
      (unsigned __int128)prod[4 + i] * c + t[i];
    t[i] = (uint64_t)product;
    t[i + 1] = (uint64_t)(product >> 64);
  }
  /* t += low. */
  unsigned __int128 carry = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 sum =
      (unsigned __int128)t[i] + prod[i] + carry;
    t[i] = (uint64_t)sum;
    carry = sum >> 64;
  }
  t[4] += (uint64_t)carry;
  /* Fold t[4] * 2^256 down as t[4] * c, repeating until t[4] is zero.
     Bounded at 8 iterations for safety. */
  for (unsigned round = 0; round < 8 && t[4] != 0; round += 1) {
    const unsigned __int128 product =
      (unsigned __int128)t[4] * c;
    const uint64_t tc_lo = (uint64_t)product;
    const uint64_t tc_hi = (uint64_t)(product >> 64);
    unsigned __int128 cy = 0;
    for (unsigned i = 0; i < 2; i += 1) {
      const unsigned __int128 sum =
        (unsigned __int128)t[i] + (i == 0 ? tc_lo : tc_hi) + cy;
      t[i] = (uint64_t)sum;
      cy = sum >> 64;
    }
    for (unsigned i = 2; i < 4 && cy != 0; i += 1) {
      const unsigned __int128 sum =
        (unsigned __int128)t[i] + cy;
      t[i] = (uint64_t)sum;
      cy = sum >> 64;
    }
    t[4] = (uint64_t)cy;
  }
  /* t[0..3] is now the residue, possibly >= mod. One conditional subtraction. */
  blaze_u256 result;
  for (unsigned i = 0; i < 4; i += 1) result.limbs[i] = t[i];
  if (!blaze_rt_u256_less(&result, mod)) {
    blaze_rt_u256_sub(&result, &result, mod);
  }
  *out = result;
}

/* Modular multiplication: computes (left * right) mod mod. The full 512 bit
   product is accumulated in eight limbs. For moduli of the form 2^256 - c
   with c < 2^64 (top bit of mod set, and c = ~mod + 1 fits in one limb) a
   fast special-prime reduction is used; otherwise the general bit-by-bit
   reduction applies. Both are sound for any modulus below 2^256. */
void blaze_rt_u256_mul_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod) {
  uint64_t prod[8];
  blaze_u256_product(prod, left, right);
  /* Fast path for special primes: mod > 2^255 and c = 2^256 - mod < 2^64. */
  if ((mod->limbs[3] >> 63) != 0) {
    /* c = 2^256 - mod = ~mod + 1 (two's complement). */
    uint64_t c_limbs[4];
    for (unsigned i = 0; i < 4; i += 1) c_limbs[i] = ~mod->limbs[i];
    unsigned __int128 cc = 1;
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 s =
        (unsigned __int128)c_limbs[i] + cc;
      c_limbs[i] = (uint64_t)s;
      cc = s >> 64;
    }
    /* c fits in one limb? */
    if (c_limbs[1] == 0 && c_limbs[2] == 0 && c_limbs[3] == 0) {
      mul_mod_special(out, prod, mod, c_limbs[0]);
      return;
    }
  }
  /* General reduction: all 512 bits, most significant bit first. */
  blaze_u256 result = blaze_u256_zero();
  /* Reduce all 512 bits, most significant bit first, so each shift doubles the
     running value and the bit that comes in decides whether one is added.
     Starting from zero and processing every limb (high to low) computes
     (low_256 + high_256 * 2^256) mod mod, which is the product modulo mod. */
  for (unsigned i = 8; i-- > 0;) {
    for (unsigned bit = 64; bit-- > 0;) {
      const int overflow = (int)((result.limbs[3] >> 63) & 1u);
      result.limbs[3] = (result.limbs[3] << 1) | (result.limbs[2] >> 63);
      result.limbs[2] = (result.limbs[2] << 1) | (result.limbs[1] >> 63);
      result.limbs[1] = (result.limbs[1] << 1) | (result.limbs[0] >> 63);
      result.limbs[0] = (result.limbs[0] << 1) | ((prod[i] >> bit) & 1u);
      if (overflow || !blaze_rt_u256_less(&result, mod)) {
        blaze_rt_u256_sub(&result, &result, mod);
      }
    }
  }
  *out = result;
}

/* If mod is of the form 2^256 - c with c < 2^64 (a "special prime" like
   secp256k1's P = 2^256 - 2^32 - 977), returns 1 and stores c in *c_out.
   Otherwise returns 0. */
static int special_prime_c(const blaze_u256* mod, uint64_t* c_out) {
  if ((mod->limbs[3] >> 63) == 0) return 0;
  uint64_t c_limbs[4];
  for (unsigned i = 0; i < 4; i += 1) c_limbs[i] = ~mod->limbs[i];
  unsigned __int128 cc = 1;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 s =
      (unsigned __int128)c_limbs[i] + cc;
    c_limbs[i] = (uint64_t)s;
    cc = s >> 64;
  }
  if (c_limbs[1] != 0 || c_limbs[2] != 0 || c_limbs[3] != 0) return 0;
  *c_out = c_limbs[0];
  return 1;
}

/* Computes 2^256 mod mod. When mod > 2^255, 2^256 < 2 * mod so the answer is
   2^256 - mod = ~mod + 1 (two's complement negation). Otherwise the answer is
   found by doubling 1 modulo mod, 256 times. */
static void pow256_mod(blaze_u256* out, const blaze_u256* mod) {
  if (mod->limbs[3] >> 63) {
    /* mod > 2^255: 2^256 < 2 * mod, so 2^256 mod mod = 2^256 - mod. */
    for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = ~mod->limbs[i];
    unsigned __int128 c = 1;
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 s = (unsigned __int128)out->limbs[i] + c;
      out->limbs[i] = (uint64_t)s;
      c = s >> 64;
    }
  } else {
    *out = blaze_u256_of_u64(1);
    for (int i = 0; i < 256; i += 1) {
      blaze_rt_u256_add(out, out, out);
      if (!blaze_rt_u256_less(out, mod)) {
        blaze_rt_u256_sub(out, out, mod);
      }
    }
  }
}

/* Modular addition: computes (left + right) mod mod. The sum can carry past
   2^256; the carry bit represents 2^256 which is reduced modulo mod. */
void blaze_rt_u256_add_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod) {
  unsigned __int128 carry = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 sum = (unsigned __int128)left->limbs[i] + right->limbs[i] + carry;
    out->limbs[i] = (uint64_t)sum;
    carry = sum >> 64;
  }
  /* out = (left + right) mod 2^256, carry in {0, 1}. */
  uint64_t c;
  if (special_prime_c(mod, &c)) {
    /* Fast path: 2^256 ≡ c (mod mod). */
    if (!carry) {
      /* result = out mod mod: out < 2^256, at most one subtraction. */
      if (!blaze_rt_u256_less(out, mod)) {
        blaze_rt_u256_sub(out, out, mod);
      }
    } else {
      /* result = (out + c) mod mod. out + c may wrap past 2^256;
         the wrap bit is 2^256 ≡ c, so add c again. */
      unsigned __int128 cy = 0;
      for (unsigned i = 0; i < 4; i += 1) {
        const unsigned __int128 s =
          (unsigned __int128)out->limbs[i] + (i == 0 ? c : 0) + cy;
        out->limbs[i] = (uint64_t)s;
        cy = s >> 64;
      }
      if (cy != 0) {
        /* Wrapped: out is now small (< 2^64), add c again; result < 2^128 < mod. */
        unsigned __int128 cy2 = 0;
        for (unsigned i = 0; i < 4; i += 1) {
          const unsigned __int128 s =
            (unsigned __int128)out->limbs[i] + (i == 0 ? c : 0) + cy2;
          out->limbs[i] = (uint64_t)s;
          cy2 = s >> 64;
        }
      } else if (!blaze_rt_u256_less(out, mod)) {
        blaze_rt_u256_sub(out, out, mod);
      }
    }
    return;
  }
  blaze_rt_u256_mod(out, out, mod);
  if (carry) {
    /* result = (out + 2^256) mod mod = (out + pow256) mod mod,
       where pow256 = 2^256 mod mod and out < mod, pow256 < mod.
       out + pow256 < 2 * mod, may wrap past 2^256. */
    blaze_u256 pow256;
    pow256_mod(&pow256, mod);
    /* Check if out + pow256 >= mod, without computing the sum directly. */
    blaze_u256 mod_minus_pow256;
    blaze_rt_u256_sub(&mod_minus_pow256, mod, &pow256);  /* mod > pow256, no wrap */
    if (!blaze_rt_u256_less(out, &mod_minus_pow256)) {
      /* out + pow256 >= mod: result = out + pow256 - mod.
         Compute as (out - mod) + pow256; out - mod wraps to
         out - mod + 2^256, then adding pow256 gives
         out + pow256 - mod (no further wrap since < mod < 2^256). */
      blaze_u256 diff;
      blaze_rt_u256_sub(&diff, out, mod);  /* wraps: diff = out - mod + 2^256 */
      blaze_rt_u256_add(out, &diff, &pow256);  /* result = out + pow256 - mod, < mod < 2^256 */
    } else {
      /* out + pow256 < mod, no wrap since result < mod < 2^256. */
      blaze_rt_u256_add(out, out, &pow256);
    }
  }
}

/* Modular subtraction: computes (left - right) mod mod. If left < right the
   subtraction borrows past 2^256; the true value is negative, so we add mod
   to bring it into range. */
void blaze_rt_u256_sub_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod) {
  unsigned __int128 borrow = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 difference =
      (unsigned __int128)left->limbs[i] - right->limbs[i] - borrow;
    out->limbs[i] = (uint64_t)difference;
    borrow = (difference >> 64) & 1u;
  }
  uint64_t c;
  if (special_prime_c(mod, &c)) {
    /* Fast path: -2^256 ≡ -c (mod mod). */
    if (!borrow) {
      /* result = out mod mod: out < 2^256, at most one subtraction. */
      if (!blaze_rt_u256_less(out, mod)) {
        blaze_rt_u256_sub(out, out, mod);
      }
    } else {
      /* result = (out - c) mod mod.
         out >= c: result = out - c, which is < mod (out - c < 2^256 - c = mod).
         out < c:  result = out - c + mod = out + 2^256 - 2c.
                   Compute as out - 2c (256-bit, wraps to out + 2^256 - 2c). */
      uint64_t diff[4];
      unsigned __int128 b2 = 0;
      for (unsigned i = 0; i < 4; i += 1) {
        const unsigned __int128 d =
          (unsigned __int128)out->limbs[i] - (i == 0 ? c : 0) - b2;
        diff[i] = (uint64_t)d;
        b2 = (d >> 64) & 1u;
      }
      if (b2 == 0) {
        /* out >= c: result = out - c < mod. */
        for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = diff[i];
      } else {
        /* out < c: diff = out - c + 2^256 (wrapped). Subtract c again;
           result = out + 2^256 - 2c, which is < mod and > 0. */
        unsigned __int128 b3 = 0;
        for (unsigned i = 0; i < 4; i += 1) {
          const unsigned __int128 d =
            (unsigned __int128)diff[i] - (i == 0 ? c : 0) - b3;
          diff[i] = (uint64_t)d;
          b3 = (d >> 64) & 1u;
        }
        /* b3 must be 0: diff = out - c + 2^256 >= 2^256 - c > c. */
        for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = diff[i];
      }
    }
    return;
  }
  if (borrow) {
    /* left < right: true value = out - 2^256 (negative).
       (left - right) mod mod = (out - 2^256) mod mod
                              = (out - pow256) mod mod
       since -2^256 ≡ -pow256 (mod mod) and pow256 = 2^256 mod mod.
       out = (left - right) mod 2^256, out < 2^256. */
    blaze_rt_u256_mod(out, out, mod);
    blaze_u256 pow256;
    pow256_mod(&pow256, mod);
    if (blaze_rt_u256_less(out, &pow256)) {
      /* out < pow256: result = out - pow256 + mod.
         out - pow256 wraps to out - pow256 + 2^256, then + mod gives
         out - pow256 + mod (no further wrap since < mod < 2^256). */
      blaze_rt_u256_sub(out, out, &pow256);  /* wraps: out = out - pow256 + 2^256 */
      blaze_rt_u256_add(out, out, mod);  /* result = out - pow256 + mod, < mod < 2^256 */
    } else {
      /* out >= pow256: result = out - pow256, no wrap, result < mod. */
      blaze_rt_u256_sub(out, out, &pow256);
    }
  } else {
    blaze_rt_u256_mod(out, out, mod);
  }
}

/* The three modular operations again, for a modulus the compiler has proved is
   a special prime. The modulus is not passed: \`c\` is, and 2^256 - c is rebuilt
   from it. That is the one thing the general entry has to work out on every
   call: with c in hand the folding of a high limb is a fixed number of limb
   passes when c is small, so nothing here tests, branches on, or recomputes
   it.

   These are not part of the language's ABI: only a lowering that folded a
   constant modulus into the call reaches them, and the C backend keeps the
   general entry because it has no rule that folds one. */
void blaze_rt_u256_mul_mod_special(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, uint64_t c) {
  uint64_t prod[8];
  blaze_u256_product(prod, left, right);
  blaze_u256 mod;
  blaze_u256_mod_of_c(&mod, c);
  mul_mod_special(out, prod, &mod, c);
}

void blaze_rt_u256_add_mod_special(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, uint64_t c) {
  unsigned __int128 carry = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 sum = (unsigned __int128)left->limbs[i] + right->limbs[i] + carry;
    out->limbs[i] = (uint64_t)sum;
    carry = sum >> 64;
  }
  if (carry != 0) {
    /* The sum went past 2^256, which is c modulo this modulus. Both sides are
       below the modulus, so what is left below 2^256 is more than 2c under it:
       adding c once cannot overflow and cannot reach the modulus. */
    unsigned __int128 added = c;
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 sum = (unsigned __int128)out->limbs[i] + added;
      out->limbs[i] = (uint64_t)sum;
      added = sum >> 64;
    }
    return;
  }
  blaze_u256 mod;
  blaze_u256_mod_of_c(&mod, c);
  if (!blaze_rt_u256_less(out, &mod)) {
    blaze_rt_u256_sub(out, out, &mod);
  }
}

void blaze_rt_u256_sub_mod_special(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, uint64_t c) {
  unsigned __int128 borrow = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 difference = (unsigned __int128)left->limbs[i] - right->limbs[i] - borrow;
    out->limbs[i] = (uint64_t)difference;
    borrow = (difference >> 64) & 1u;
  }
  /* No borrow is a difference of two residues, which is already below the
     modulus. A borrow is the negative difference plus 2^256, so subtracting c
     turns it into the negative difference plus the modulus. */
  if (borrow != 0) {
    unsigned __int128 taken = c;
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 difference = (unsigned __int128)out->limbs[i] - taken;
      out->limbs[i] = (uint64_t)difference;
      taken = (difference >> 64) & 1u;
    }
  }
}

void blaze_rt_u256_and(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = left->limbs[i] & right->limbs[i];
}

void blaze_rt_u256_or(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = left->limbs[i] | right->limbs[i];
}

void blaze_rt_u256_xor(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = left->limbs[i] ^ right->limbs[i];
}

/* The complement covers every limb, so it is a complement over all 256 bits
   rather than a 64 bit one repeated four times. */
void blaze_rt_u256_not(blaze_u256* out, const blaze_u256* value) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = ~value->limbs[i];
}

/* A shift left by a whole number of limbs is a copy with zeros at the bottom.
   This is the common case for the multiples of 64 a caller asks for, and it is
   separated because the bit-carrying general case below cannot express it
   without a shift by the full width of a limb, which is undefined in C. */
static void blaze_u256_shl_limbs(blaze_u256* out, const blaze_u256* value, unsigned limbs) {
  blaze_u256 result = blaze_u256_zero();
  for (unsigned i = limbs; i < 4; i += 1) result.limbs[i] = value->limbs[i - limbs];
  *out = result;
}

static void blaze_u256_shr_limbs(blaze_u256* out, const blaze_u256* value, unsigned limbs) {
  blaze_u256 result = blaze_u256_zero();
  for (unsigned i = 0; i + limbs < 4; i += 1) result.limbs[i] = value->limbs[i + limbs];
  *out = result;
}

/* A shift left by a count that is not a whole number of limbs. Limb i takes
   its own bits moved up, plus the bits that fall into it from the limb below,
   which are the topmost bits of that limb. Both halves are taken from value
   rather than from result, so the move does not depend on the order the
   limbs are written in and may not be done in place.

   The top limb is not an exception: its own bits move up and are dropped when
   they leave it, which is what makes the shift of 255 bits a shift of one bit
   rather than no shift at all. */
static void blaze_u256_shl_bits(blaze_u256* out, const blaze_u256* value, unsigned bits) {
  blaze_u256 result = blaze_u256_zero();
  for (unsigned i = 0; i < 4; i += 1) {
    uint64_t limb = value->limbs[i] << bits;
    if (i > 0u) limb |= value->limbs[i - 1u] >> (64u - bits);
    result.limbs[i] = limb;
  }
  *out = result;
}

/* A shift right by a count that is not a whole number of limbs. The top limb
   fills with zeros because the number is unsigned and has no sign to extend,
   and limb zero's own bits are dropped as they leave it. */
static void blaze_u256_shr_bits(blaze_u256* out, const blaze_u256* value, unsigned bits) {
  blaze_u256 result = blaze_u256_zero();
  for (unsigned i = 0; i < 4; i += 1) {
    uint64_t limb = value->limbs[i] >> bits;
    if (i + 1u < 4u) limb |= value->limbs[i + 1u] << (64u - bits);
    result.limbs[i] = limb;
  }
  *out = result;
}

/* A shift of 256 or more shifts every bit out, which is zero for an unsigned
   number. It is answered before the count is reduced rather than left to a
   reduction modulo 256, which would make a shift of 256 a shift of zero and so
   agree with the source by accident. */
void blaze_rt_u256_shl(blaze_u256* out, const blaze_u256* value, unsigned count) {
  if (count >= 256u) { *out = blaze_u256_zero(); return; }
  const unsigned limbs = count / 64u;
  const unsigned bits = count % 64u;
  /* The count is applied as a limb shift and then a bit shift rather than as
     one of either, because a shift of a whole number of limbs and a shift of
     the bits inside a limb are the two halves of the same move. Applying only
     the bit half drops the limbs — a shift of 129 bits would move one bit and
     leave the value two limbs too low, which is a wrong answer rather than a
     refused one. The bit shift runs on the already moved value, which is why
     the intermediate is written out rather than composed limb by limb. */
  if (bits == 0u) {
    blaze_u256_shl_limbs(out, value, limbs);
    return;
  }
  blaze_u256 moved;
  blaze_u256_shl_limbs(&moved, value, limbs);
  blaze_u256_shl_bits(out, &moved, bits);
}

void blaze_rt_u256_shr(blaze_u256* out, const blaze_u256* value, unsigned count) {
  if (count >= 256u) { *out = blaze_u256_zero(); return; }
  const unsigned limbs = count / 64u;
  const unsigned bits = count % 64u;
  if (bits == 0u) {
    blaze_u256_shr_limbs(out, value, limbs);
    return;
  }
  blaze_u256 moved;
  blaze_u256_shr_limbs(&moved, value, limbs);
  blaze_u256_shr_bits(out, &moved, bits);
}

/* A comparison walks from the top limb down, because the top limb holds the
   most significant bits: the first limb that differs decides the answer and no
   limb below it can change it. Returned as a C boolean, which is what every
   backend's own comparison already produces. */
int blaze_rt_u256_less(const blaze_u256* left, const blaze_u256* right) {
  for (unsigned i = 4; i-- > 0;) {
    if (left->limbs[i] < right->limbs[i]) return 1;
    if (left->limbs[i] > right->limbs[i]) return 0;
  }
  return 0;
}

int blaze_rt_u256_equal(const blaze_u256* left, const blaze_u256* right) {
  return (left->limbs[0] == right->limbs[0]) && (left->limbs[1] == right->limbs[1]) &&
         (left->limbs[2] == right->limbs[2]) && (left->limbs[3] == right->limbs[3]);
}

/* True when any limb of the value is not zero. */
static int blaze_u256_is_zero(const blaze_u256* value) {
  return (value->limbs[0] | value->limbs[1] | value->limbs[2] | value->limbs[3]) == 0u;
}

/* The leading zeroes in one limb, which is what normalises a divisor for the
   long division below. The builtin is the instruction the machine has for it,
   and a limb that is zero is never asked, because only the top limb of a
   divisor is, and the top limb of a divisor is not zero. */
static unsigned blaze_u256_leading_zeroes(uint64_t value) {
  return (unsigned)__builtin_clzll(value);
}

/* Long division by 64 bit limbs, Knuth's algorithm D.

   The division this replaces took one bit of the dividend per turn: a shift of
   all four limbs, a comparison and a conditional subtraction, which is about
   sixty-four turns for a full width pair and eight cycles a bit. That is the
   right shape for a division whose operands are unknown, and the wrong one for
   the shape most of this program's divisions have, where both sides are wide
   and the quotient is small.

   This algorithm answers a limb of the quotient per turn, estimating it from
   the top two limbs of the divisor and correcting the estimate at most twice.
   Four limbs of dividend by four of divisor is four estimates, four 128 bit
   divides and four multiply-subtract passes, rather than 256 shifts.

   Normalising the divisor so its top bit is set is what makes the estimate
   close: with the top limb below 2^63 an estimate can be too large by more than
   one, and the correction loop would have to run a whole limb wide. The
   dividend is shifted by the same count and shifted back at the end.

   The quotient and remainder are still the truncating pair the language says
   they are, and a zero divisor still answers zero for both, which is what an
   operation with no way to raise can answer. */
static void blaze_u256_divmod(blaze_u256* quotient, blaze_u256* remainder, const blaze_u256* left, const blaze_u256* right) {
  *quotient = blaze_u256_zero();
  *remainder = blaze_u256_zero();
  if (blaze_u256_is_zero(right)) return;

  /* The limbs of each side that hold a value. A zero is one limb of zero. */
  unsigned n = 4;
  while (n > 1 && right->limbs[n - 1] == 0u) n -= 1;
  unsigned m = 4;
  while (m > 1 && left->limbs[m - 1] == 0u) m -= 1;
  if (m < n || (m == n && blaze_rt_u256_less(left, right))) {
    *remainder = *left;
    return;
  }

  /* A one limb divisor is the schoolbook case: one 128 bit divide per limb,
     most significant first, carrying the remainder into the next. */
  if (n == 1) {
    const uint64_t divisor = right->limbs[0];
    unsigned __int128 rest = 0;
    for (unsigned i = m; i-- > 0;) {
      const unsigned __int128 current = (rest << 64) | left->limbs[i];
      quotient->limbs[i] = (uint64_t)(current / divisor);
      rest = current % divisor;
    }
    remainder->limbs[0] = (uint64_t)rest;
    return;
  }

  /* Normalise both sides left so the divisor's top bit is set. A shift of the
     full width of a limb is undefined, so the zero shift is the copy and not a
     shift by sixty-four. */
  const unsigned shift = blaze_u256_leading_zeroes(right->limbs[n - 1]);
  uint64_t v[4] = {0u, 0u, 0u, 0u};
  uint64_t u[5] = {0u, 0u, 0u, 0u, 0u};
  if (shift == 0u) {
    for (unsigned i = 0; i < n; i += 1) v[i] = right->limbs[i];
    for (unsigned i = 0; i < m; i += 1) u[i] = left->limbs[i];
  } else {
    for (unsigned i = n - 1; i > 0; i -= 1) {
      v[i] = (right->limbs[i] << shift) | (right->limbs[i - 1] >> (64u - shift));
    }
    v[0] = right->limbs[0] << shift;
    u[m] = left->limbs[m - 1] >> (64u - shift);
    for (unsigned i = m - 1; i > 0; i -= 1) {
      u[i] = (left->limbs[i] << shift) | (left->limbs[i - 1] >> (64u - shift));
    }
    u[0] = left->limbs[0] << shift;
  }

  const unsigned __int128 base = (unsigned __int128)1u << 64;
  const uint64_t top = v[n - 1];
  const uint64_t next = v[n - 2];
  for (unsigned j = m - n + 1; j-- > 0;) {
    /* The estimate is the top two limbs of the window over the divisor's top
       limb. It is one limb wide, so an estimate at or above the base is
       clamped to the largest limb: the true quotient limb cannot reach the
       base, and the correction below walks down from there. */
    const unsigned __int128 window = ((unsigned __int128)u[j + n] << 64) | u[j + n - 1];
    unsigned __int128 estimate = window / top;
    unsigned __int128 rest = window % top;
    if (estimate >= base) {
      estimate = (unsigned __int128)0xffffffffffffffffu;
      rest = window - estimate * top;
    }
    /* The estimate is at most two too large. The multiply by the second limb
       decides most of it, and the correction stops as soon as the rest is a
       full limb, because past that the comparison cannot say anything. */
    while (rest < base && estimate * next > ((rest << 64) | u[j + n - 2])) {
      estimate -= 1;
      rest += top;
    }
    /* Subtract the estimate times the divisor from the window. The borrow out
       of the top limb is the estimate having been one too large, and the
       divisor is added back once in that case. */
    unsigned __int128 carry = 0;
    unsigned __int128 borrow = 0;
    for (unsigned i = 0; i < n; i += 1) {
      const unsigned __int128 product = estimate * v[i] + carry;
      carry = product >> 64;
      const unsigned __int128 difference = (unsigned __int128)u[j + i] - (uint64_t)product - borrow;
      u[j + i] = (uint64_t)difference;
      borrow = (difference >> 64) & 1u;
    }
    const unsigned __int128 difference = (unsigned __int128)u[j + n] - carry - borrow;
    u[j + n] = (uint64_t)difference;
    borrow = (difference >> 64) & 1u;
    if (borrow != 0) {
      estimate -= 1;
      unsigned __int128 added = 0;
      for (unsigned i = 0; i < n; i += 1) {
        const unsigned __int128 sum = (unsigned __int128)u[j + i] + v[i] + added;
        u[j + i] = (uint64_t)sum;
        added = sum >> 64;
      }
      u[j + n] = (uint64_t)((unsigned __int128)u[j + n] + added);
    }
    quotient->limbs[j] = (uint64_t)estimate;
  }

  /* Shift the remainder back down by the count the dividend was moved up by.
     The top limb of the window is zero once the loop ends, because what is
     left is below the divisor and the divisor is below one limb above its own
     width. */
  if (shift == 0u) {
    for (unsigned i = 0; i < n; i += 1) remainder->limbs[i] = u[i];
  } else {
    for (unsigned i = 0; i < n; i += 1) {
      remainder->limbs[i] = (u[i] >> shift) | (u[i + 1] << (64u - shift));
    }
  }
}

/* A division by zero answers zero. The language has no way to raise, so there
   is nothing here for the kernel to report it as, and a target that trapped
   would take the whole program down over one expression; the program driver is
   where a division by a zero the source can settle is refused by name. */
void blaze_rt_u256_div(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  blaze_u256 remainder;
  blaze_u256_divmod(out, &remainder, left, right);
}

void blaze_rt_u256_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right) {
  /* left and out may alias (when the caller writes the remainder back into the
     dividend), so copy left into a temporary before divmod zeroes out. */
  uint64_t c;
  if (special_prime_c(right, &c)) {
    /* For special primes 2^256 - c with c < 2^64, left < 2^256 so at most one
       conditional subtraction suffices: left mod mod = left - mod if left >= mod. */
    *out = *left;
    if (!blaze_rt_u256_less(out, right)) {
      blaze_rt_u256_sub(out, out, right);
    }
    return;
  }
  blaze_u256 tmp = *left;
  blaze_u256 quotient;
  blaze_u256_divmod(&quotient, out, &tmp, right);
  (void)quotient;
}

/* The value of value * 2^-1 modulo an odd modulus, where the value is below
   it: the halving of a residue. An odd residue cannot be halved as an integer,
   so the modulus is added first -- which changes the value by a multiple of
   the modulus -- and the sum, which is even, is halved. The sum may carry past
   2^256, and the carry is the bit the halving shifts in at the top, so it is
   kept while the four limbs are moved down. */
static void blaze_u256_halve_mod(blaze_u256* value, const blaze_u256* mod) {
  if ((value->limbs[0] & 1u) == 0u) {
    for (unsigned i = 0; i < 3; i += 1) {
      value->limbs[i] = (value->limbs[i] >> 1) | (value->limbs[i + 1] << 63);
    }
    value->limbs[3] >>= 1;
    return;
  }
  unsigned __int128 sum = (unsigned __int128)value->limbs[0] + mod->limbs[0];
  value->limbs[0] = (uint64_t)sum;
  uint64_t carry = (uint64_t)(sum >> 64);
  for (unsigned i = 1; i < 4; i += 1) {
    sum = (unsigned __int128)value->limbs[i] + mod->limbs[i] + carry;
    value->limbs[i] = (uint64_t)sum;
    carry = (uint64_t)(sum >> 64);
  }
  for (unsigned i = 0; i < 3; i += 1) {
    value->limbs[i] = (value->limbs[i] >> 1) | (value->limbs[i + 1] << 63);
  }
  value->limbs[3] = (value->limbs[3] >> 1) | (carry << 63);
}

/* left - right modulo the modulus, for both sides below it. A borrow means
   the difference is negative, and what is left after the wrap is the
   difference plus 2^256; adding the modulus once brings it to the residue,
   because the residue is below the modulus and the sum is one modulus under
   the width. */
static void blaze_u256_sub_below_mod(blaze_u256* out, const blaze_u256* left, const blaze_u256* right, const blaze_u256* mod) {
  unsigned __int128 borrow = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 difference = (unsigned __int128)left->limbs[i] - right->limbs[i] - borrow;
    out->limbs[i] = (uint64_t)difference;
    borrow = (difference >> 64) & 1u;
  }
  if (borrow == 0) return;
  unsigned __int128 carry = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 sum = (unsigned __int128)out->limbs[i] + mod->limbs[i] + carry;
    out->limbs[i] = (uint64_t)sum;
    carry = sum >> 64;
  }
}

static int blaze_u256_is_one(const blaze_u256* value) {
  return value->limbs[0] == 1u && value->limbs[1] == 0u && value->limbs[2] == 0u && value->limbs[3] == 0u;
}

/* The inverse of a value modulo an odd modulus: the number below the modulus
   whose product with the value is one modulo it, or zero when the value has
   no inverse.

   This is the binary extended Euclidean algorithm (HAC 14.61). It keeps two
   values u and v, starting as the value and the modulus, and two coefficients
   x1 and x2 for which u is value * x1 and v is value * x2 modulo the modulus.
   A turn halves whichever of the pair is even -- halving a coefficient by the
   rule above -- and otherwise subtracts the smaller from the larger,
   subtracting the coefficients the same way. The pair is a pair of greatest
   common divisors all the way down, so the turn that leaves one of them one
   has the other's coefficient as the inverse.

   What this replaces is the extended Euclidean algorithm over divisions: every
   turn of that one divides, and a 256 bit division is the widest operation the
   kernel has. This one has no division at all -- a halving is a shift and a
   subtraction is a borrow chain -- so an inversion costs a few hundred turns
   of limb arithmetic rather than a few hundred divisions.

   The halving of a coefficient is the halving of a residue only for an odd
   modulus, so an even modulus, and a value with no inverse, answer zero: the
   ring has no inverse to answer, and the source's own check refuses the case
   before the call rather than asking this kernel. */
void blaze_rt_u256_invert_mod(blaze_u256* out, const blaze_u256* value, const blaze_u256* mod) {
  *out = blaze_u256_zero();
  if ((mod->limbs[0] & 1u) == 0u) return;
  if (blaze_u256_is_zero(mod)) return;
  /* The algorithm holds the value below the modulus, and the caller's value is
     any wide number. */
  blaze_u256 u;
  blaze_u256 quotient;
  blaze_u256_divmod(&quotient, &u, value, mod);
  blaze_u256 v = *mod;
  blaze_u256 x1 = blaze_u256_of_u64(1u);
  blaze_u256 x2 = blaze_u256_zero();
  if (blaze_u256_is_zero(&u)) return;
  /* Each turn takes a bit off the pair or takes them a subtraction closer, so
     four turns per bit of the width is more turns than a pair of four limbs
     has; the bound is what makes a value with no inverse stop rather than
     spin. */
  for (unsigned turn = 0; turn < 4u * 256u; turn += 1) {
    if (blaze_u256_is_one(&u) || blaze_u256_is_one(&v)) break;
    if (blaze_u256_is_zero(&u) || blaze_u256_is_zero(&v)) break;
    if ((u.limbs[0] & 1u) == 0u) {
      blaze_u256_halve_mod(&u, mod);
      blaze_u256_halve_mod(&x1, mod);
      continue;
    }
    if ((v.limbs[0] & 1u) == 0u) {
      blaze_u256_halve_mod(&v, mod);
      blaze_u256_halve_mod(&x2, mod);
      continue;
    }
    if (blaze_rt_u256_less(&u, &v)) {
      blaze_rt_u256_sub(&v, &v, &u);
      blaze_u256_sub_below_mod(&x2, &x2, &x1, mod);
    } else {
      blaze_rt_u256_sub(&u, &u, &v);
      blaze_u256_sub_below_mod(&x1, &x1, &x2, mod);
    }
  }
  if (blaze_u256_is_one(&u)) *out = x1;
  else if (blaze_u256_is_one(&v)) *out = x2;
}

/* Montgomery REDC: computes (T_hi * 2^256 + T_lo) * R^{-1} mod mod, where
   R = 2^256 and pinv = -mod^{-1} mod 2^64. When T_lo is zero and T_hi is a
   256-bit value, this returns T_hi mod mod. The 512-bit input is reduced by
   folding each low limb into the modulus using the precomputed pinv, which
   replaces 512 bit-by-bit shift-and-subtract iterations with four
   multiply-add passes plus one conditional subtraction. */
void blaze_rt_u256_redc(blaze_u256* out, const blaze_u256* T_hi, const blaze_u256* T_lo, const blaze_u256* mod, uint64_t pinv) {
  uint64_t t[8];
  for (unsigned i = 0; i < 4; i += 1) {
    t[i] = T_lo->limbs[i];
    t[i + 4] = T_hi->limbs[i];
  }
  for (unsigned i = 0; i < 4; i += 1) {
    /* m = t[i] * pinv mod 2^64, chosen so t[i] + m * mod[0] ≡ 0 (mod 2^64). */
    uint64_t m = t[i] * pinv;
    /* t[i..i+3] += m * mod, carry chain runs through the limbs. */
    unsigned __int128 carry = 0;
    for (unsigned j = 0; j < 4; j += 1) {
      const unsigned __int128 product =
        (unsigned __int128)m * mod->limbs[j];
      const unsigned __int128 sum =
        (unsigned __int128)t[i + j] + (uint64_t)product + carry;
      t[i + j] = (uint64_t)sum;
      carry = (sum >> 64) + (uint64_t)(product >> 64);
    }
    /* Fold the remaining carry into the next limb. */
    t[i + 4] += (uint64_t)carry;
    if (carry > 0xffffffffffffffffULL && i + 5 < 8) {
      uint64_t extra = (uint64_t)(carry >> 64);
      for (unsigned k = i + 5; k < 8 && extra != 0; k += 1) {
        const uint64_t old = t[k];
        t[k] = old + extra;
        extra = (t[k] < old) ? 1u : 0u;
      }
    }
  }
  /* t[0..3] are now zero (divisible by 2^256); the result is t[4..7]. */
  blaze_u256 result;
  for (unsigned i = 0; i < 4; i += 1) result.limbs[i] = t[4 + i];
  if (!blaze_rt_u256_less(&result, mod)) {
    blaze_rt_u256_sub(&result, &result, mod);
  }
  *out = result;
}

/* Widening zero-extends, because the number is unsigned; narrowing keeps the
   low limb, because a use of a narrow value asks for its low bits and not for
   an error. */
void blaze_rt_u256_from_u64(blaze_u256* out, uint64_t value) {
  *out = blaze_u256_of_u64(value);
}

/* Build a u256 from two 64 bit halves: the low half is limb 0 and the high
   half is limb 1, and the two upper limbs are zero. A value whose high half is
   itself above 2^64 does not fit in a u256, and the caller has to make sure it
   does not. */
void blaze_rt_u256_from_u64x2(blaze_u256* out, uint64_t low, uint64_t high) {
  blaze_u256 result = blaze_u256_zero();
  result.limbs[0] = low;
  result.limbs[1] = high;
  *out = result;
}

/* Build a u256 from four 64 bit limbs, least significant first. This is the
   full construction mechanism: any 256 bit value can be built from its limbs. */
void blaze_rt_u256_from_u64x4(blaze_u256* out, uint64_t l0, uint64_t l1, uint64_t l2, uint64_t l3) {
  blaze_u256 result = blaze_u256_zero();
  result.limbs[0] = l0;
  result.limbs[1] = l1;
  result.limbs[2] = l2;
  result.limbs[3] = l3;
  *out = result;
}

uint64_t blaze_rt_u256_to_u64(const blaze_u256* value) {
  return value->limbs[0];
}

/* The double a wide number is: the decimal the formatter writes, read by the C
   library, so the conversion rounds the way Number(BigInt) rounds. */
double blaze_rt_u256_to_double(const blaze_u256* value) {
  char text[80];
  const size_t written = blaze_rt_u256_format(value, 10u, (unsigned char*)text, sizeof text);
  text[written] = '\\0';
  return strtod(text, NULL);
}

/* A wide number as text. Decimal has no cheap C spelling, so it is produced by
   repeated long division of the limbs; the remainder of one turn is at most
   nine, which is what makes it one digit per turn. Hexadecimal reads the limbs
   top down and skips the leading zeros, so the text carries no padding the
   source did not write.

   Only decimal and hexadecimal are answered. A base outside them is refused by
   the caller rather than answered in base ten, which would print a different
   number from the one the source wrote. */
/* The inverse of blaze_rt_u256_format for base ten: the decimal a wide number
   is written as, read back into its limbs. The verification harness takes a
   test vector as text and has to turn it into the value it names, and a cast
   from a parsed 64 bit number is C the compiler rejects as "conversion to
   non-scalar type requested" — so the whole 256 bits have to be read here,
   digit by digit, which is the inverse of the division the formatter does. */
int blaze_rt_u256_parse(blaze_u256* out, const char* text, size_t length) {
  blaze_u256 value = blaze_u256_zero();
  const blaze_u256 ten = blaze_u256_of_u64(10u);
  size_t at = 0;
  int negative = 0;
  if (length > 0 && (text[0] == '-' || text[0] == '+')) {
    negative = text[0] == '-';
    at = 1;
  }
  int digits = 0;
  for (; at < length; at += 1) {
    const char character = text[at];
    if (character < '0' || character > '9') return 0;
    /* value * 10 + digit, over the four limbs, carrying as it goes. */
    unsigned __int128 carry = (unsigned __int128)(unsigned)(character - '0');
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 current = (unsigned __int128)value.limbs[i] * 10u + carry;
      value.limbs[i] = (uint64_t)current;
      carry = current >> 64;
    }
    if (carry != 0) return 0;
    digits += 1;
  }
  if (digits == 0) return 0;
  if (negative) {
    /* Two's complement over the four limbs, which is the whole of what a
       negative wide number is. */
    unsigned __int128 borrow = 1;
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 current = (unsigned __int128)(~value.limbs[i]) + borrow;
      value.limbs[i] = (uint64_t)current;
      borrow = current >> 64;
    }
  }
  *out = value;
  return 1;
}

size_t blaze_rt_u256_format(const blaze_u256* value, unsigned base, unsigned char* buffer, size_t size) {
  if (base < 2u || base > 16u) return 0;
  char text[512];
  size_t used = 0;
  if (base != 16u) {
    blaze_u256 rest = *value;
    const blaze_u256 zero = blaze_u256_zero();
    const blaze_u256 radix = blaze_u256_of_u64(base);
    while (!blaze_rt_u256_equal(&rest, &zero)) {
      unsigned __int128 remainder = 0;
      for (unsigned i = 4; i-- > 0;) {
        const unsigned __int128 current = (remainder << 64) | rest.limbs[i];
        rest.limbs[i] = (uint64_t)(current / radix.limbs[0]);
        remainder = current % radix.limbs[0];
      }
      if (used + 1u < sizeof text) text[used++] = "0123456789abcdef"[(unsigned)remainder];
    }
    if (used == 0u) text[used++] = '0';
    for (size_t i = 0; i < used / 2u; i += 1) {
      const char swap = text[i];
      text[i] = text[used - 1u - i];
      text[used - 1u - i] = swap;
    }
  } else {
    unsigned limb = 4;
    while (limb > 0u && value->limbs[limb - 1u] == 0u) limb -= 1u;
    int leading = 1;
    while (limb > 0u) {
      limb -= 1u;
      for (unsigned nibble = 16u; nibble-- > 0;) {
        const unsigned digit = (unsigned)((value->limbs[limb] >> (nibble * 4u)) & 0xfu);
        if (leading && digit == 0u) continue;
        leading = 0;
        if (used + 1u < sizeof text) text[used++] = "0123456789abcdef"[digit];
      }
    }
    if (leading) text[used++] = '0';
  }
  if (used + 1u > size) return 0;
  memcpy(buffer, text, used);
  buffer[used] = '\\0';
  return used;
}

void blaze_rt_print_u256(const blaze_u256* value) {
  unsigned char text[80];
  const size_t written = blaze_rt_u256_format(value, 10u, text, sizeof text);
  fwrite(text, 1, written, stdout);
}

void blaze_rt_print_u256_hex(const blaze_u256* value) {
  unsigned char text[80];
  const size_t written = blaze_rt_u256_format(value, 16u, text, sizeof text);
  fwrite(text, 1, written, stdout);
}
`;

/* The arithmetic of a signed fixed-width wide integer, in one place. A blaze_i256 holds the same four limbs as a blaze_u256, so addition, subtraction, multiplication and the bitwise operations share the two's complement bit patterns of the unsigned form. Only where the sign matters does it differ: shift right extends the sign, comparison reads the sign first, division and remainder truncate toward zero, and decimal text carries a leading minus. */
export const I256_KERNEL = `
/* The zero every operation starts from and the value an underflow produces. */
static blaze_i256 blaze_i256_zero(void) {
  blaze_i256 out;
  out.limbs[0] = 0; out.limbs[1] = 0; out.limbs[2] = 0; out.limbs[3] = 0;
  return out;
}

/* Sign-extends a 64 bit value across the four limbs, so a negative number is held in two's complement with every upper limb all ones. */
static blaze_i256 blaze_i256_of_i64(int64_t value) {
  blaze_i256 out = blaze_i256_zero();
  out.limbs[0] = (uint64_t)value;
  if (value < 0) {
    out.limbs[1] = UINT64_MAX; out.limbs[2] = UINT64_MAX; out.limbs[3] = UINT64_MAX;
  }
  return out;
}

/* True when any limb of the value is not zero. */
static int blaze_i256_is_zero(const blaze_i256* value) {
  return (value->limbs[0] | value->limbs[1] | value->limbs[2] | value->limbs[3]) == 0u;
}

/* The sign of the value: 1 when negative (the top limb's high bit is set), 0 otherwise. */
static int blaze_i256_sign(const blaze_i256* value) {
  return (int)((value->limbs[3] >> 63) & 1u);
}

/* Two's complement negation: complement every limb and add one, carrying as it goes. */
static void blaze_i256_negate(blaze_i256* value) {
  unsigned __int128 borrow = 1;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 current = (unsigned __int128)(~value->limbs[i]) + borrow;
    value->limbs[i] = (uint64_t)current;
    borrow = current >> 64;
  }
}

/* How many bits a magnitude holds above its lowest one, the position of its most significant set bit. The divide below reads that as the count of turns it has left to run. */
static int blaze_i256_bits(const blaze_i256* value) {
  for (unsigned i = 4; i-- > 0;) {
    const uint64_t limb = value->limbs[i];
    if (limb == 0u) continue;
    int top = 0;
    for (unsigned bit = 0; bit < 64u; bit += 1) {
      if ((limb >> bit) & 1u) top = (int)bit + 1;
    }
    return (int)(i * 64u) + top;
  }
  return 0;
}

/* Walks from the top limb down; the first limb that differs decides the answer, treating the limbs as an unsigned magnitude. */
static int blaze_i256_unsigned_less(const blaze_i256* left, const blaze_i256* right) {
  for (unsigned i = 4; i-- > 0;) {
    if (left->limbs[i] < right->limbs[i]) return 1;
    if (left->limbs[i] > right->limbs[i]) return 0;
  }
  return 0;
}

/* Addition and subtraction share the two's complement bit patterns of the unsigned form: the carry and borrow propagate limb by limb and the carry out of the top limb is dropped, which is exactly wrapping modulo 2^256. */
void blaze_rt_i256_add(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  unsigned __int128 carry = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 sum = (unsigned __int128)left->limbs[i] + right->limbs[i] + carry;
    out->limbs[i] = (uint64_t)sum;
    carry = sum >> 64;
  }
}

void blaze_rt_i256_sub(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  unsigned __int128 borrow = 0;
  for (unsigned i = 0; i < 4; i += 1) {
    const unsigned __int128 difference = (unsigned __int128)left->limbs[i] - right->limbs[i] - borrow;
    out->limbs[i] = (uint64_t)difference;
    borrow = (difference >> 64) & 1u;
  }
}

/* Schoolbook multiplication: the low 256 bits of the product are the same whether the operands are read as signed or unsigned, so the unsigned kernel's columns give the two's complement product. */
void blaze_rt_i256_mul(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  blaze_i256 accumulator = blaze_i256_zero();
  for (unsigned i = 0; i < 4; i += 1) {
    unsigned __int128 carry = 0;
    for (unsigned j = 0; i + j < 4; j += 1) {
      const unsigned __int128 product = (unsigned __int128)left->limbs[i] * right->limbs[j] + accumulator.limbs[i + j] + carry;
      accumulator.limbs[i + j] = (uint64_t)product;
      carry = product >> 64;
    }
  }
  *out = accumulator;
}

void blaze_rt_i256_and(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = left->limbs[i] & right->limbs[i];
}

void blaze_rt_i256_or(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = left->limbs[i] | right->limbs[i];
}

void blaze_rt_i256_xor(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = left->limbs[i] ^ right->limbs[i];
}

/* The complement covers every limb, so it is a complement over all 256 bits rather than a 64 bit one repeated four times. */
void blaze_rt_i256_not(blaze_i256* out, const blaze_i256* value) {
  for (unsigned i = 0; i < 4; i += 1) out->limbs[i] = ~value->limbs[i];
}

/* A shift left is the same bit move whether the number is signed or unsigned: the bits move up and the bits that leave the top limb are dropped. */
static void blaze_i256_shl_limbs(blaze_i256* out, const blaze_i256* value, unsigned limbs) {
  blaze_i256 result = blaze_i256_zero();
  for (unsigned i = limbs; i < 4; i += 1) result.limbs[i] = value->limbs[i - limbs];
  *out = result;
}

static void blaze_i256_shl_bits(blaze_i256* out, const blaze_i256* value, unsigned bits) {
  blaze_i256 result = blaze_i256_zero();
  for (unsigned i = 0; i < 4; i += 1) {
    uint64_t limb = value->limbs[i] << bits;
    if (i > 0u) limb |= value->limbs[i - 1u] >> (64u - bits);
    result.limbs[i] = limb;
  }
  *out = result;
}

void blaze_rt_i256_shl(blaze_i256* out, const blaze_i256* value, unsigned count) {
  if (count >= 256u) { *out = blaze_i256_zero(); return; }
  const unsigned limbs = count / 64u;
  const unsigned bits = count % 64u;
  if (bits == 0u) {
    blaze_i256_shl_limbs(out, value, limbs);
    return;
  }
  blaze_i256 moved;
  blaze_i256_shl_limbs(&moved, value, limbs);
  blaze_i256_shl_bits(out, &moved, bits);
}

/* A shift right extends the sign rather than filling with zeros: when the top limb's high bit is set, the bits shifted in at the top are ones, which is what keeps a negative number negative as it moves down. A shift of 256 or more leaves every bit as the sign, which is -1 for a negative number and 0 for a positive one. */
static void blaze_i256_shr_limbs(blaze_i256* out, const blaze_i256* value, unsigned limbs) {
  blaze_i256 result = blaze_i256_zero();
  const uint64_t fill = blaze_i256_sign(value) ? UINT64_MAX : 0u;
  for (unsigned i = 0; i + limbs < 4; i += 1) result.limbs[i] = value->limbs[i + limbs];
  for (unsigned i = 4 - limbs; i < 4; i += 1) result.limbs[i] = fill;
  *out = result;
}

static void blaze_i256_shr_bits(blaze_i256* out, const blaze_i256* value, unsigned bits) {
  blaze_i256 result = blaze_i256_zero();
  const uint64_t fill = blaze_i256_sign(value) ? UINT64_MAX : 0u;
  for (unsigned i = 0; i < 4; i += 1) {
    uint64_t limb = value->limbs[i] >> bits;
    if (i + 1u < 4u) limb |= value->limbs[i + 1u] << (64u - bits);
    else limb |= fill << (64u - bits);
    result.limbs[i] = limb;
  }
  *out = result;
}

void blaze_rt_i256_shr(blaze_i256* out, const blaze_i256* value, unsigned count) {
  if (count >= 256u) {
    blaze_i256 result = blaze_i256_zero();
    if (blaze_i256_sign(value)) {
      result.limbs[0] = UINT64_MAX; result.limbs[1] = UINT64_MAX; result.limbs[2] = UINT64_MAX; result.limbs[3] = UINT64_MAX;
    }
    *out = result;
    return;
  }
  const unsigned limbs = count / 64u;
  const unsigned bits = count % 64u;
  if (bits == 0u) {
    blaze_i256_shr_limbs(out, value, limbs);
    return;
  }
  blaze_i256 moved;
  blaze_i256_shr_limbs(&moved, value, limbs);
  blaze_i256_shr_bits(out, &moved, bits);
}

/* A signed comparison reads the sign first: a negative is below a positive whatever their magnitudes, and two numbers of the same sign are compared as magnitudes, with the larger magnitude of two negatives being the smaller number. */
int blaze_rt_i256_less(const blaze_i256* left, const blaze_i256* right) {
  const int leftSign = blaze_i256_sign(left);
  const int rightSign = blaze_i256_sign(right);
  if (leftSign != rightSign) return leftSign;
  /* Two's complement preserves ordering between two numbers of the same sign,
     so the unsigned limb comparison decides both the positive and the negative
     case: for two negatives the one with the larger unsigned value is the
     smaller (closer to zero) number, and the unsigned walk reads exactly that. */
  return blaze_i256_unsigned_less(left, right);
}

int blaze_rt_i256_equal(const blaze_i256* left, const blaze_i256* right) {
  return (left->limbs[0] == right->limbs[0]) && (left->limbs[1] == right->limbs[1]) &&
         (left->limbs[2] == right->limbs[2]) && (left->limbs[3] == right->limbs[3]);
}

/* Restoring division on magnitudes, then the sign is applied: the quotient takes the sign of the dividend XOR the divisor (truncating toward zero), and the remainder takes the sign of the dividend. The most negative value has no matching positive, so its magnitude is taken as itself and the single overflow case (the most negative divided by -1) wraps back to the most negative, as wrapping arithmetic does. */
static void blaze_i256_divmod(blaze_i256* quotient, blaze_i256* remainder, const blaze_i256* left, const blaze_i256* right) {
  *quotient = blaze_i256_zero();
  *remainder = blaze_i256_zero();
  if (blaze_i256_is_zero(right)) return;
  const int leftSign = blaze_i256_sign(left);
  const int rightSign = blaze_i256_sign(right);
  /* The magnitudes: negate a negative value into its two's complement positive. */
  blaze_i256 leftMag = *left;
  blaze_i256 rightMag = *right;
  if (leftSign) blaze_i256_negate(&leftMag);
  if (rightSign) blaze_i256_negate(&rightMag);
  blaze_i256 q = blaze_i256_zero();
  blaze_i256 rest = blaze_i256_zero();
  for (int step = blaze_i256_bits(&leftMag) - 1; step >= 0; step -= 1) {
    /* What is left moves up one bit and takes the dividend's bit at the bottom. A shift by the full width of a limb is undefined in C, so each limb takes the top bit of the one below it rather than being shifted as a number. */
    rest.limbs[3] = (rest.limbs[3] << 1) | (rest.limbs[2] >> 63);
    rest.limbs[2] = (rest.limbs[2] << 1) | (rest.limbs[1] >> 63);
    rest.limbs[1] = (rest.limbs[1] << 1) | (rest.limbs[0] >> 63);
    rest.limbs[0] = (rest.limbs[0] << 1) | ((leftMag.limbs[step / 64] >> (step % 64)) & 1u);
    if (!blaze_i256_unsigned_less(&rest, &rightMag)) {
      /* rest -= rightMag, written limb by limb with a borrow. */
      unsigned __int128 borrow = 0;
      for (unsigned i = 0; i < 4; i += 1) {
        const unsigned __int128 difference = (unsigned __int128)rest.limbs[i] - rightMag.limbs[i] - borrow;
        rest.limbs[i] = (uint64_t)difference;
        borrow = (difference >> 64) & 1u;
      }
      q.limbs[step / 64] |= (uint64_t)1u << (unsigned)(step % 64);
    }
  }
  /* Apply the signs: the quotient is negative exactly when the signs differ, and the remainder keeps the dividend's sign. */
  if ((leftSign ^ rightSign) != 0) blaze_i256_negate(&q);
  if (leftSign != 0) blaze_i256_negate(&rest);
  *quotient = q;
  *remainder = rest;
}

void blaze_rt_i256_div(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  blaze_i256 remainder;
  blaze_i256_divmod(out, &remainder, left, right);
}

void blaze_rt_i256_mod(blaze_i256* out, const blaze_i256* left, const blaze_i256* right) {
  blaze_i256 quotient;
  blaze_i256_divmod(&quotient, out, left, right);
  (void)quotient;
}

/* Widening sign-extends, because the number is signed; narrowing keeps the low limb, read as a signed 64 bit number. */
void blaze_rt_i256_from_i64(blaze_i256* out, int64_t value) {
  *out = blaze_i256_of_i64(value);
}

int64_t blaze_rt_i256_to_i64(const blaze_i256* value) {
  return (int64_t)value->limbs[0];
}

double blaze_rt_i256_to_double(const blaze_i256* value) {
  char text[80];
  const size_t written = blaze_rt_i256_format(value, 10u, (unsigned char*)text, sizeof text);
  text[written] = '\\0';
  return strtod(text, NULL);
}

/* A wide number as text. Decimal prints a leading minus when the value is negative and then the magnitude's digits; hexadecimal reads the limbs top down and skips the leading zeros, so a negative value is its two's complement limbs. Only decimal and hexadecimal are answered. */
size_t blaze_rt_i256_format(const blaze_i256* value, unsigned base, unsigned char* buffer, size_t size) {
  if (base < 2u || base > 16u) return 0;
  char text[512];
  size_t used = 0;
  if (base != 16u) {
    blaze_i256 rest = *value;
    const int negative = blaze_i256_sign(&rest);
    if (negative) blaze_i256_negate(&rest);
    const blaze_i256 zero = blaze_i256_zero();
    const blaze_i256 radix = blaze_i256_of_i64((int64_t)base);
    while (!blaze_rt_i256_equal(&rest, &zero)) {
      unsigned __int128 remainder = 0;
      for (unsigned i = 4; i-- > 0;) {
        const unsigned __int128 current = (remainder << 64) | rest.limbs[i];
        rest.limbs[i] = (uint64_t)(current / radix.limbs[0]);
        remainder = current % radix.limbs[0];
      }
      if (used + 1u < sizeof text) text[used++] = "0123456789abcdef"[(unsigned)remainder];
    }
    if (used == 0u) text[used++] = '0';
    /* The digits were collected least significant first, so reverse them to most significant first. */
    for (size_t i = 0; i < used / 2u; i += 1) {
      const char swap = text[i];
      text[i] = text[used - 1u - i];
      text[used - 1u - i] = swap;
    }
    /* A negative value carries a leading minus, which now goes at the front. */
    if (negative) {
      for (size_t i = used; i > 0; i -= 1) text[i] = text[i - 1];
      text[0] = '-';
      used += 1;
    }
  } else {
    unsigned limb = 4;
    while (limb > 0u && value->limbs[limb - 1u] == 0u) limb -= 1u;
    int leading = 1;
    while (limb > 0u) {
      limb -= 1u;
      for (unsigned nibble = 16u; nibble-- > 0;) {
        const unsigned digit = (unsigned)((value->limbs[limb] >> (nibble * 4u)) & 0xfu);
        if (leading && digit == 0u) continue;
        leading = 0;
        if (used + 1u < sizeof text) text[used++] = "0123456789abcdef"[digit];
      }
    }
    if (leading) text[used++] = '0';
  }
  if (used + 1u > size) return 0;
  memcpy(buffer, text, used);
  buffer[used] = '\\0';
  return used;
}

/* A signed wide number in a radix the source names: the magnitude's digits and
   a leading minus, which is the writing the language gives a negative BigInt
   rather than the two's complement limbs above. */
size_t blaze_rt_format_i256_radix(const blaze_i256* value, unsigned base, unsigned char* buffer, size_t size) {
  if (base == 10u) return blaze_rt_i256_format(value, base, buffer, size);
  if (base != 2u && base != 16u) return 0;
  blaze_i256 magnitude = *value;
  const int negative = blaze_i256_sign(&magnitude);
  if (negative) blaze_i256_negate(&magnitude);
  unsigned char digits[512];
  const size_t written = blaze_rt_u256_format((const blaze_u256*)&magnitude, base, digits, sizeof digits);
  if (written == 0 || size == 0) return 0;
  if (!negative) {
    const size_t copied = written < size - 1 ? written : size - 1;
    memcpy(buffer, digits, copied);
    buffer[copied] = '\\0';
    return copied;
  }
  if (size == 1) {
    buffer[0] = '\\0';
    return 0;
  }
  const size_t copied = written < size - 2 ? written : size - 2;
  buffer[0] = '-';
  memcpy(buffer + 1, digits, copied);
  buffer[copied + 1] = '\\0';
  return copied + 1;
}

/* The inverse of blaze_rt_i256_format for base ten: a leading minus is read into the sign and the digits are accumulated limb by limb, then the value is negated into two's complement when the sign was set. */
int blaze_rt_i256_parse(blaze_i256* out, const char* text, size_t length) {
  blaze_i256 value = blaze_i256_zero();
  const blaze_i256 ten = blaze_i256_of_i64(10u);
  size_t at = 0;
  int negative = 0;
  if (length > 0 && (text[0] == '-' || text[0] == '+')) {
    negative = text[0] == '-';
    at = 1;
  }
  int digits = 0;
  for (; at < length; at += 1) {
    const char character = text[at];
    if (character < '0' || character > '9') return 0;
    /* value * 10 + digit, over the four limbs, carrying as it goes. */
    unsigned __int128 carry = (unsigned __int128)(unsigned)(character - '0');
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 current = (unsigned __int128)value.limbs[i] * 10u + carry;
      value.limbs[i] = (uint64_t)current;
      carry = current >> 64;
    }
    if (carry != 0) return 0;
    digits += 1;
  }
  if (digits == 0) return 0;
  if (negative) {
    /* Two's complement over the four limbs, which is the whole of what a negative wide number is. */
    unsigned __int128 borrow = 1;
    for (unsigned i = 0; i < 4; i += 1) {
      const unsigned __int128 current = (unsigned __int128)(~value.limbs[i]) + borrow;
      value.limbs[i] = (uint64_t)current;
      borrow = current >> 64;
    }
  }
  *out = value;
  return 1;
}

void blaze_rt_print_i256(const blaze_i256* value) {
  unsigned char text[80];
  const size_t written = blaze_rt_i256_format(value, 10u, text, sizeof text);
  fwrite(text, 1, written, stdout);
}

void blaze_rt_print_i256_hex(const blaze_i256* value) {
  unsigned char text[80];
  const size_t written = blaze_rt_i256_format(value, 16u, text, sizeof text);
  fwrite(text, 1, written, stdout);
}
`;

/**
 * The runtime the compiler emits for `runtime: none`, on top of libc.
 *
 * A `danger` build leaves the guards out. Every one of them is a check the
 * program would otherwise make of itself, and the guards are the only
 * run-time safety checks a generated program carries: the IR holds no length
 * for an element access and no backend emits a check for one, so the magic
 * number, the overflow check and the caps are what stand between a released
 * pointer and a second use of it.
 *
 * What `danger` does not change is what the compiler proves before it lowers
 * anything: the IR is validated the same way, and a candidate is verified
 * against the contract and measured the same way. A `danger` build is a build
 * whose program stops defending itself once it is running.
 */
export function runtimeSourceSource(mode: BuildMode = "debug"): string {
  const guarded = String(mode) !== "danger";
  return `/* Generated by the blaze compiler. Do not edit. */
/* The clock the runtime reads is a POSIX one, and a strict C compilation hides
   it, so the feature level is named before any header is read. */
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <stdlib.h>
#ifdef __QNXNTO__
/* QNX declares aligned_alloc in <malloc.h> rather than <stdlib.h>. */
#include <malloc.h>
#endif
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "${RUNTIME_NAME}.h"

static const char* blaze_rt_last_message = "";

/* The small-block pool. A block is put in a class by the total it occupies
   rounded up to the granularity, and the class is what it is carved as and
   what it goes back onto when it is released. Sixteen classes of sixteen bytes
   each reach 256 bytes, which is a header, an alignment and a payload of a
   hundred and eighty six: every object a program builds out of fields, every
   short string, and every small buffer. Anything larger is the host's to give
   and the host's to take back. */
#define BLAZE_RT_SLAB_GRANULARITY 16u
#define BLAZE_RT_SLAB_CLASSES 16u
#define BLAZE_RT_SLAB_LARGEST (BLAZE_RT_SLAB_CLASSES * BLAZE_RT_SLAB_GRANULARITY)
/* How much is asked for at a time. A program that allocates very little pays
   for a slab it does not fill, and a program that allocates a great deal
   reaches the host often enough to matter either way. */
#define BLAZE_RT_SLAB_BYTES (256u * 1024u)

/* The most parts a team is cut into. A processor count is read from the host
   and nothing bounds it, and the jobs and the thread handles of a team are two
   arrays on the stack of whoever asked for it. Sixty-four is past any machine
   this will run on and small enough to sit there. */
#define BLAZE_RT_PARALLEL_PARTS 64

${guarded ? `/* A refusal is the runtime saying a value is not one it may use, which is a
   fault in the candidate rather than the source ending. It is written with a
   prefix of its own so a probe can tell it apart from a raise, whose message
   the source wrote and whose ending is a program's own. */
static void blaze_rt_refuse(const char* what) {
  fprintf(stderr, "blaze: internal: %s\\n", what);
  exit(2);
}` : "/* A danger build: this runtime does not check what it is handed, so it has nothing to refuse. */"}

/* The typed handle registry. A dynamic value is never a raw pointer: it is a
   tag, a subtype and a pair of 32-bit halves naming a slot and the generation
   of the slot. The entry holds the pointer, its length and its ownership, so
   no operation has to guess a type from the size of a number or read a word
   before an address. A released slot is reused only with a new generation,
   which is what stops a stale handle from naming a later object. */
typedef struct {
  uint32_t kind;
  uint32_t generation;
  uint32_t state;
  uint32_t ownership;
  uint32_t next_free;
  uint64_t length;
  uint64_t capacity;
  uint64_t references;
  void* pointer;
  const char* descriptor;
  uint32_t external;
  /* The pointer is a blaze_dyn from the boxed-value pool, rather than a raw
     string or block that happens to carry the same handle kind. */
  uint32_t dynamic;
} blaze_rt_entry;

static blaze_rt_entry* blaze_rt_registry = NULL;
static size_t blaze_rt_registry_count = 0;
static size_t blaze_rt_registry_capacity = 0;
static uint32_t blaze_rt_registry_free = 0;

${guarded ? `static void blaze_rt_bad_handle(const char* operation, const char* why) {
  fprintf(stderr, "blaze: invalid handle in %s: %s\\n", operation, why);
  exit(2);
}` : "/* A danger build: handles are checked for shape but not for liveness. */"}

/* A slot for a new object. The free list is threaded through the entries
   themselves, so it costs no second table, and a slot taken off it comes back
   with a generation one higher than the one its old handle carried. */
static uint32_t blaze_registry_reserve(void) {
  if (blaze_rt_registry_free != 0) {
    const uint32_t index = blaze_rt_registry_free;
    blaze_rt_entry* entry = &blaze_rt_registry[index - 1];
    blaze_rt_registry_free = entry->next_free;
    entry->generation += 1;
    return index;
  }
  if (blaze_rt_registry_count == blaze_rt_registry_capacity) {
    const size_t next = blaze_rt_registry_capacity == 0 ? 64 : blaze_rt_registry_capacity * 2;
    if (next > BLAZE_RT_MAX_ALLOCATION / sizeof(blaze_rt_entry)) {
      fprintf(stderr, "blaze: handle registry too large\\n");
      exit(2);
    }
    blaze_rt_entry* grown = (blaze_rt_entry*)realloc(blaze_rt_registry, next * sizeof(blaze_rt_entry));
    if (grown == NULL) {
      fprintf(stderr, "blaze: out of memory growing the handle registry\\n");
      exit(2);
    }
    blaze_rt_registry = grown;
    blaze_rt_registry_capacity = next;
  }
  blaze_rt_registry_count += 1;
  return (uint32_t)blaze_rt_registry_count;
}

/* Registers an object and answers the handle a program holds for it. Ownership
   says whether a release frees the pointer: a C literal and a host buffer are
   external and are borrowed, never freed here. */
static BlazeValue blaze_registry_register(uint32_t kind, void* pointer, uint64_t length, uint32_t ownership) {
  const uint32_t index = blaze_registry_reserve();
  blaze_rt_entry* entry = &blaze_rt_registry[index - 1];
  entry->kind = kind;
  entry->state = BLAZE_ENTRY_LIVE;
  entry->ownership = ownership;
  entry->next_free = 0;
  entry->length = length;
  entry->capacity = length;
  entry->references = 1;
  entry->pointer = pointer;
  entry->descriptor = NULL;
  entry->external = 0;
  entry->dynamic = 0;
  return blaze_value_handle(kind, index, entry->generation);
}

/* The entry a handle names, validated before anything dereferences its
   pointer. A value of the wrong tag, a subtype that does not match the
   operation, an index out of the table, a released slot and a generation that
   does not match are all refusals, not guesses. */
static blaze_rt_entry* blaze_registry_get(const BlazeValue* value, uint32_t kind, const char* operation) {
${guarded ? `  if (value->tag != BLAZE_VALUE_HANDLE) blaze_rt_bad_handle(operation, "not a handle");
  if (value->kind != kind) blaze_rt_bad_handle(operation, "wrong handle type");` : ""}
  const uint32_t index = blaze_value_index(value);
  if (index == 0 || index > blaze_rt_registry_count) {
${guarded ? `    blaze_rt_bad_handle(operation, "index out of range");` : ""}
    return NULL;
  }
  blaze_rt_entry* entry = &blaze_rt_registry[index - 1];
${guarded ? `  if (entry->state != BLAZE_ENTRY_LIVE) blaze_rt_bad_handle(operation, "released handle");
  if (entry->generation != blaze_value_generation(value)) blaze_rt_bad_handle(operation, "stale handle");` : ""}
  return entry;
}

static uint64_t blaze_registry_length(const BlazeValue* value, uint32_t kind, const char* operation) {
  blaze_rt_entry* entry = blaze_registry_get(value, kind, operation);
  return entry == NULL ? 0 : entry->length;
}

/* The entry a handle payload names, or NULL where the slot is out of range,
   released or stale. Defined with the boxed-value registry below. */
static blaze_rt_entry* blaze_registry_entry_of_payload(uint64_t payload);
static double blaze_dyn_untagged(BlazeValue value);

/* Releases a slot and makes every handle that named it stale. An external
   buffer is borrowed and is never freed here. */
static void blaze_registry_release(const BlazeValue* value, uint32_t kind, const char* operation) {
  blaze_rt_entry* entry = blaze_registry_get(value, kind, operation);
  if (entry == NULL) return;
  if (entry->ownership == BLAZE_ENTRY_OWNED && entry->pointer != NULL) free(entry->pointer);
  entry->pointer = NULL;
  entry->length = 0;
  entry->state = BLAZE_ENTRY_RELEASED;
  entry->next_free = blaze_rt_registry_free;
  blaze_rt_registry_free = blaze_value_index(value);
}

/* A dynamically sized table of module-level values. A slot past the end is an
   error rather than the slot zero an earlier fixed array silently answered. */
static BlazeValue* blaze_rt_globals = NULL;
static size_t blaze_rt_global_slots = 0;

static BlazeValue* blaze_global_at(uint64_t slot, const char* operation) {
  if (slot >= blaze_rt_global_slots) {
${guarded ? `    fprintf(stderr, "blaze: global slot %llu out of range in %s\\n", (unsigned long long)slot, operation);
    exit(2);` : ""}
    return NULL;
  }
  return &blaze_rt_globals[slot];
}

static void blaze_global_grow(uint64_t slot) {
  if (slot < blaze_rt_global_slots) return;
  const size_t next = (size_t)slot + 1;
  if (next > BLAZE_RT_MAX_ALLOCATION / sizeof(BlazeValue)) {
    fprintf(stderr, "blaze: too many global slots\\n");
    exit(2);
  }
  BlazeValue* grown = (BlazeValue*)realloc(blaze_rt_globals, next * sizeof(BlazeValue));
  if (grown == NULL) {
    fprintf(stderr, "blaze: out of memory growing the global table\\n");
    exit(2);
  }
  for (size_t at = blaze_rt_global_slots; at < next; at += 1) grown[at] = blaze_value_null();
  blaze_rt_globals = grown;
  blaze_rt_global_slots = next;
}

/* A pointer-keyed side table over the registry. A value whose bits name one of
   these entries has a kind and a length in the entry; nothing is read before
   the pointer and no numeric range is taken as evidence of an address. The
   table is exact: an arbitrary number that happens to be large is not a
   pointer, because no pointer was registered at that address. */
typedef struct {
  const void* pointer;
  uint32_t slot;
} blaze_rt_pointer_slot;

static blaze_rt_pointer_slot* blaze_rt_pointer_index = NULL;
static size_t blaze_rt_pointer_count = 0;
static size_t blaze_rt_pointer_capacity = 0;

static void blaze_pointer_remember(const void* pointer, uint32_t slot) {
  if (pointer == NULL) return;
  if (blaze_rt_pointer_count == blaze_rt_pointer_capacity) {
    const size_t next = blaze_rt_pointer_capacity == 0 ? 64 : blaze_rt_pointer_capacity * 2;
    if (next > BLAZE_RT_MAX_ALLOCATION / sizeof(blaze_rt_pointer_slot)) {
      fprintf(stderr, "blaze: pointer index too large\\n");
      exit(2);
    }
    blaze_rt_pointer_slot* grown = (blaze_rt_pointer_slot*)realloc(blaze_rt_pointer_index, next * sizeof(blaze_rt_pointer_slot));
    if (grown == NULL) {
      fprintf(stderr, "blaze: out of memory growing the pointer index\\n");
      exit(2);
    }
    blaze_rt_pointer_index = grown;
    blaze_rt_pointer_capacity = next;
  }
  blaze_rt_pointer_index[blaze_rt_pointer_count].pointer = pointer;
  blaze_rt_pointer_index[blaze_rt_pointer_count].slot = slot;
  blaze_rt_pointer_count += 1;
}

static uint32_t blaze_pointer_find(const void* pointer) {
  if (pointer == NULL) return 0;
  for (size_t at = 0; at < blaze_rt_pointer_count; at += 1) {
    if (blaze_rt_pointer_index[at].pointer == pointer) return blaze_rt_pointer_index[at].slot;
  }
  return 0;
}

/* Forget one pointer, or every pointer in a range a region is about to reuse.
   A slot left behind would name an object whose memory has gone back to the
   allocator, which is the stale-handle bug the registry exists to prevent. */
static void blaze_pointer_forget(const void* pointer) {
  for (size_t at = 0; at < blaze_rt_pointer_count; at += 1) {
    if (blaze_rt_pointer_index[at].pointer != pointer) continue;
    blaze_rt_pointer_index[at] = blaze_rt_pointer_index[blaze_rt_pointer_count - 1];
    blaze_rt_pointer_count -= 1;
    return;
  }
}

static void blaze_pointer_forget_range(const void* base, const void* end) {
  if (base == NULL || end <= base) return;
  size_t at = 0;
  while (at < blaze_rt_pointer_count) {
    const void* pointer = blaze_rt_pointer_index[at].pointer;
    if (pointer >= base && pointer < end) {
      blaze_rt_pointer_index[at] = blaze_rt_pointer_index[blaze_rt_pointer_count - 1];
      blaze_rt_pointer_count -= 1;
    } else {
      at += 1;
    }
  }
}

/* The entry a pointer names, when it names one. A miss answers a null handle
   rather than a guessed type: a C literal and an arbitrary number are both
   values the runtime did not allocate. */
static BlazeValue blaze_pointer_value(const void* pointer) {
  const uint32_t slot = blaze_pointer_find(pointer);
  if (slot == 0) return blaze_value_null();
  blaze_rt_entry* entry = &blaze_rt_registry[slot - 1];
  return blaze_value_handle(entry->kind, slot, entry->generation);
}

/* An external resource as the tagged ABI carries it: the resource type in the
   kind, the handle in the payload. A resource never passes as a number or a
   raw pointer, and a wrong type is refused before its storage is read. */
static BlazeValue blaze_external_value(uint32_t kind, void* pointer) {
  BlazeValue value = blaze_registry_register(kind, pointer, 0, BLAZE_ENTRY_OWNED);
  blaze_rt_registry[blaze_value_index(&value) - 1].external = 1;
  value.tag = BLAZE_VALUE_EXTERNAL;
  return value;
}

static void* blaze_external_pointer(const BlazeValue* value, uint32_t kind, const char* operation) {
  if (value->tag != BLAZE_VALUE_EXTERNAL || value->kind != kind) return NULL;
  blaze_rt_entry* entry = blaze_registry_entry_of_payload(value->payload);
  if (entry == NULL || entry->kind != kind) return NULL;
  return entry->pointer;
}

/* The storage a typed handle names, or NULL where the handle is not one the
   runtime registered at that kind. */
static void* blaze_pointer_of_value(const BlazeValue* value, uint32_t kind, const char* operation) {
  blaze_rt_entry* entry = blaze_registry_get(value, kind, operation);
  return entry == NULL ? NULL : entry->pointer;
}

/* Registers a block of elements with the length it was allocated for. The
   length is the one a JSON writer counts elements with, so no header is read
   to find out how many elements a slice holds. A view may name an address that
   already has a full-block entry; its exact length replaces that metadata. */
static void blaze_pointer_array(void* pointer, uint64_t bytes, uint32_t ownership) {
  if (pointer == NULL) return;
  const uint32_t slot = blaze_pointer_find(pointer);
  if (slot != 0) {
    blaze_rt_entry* entry = &blaze_rt_registry[slot - 1];
    if (entry->kind == BLAZE_HANDLE_ARRAY) {
      entry->length = bytes;
      entry->capacity = bytes;
    }
    return;
  }
  BlazeValue handle = blaze_registry_register(BLAZE_HANDLE_ARRAY, pointer, bytes, ownership);
  blaze_pointer_remember(pointer, blaze_value_index(&handle));
}

/* The layout descriptor of a record, or NULL where a pointer names no record.
   A value the runtime did not allocate has no layout, whatever its magnitude. */
static const char* blaze_pointer_descriptor(const void* pointer) {
  const BlazeValue value = blaze_pointer_value(pointer);
  if (!blaze_value_is_handle(&value, BLAZE_HANDLE_RECORD)) return NULL;
  return blaze_rt_registry[blaze_value_index(&value) - 1].descriptor;
}

/* One subtraction and, where the guards are in, two comparisons. It is on the
   path of every retain and every release, and -ffunction-sections makes it a
   call rather than a few instructions. blaze_rt_class_of below is inlined for
   the same reason. */
static inline __attribute__((always_inline)) blaze_rt_header* blaze_rt_header_of(void* pointer) {
  blaze_rt_header* header = (blaze_rt_header*)((char*)pointer - BLAZE_RT_HEADER_SIZE);
${guarded ? `  if (header->magic != BLAZE_RT_MAGIC) blaze_rt_refuse("not a live runtime pointer");
  if (header->alignment == 0 || (header->alignment & (header->alignment - 1)) != 0) {
    blaze_rt_refuse("corrupt runtime header");
  }` : ""}
  return header;
}

/* The size of count elements, refused when the product would leave the range
   the runtime hands out: a wrapped size allocates a block far smaller than
   the array the caller is about to write into, so the first element ends up
   corrupting the heap. */
static size_t blaze_rt_array_bytes(size_t count, size_t elementSize${guarded ? ", const char* who" : ""}) {
${guarded ? `  if (elementSize != 0 && count > BLAZE_RT_MAX_ALLOCATION / elementSize) {
    fprintf(stderr, "blaze: internal: %s: request too large\\n", who);
    exit(2);
  }` : ""}
  return count * elementSize;
}

/* A small block comes out of a slab, which is one large cleared region the
   runtime carves blocks from, and a block that is released goes back onto the
   list of its own class rather than to the host allocator.

   This is where most of the time of a program that builds a lot of values
   goes. A block of this size is a header, a payload of a few words and the
   alignment slack below, and asking the host allocator for each one costs more
   than every instruction the program itself spends on the value. What is left
   is the first touch of the memory, which no allocator can take away: a block
   the program asked for is a block the program has to have.

   A block is pooled only when it is cleared and only when its alignment is no
   wider than the granularity, and both of those make the block's own header
   sit at a fixed distance from the start of its class. A cleared slab hands
   out memory that is already zero, so a block carved from one needs nothing
   written over its payload; a fixed offset means a block taken off a release
   list is cleared by writing over the whole class rather than over a payload
   whose place in the class would have to be worked out. A block that is not
   cleared, or that is aligned more widely than the granularity, or that is
   larger than the largest class, is the host's to give and the host's to take
   back — the last of those because a slab is never handed back, and a program
   that allocates one large block and frees it should get that memory again. */
/* The pool is per thread, and that is what lets a turn of a parallel loop
   allocate. Two turns carving out of one cursor and pushing onto one list is
   what made an allocating turn unsafe before: the cursor is read, advanced and
   written by every thread at once, so two turns are handed the same block and
   two blocks are linked into one list. A pool of its own per thread removes
   the race outright rather than locking it away — there is nothing left to
   share, so no lock is bought and no turn waits on one.

   A block released by a thread other than the one that carved it goes onto
   the releasing thread's list rather than back to where it came from, which
   is sound because a slab is never handed back to the host: the memory a
   block sits in stays mapped whatever list it is on, and a block on this
   thread's list is only ever handed to this thread. The cost of that is that
   blocks migrate towards whoever is releasing most, which for a program whose
   turns each build and drop their own values is the right direction anyway.

   What the per-thread pool does not make safe is the reference count, which is
   one number every turn shares: a turn that retains or releases a value
   another turn also holds is still refused by the rule that marks loops
   parallel. What it makes safe is a turn that builds values of its own and
   lets them go, which is the shape "out[i] = build(in[i])" has. */
static _Thread_local char* blaze_rt_slab_at = NULL;
static _Thread_local char* blaze_rt_slab_end = NULL;
static _Thread_local blaze_rt_header* blaze_rt_released[BLAZE_RT_SLAB_CLASSES];

/* A region is the same kind of cursor as a slab, and it has the same reason to
   be per thread. The difference is that it is rewound rather than recycled one
   block at a time: a turn that builds a tree and walks it takes one region,
   and the turn after it starts the region again from the same place, so the
   nodes of the next tree are written over the ones just walked.

   That is where most of the time of such a program goes without it. A tree of
   depth d is 2^d nodes of a few words each, and a program asked for one
   thousand of them is asked for a gigabyte of memory it will never read again.
   Handing that out fresh costs the kernel a fault per page and a cache miss
   per node, and rewind makes the working set small enough to stay in cache.

   The cursor is rewound and never copied. A block holds pointers to the blocks
   beside it, so growing the region by moving what it already holds would
   leave every one of those pointers aimed at where a block used to be; a
   region that has run out is abandoned for a larger one instead, and the
   abandoned one is still the right size for whatever needs it to be. */
static _Thread_local char* blaze_rt_region_base = NULL;
static _Thread_local char* blaze_rt_region_at = NULL;
static _Thread_local char* blaze_rt_region_end = NULL;
static _Thread_local size_t blaze_rt_region_room = 0;
static _Thread_local unsigned blaze_rt_region_depth = 0;
/* The loop whose turn owns the current base, named by the call site that
   entered it. A base is only rewound by the same loop's next turn: a different
   loop or a call into another function starts its own base at the current
   cursor, so it cannot hand out, or take back, a block the caller still
   holds. */
static _Thread_local uint64_t blaze_rt_region_owner = 0;
/* One entry per open marked-loop invocation: where its cursor began and which
   slab that base was in. A rewind uses the base only while the slab is still
   the one the invocation began in; a turn that filled the slab starts its
   notice in the fresh one, and the old blocks are abandoned, not freed. */
typedef struct { char* base; char* slab; } blaze_rt_region_scope;
static _Thread_local blaze_rt_region_scope blaze_rt_region_scopes[64];

/* How much a region asks for when it starts. It is big enough that the tree of
   a benchmark run is built without ever reaching for a second one, and small
   enough that a program which asks for one keeps one slab's worth. */
#define BLAZE_RT_REGION_BYTES (4u * 1024u * 1024u)

/* The class a block of total bytes at the given alignment belongs to,
   counting from one, or zero for a block the host is asked for. A class is
   never zero for a block that can be pooled, because the smallest block is a
   header and an alignment and no payload at all.

   It is marked always_inline rather than left to the C compiler's own
   judgement, and the reason is -ffunction-sections: every entry point is
   given a section of its own so that the link can drop the ones a program never
   reached, and a function of its own section is a call rather than a few
   instructions folded into its caller. That is what the flag is for, and this
   helper is not an entry point — it is three instructions on the path of every
   allocation, so as a call it costs a frame and a branch per allocation to say
   something the caller could have worked out for itself. */
static inline __attribute__((always_inline)) size_t blaze_rt_class_of(size_t total, size_t alignment) {
  if (total > BLAZE_RT_SLAB_LARGEST || alignment > BLAZE_RT_SLAB_GRANULARITY) return 0;
  return (total + BLAZE_RT_SLAB_GRANULARITY - 1) / BLAZE_RT_SLAB_GRANULARITY;
}

/* A block with room for the bytes of payload asked for, and optionally cleared.

   The alignment is added to the size on top of the payload rather than taken
   out of the slack the host allocator leaves. It looks like 16 wasted bytes on
   every block, and on a one-byte payload it is 16 of 65, but those bytes are
   what a read past the end of an array lands on: the program is allowed to
   read past what it filled, there is no bounds check at any mode because the
   IR holds no length for an element access, and the source language answers
   that read as a zero. A block sized without the slack put the read into the
   allocator's own rounding, which is not zero, and a while loop over an array
   then ran past the values it was given. */
static void* blaze_rt_region_take(size_t total, size_t bytes, size_t alignment, int cleared);

/* The room a region advances its cursor by for a block of this payload.

   A block that is cleared keeps a whole alignment of room past the end of its
   payload. Those bytes are what a read past the end of the block answers with:
   the program is allowed to make that read and the language answers it as a
   zero, and the clear is what makes that answer true.

   A block that is not cleared has no such answer to give — the caller of an
   uncleared block writes every byte of its payload before reading any — so the
   only room it needs past the header is what places the payload on the
   alignment it asked for. The header is three sixteens long, so a payload
   placed at the header's end is already placed on every alignment up to
   sixteen, as long as the cursor is 16-byte aligned; rounding the room up to
   sixteen is what keeps it so for the block after this one.

   This is most of a program's working set where a marked loop builds a value
   per turn: a node of sixteen bytes advanced the cursor by eighty before and
   by sixty-four after, so a loop that builds a tree of such nodes touches a
   fifth less memory. */
static size_t blaze_rt_region_span(size_t bytes, size_t alignment, int cleared) {
  const size_t slack = cleared ? BLAZE_RT_DEFAULT_ALIGNMENT : 0;
  if (alignment <= BLAZE_RT_DEFAULT_ALIGNMENT) {
    return (bytes + BLAZE_RT_HEADER_SIZE + slack + BLAZE_RT_DEFAULT_ALIGNMENT - 1) & ~(size_t)(BLAZE_RT_DEFAULT_ALIGNMENT - 1);
  }
  /* A payload placed on an alignment past sixteen needs the slack for its own
     placement, wherever it is: the cursor is 16-byte aligned and the payload is
     at most an alignment less a sixteen past the header. */
  return (bytes + alignment + BLAZE_RT_HEADER_SIZE + BLAZE_RT_DEFAULT_ALIGNMENT - 1) & ~(size_t)(BLAZE_RT_DEFAULT_ALIGNMENT - 1);
}

static void* blaze_rt_block(size_t bytes, size_t alignment, int cleared) {
  if (alignment == 0) alignment = BLAZE_RT_DEFAULT_ALIGNMENT;
${guarded ? `  /* The payload is placed with a mask, which only places it for a power of
     two, and an alignment past the cap names no block the runtime can give. */
  if ((alignment & (alignment - 1)) != 0) blaze_rt_refuse("object alignment must be a power of two");
  /* The budget the next line checks against is the cap less the alignment less
     the header, and an alignment at the cap leaves that subtraction to wrap:
     the guard reads as the whole size_t range, every request is under it, and
     the total below wraps into a small allocation whose payload is then
     placed a terabyte away from the block that was actually mapped. The cap
     has to leave room for the header as well as for the payload. */
  if (alignment > BLAZE_RT_MAX_ALLOCATION - BLAZE_RT_HEADER_SIZE) blaze_rt_refuse("object alignment is too large");
  if (bytes > BLAZE_RT_MAX_ALLOCATION - alignment - BLAZE_RT_HEADER_SIZE) blaze_rt_refuse("request too large");` : ""}
  const size_t total = bytes + alignment + BLAZE_RT_HEADER_SIZE;
  if (blaze_rt_region_depth > 0) return blaze_rt_region_take(blaze_rt_region_span(bytes, alignment, cleared), bytes, alignment, cleared);
  const size_t cls = cleared ? blaze_rt_class_of(total, alignment) : 0;
  if (cls != 0) {
    /* The header of a pooled block is at the start of its class, so the payload
       is a fixed distance from it and the class is the whole of what the block
       occupies. A block taken off a release list is memory the program has
       already had and written to, so it is cleared here rather than asked for
       again, and the header goes down in the same pass. */
    blaze_rt_header* header = blaze_rt_released[cls - 1];
    if (header != NULL) {
      blaze_rt_released[cls - 1] = (blaze_rt_header*)header->base;
      /* Only the payload is cleared. The header is written in full by the five
         stores below, and the one field of it that is not — the free-list link
         a release pushes, and the zero that tells a pooled block from one the
         host gave out — is zeroed here on its own. Clearing the whole class
         writes those bytes twice, and a program that recycles a block on every
         allocation writes them twice for every one of them. */
      header->base = NULL;
      memset((char*)header + BLAZE_RT_HEADER_SIZE, 0, cls * BLAZE_RT_SLAB_GRANULARITY - BLAZE_RT_HEADER_SIZE);
    } else {
      const size_t span = cls * BLAZE_RT_SLAB_GRANULARITY;
      if ((size_t)(blaze_rt_slab_end - blaze_rt_slab_at) < span) {
        char* slab = (char*)calloc(1, BLAZE_RT_SLAB_BYTES);
${guarded ? "        if (slab == NULL) blaze_rt_refuse(\"out of memory\");" : ""}
        blaze_rt_slab_at = slab;
        blaze_rt_slab_end = slab + BLAZE_RT_SLAB_BYTES;
      }
      header = (blaze_rt_header*)blaze_rt_slab_at;
      blaze_rt_slab_at += span;
    }
    header->length = bytes;
    header->alignment = alignment;
    header->references = 1;
    header->capacity = bytes;
    header->descriptor = NULL;
    header->reserved = 0;
    header->magic = BLAZE_RT_MAGIC;
    return (char*)header + BLAZE_RT_HEADER_SIZE;
  }
  char* base = cleared ? (char*)calloc(1, total) : (char*)malloc(total);
${guarded ? "  if (base == NULL) blaze_rt_refuse(\"out of memory\");" : ""}
  const uintptr_t start = (uintptr_t)(base + BLAZE_RT_HEADER_SIZE);
  const uintptr_t aligned = (start + alignment - 1) & ~(uintptr_t)(alignment - 1);
  blaze_rt_header* header = (blaze_rt_header*)(aligned - BLAZE_RT_HEADER_SIZE);
  header->magic = BLAZE_RT_MAGIC;
  header->base = base;
  header->length = bytes;
  header->alignment = alignment;
  header->references = 1;
  header->capacity = bytes;
  header->descriptor = NULL;
  header->reserved = 0;
  return (void*)aligned;
}

/* The marker a block of a region carries.

   A block of a region is neither the host's nor the slab's: the region owns
   the memory and hands it out again on the next turn, so a release of one
   must not put it on the slab's released list. The slab would hand those
   bytes out again while the region is still rewound over them, and two
   blocks would be live in one piece of memory.

   The marker is what tells the two apart. The base of a pooled block is
   nothing while the block is live and the address of the next block of its
   class once it is released, so nothing else the runtime hands out carries
   this address. */
#define BLAZE_RT_REGION_MARK ((void *)(uintptr_t)1)

/* A block out of the region that is open, laid out exactly as a block out of a
   slab is: the header first, then the payload placed with the alignment the
   allocation asked for, and slack enough for that placement to stay inside the
   span the cursor is advanced by. */
static void* blaze_rt_region_take(size_t total, size_t bytes, size_t alignment, int cleared) {
  if (blaze_rt_region_at == NULL || (size_t)(blaze_rt_region_end - blaze_rt_region_at) < total) {
    /* A region that filled up was asked for more room than it had, so the next
       one it asks for is twice what this one was, and never less. A region that
       asked for the same size every time it filled would hand the host a fresh
       block on every turn and move the rewind point onto it, which is the whole
       thing the region exists to avoid: the turns of a loop are the same turns,
       and a loop that fills one region fills it every time. */
    size_t room = blaze_rt_region_room < BLAZE_RT_REGION_BYTES ? BLAZE_RT_REGION_BYTES : blaze_rt_region_room * 2;
    while (room < total) room += room;
    char* fresh = (char*)aligned_alloc(64, room);
${guarded ? '    if (fresh == NULL) blaze_rt_refuse("out of memory");' : ""}
    /* A block the region has not handed anything out of yet holds nothing this
       turn is still using, so it goes back rather than being left for the host
       to reclaim. One the turn has already built into is left alone: it holds
       the tree so far, and moving that is what a copy would break. */
    if (blaze_rt_region_at == blaze_rt_region_base) free(blaze_rt_region_base);
    blaze_rt_region_room = room;
    blaze_rt_region_base = fresh;
    blaze_rt_region_at = fresh;
    blaze_rt_region_end = fresh + room;
  }
  blaze_rt_header* header = (blaze_rt_header*)blaze_rt_region_at;
  blaze_rt_region_at += total;
  char* start = (char*)header + BLAZE_RT_HEADER_SIZE;
  char* aligned = (char*)(((uintptr_t)start + alignment - 1) & ~(uintptr_t)(alignment - 1));
  header->length = bytes;
  header->alignment = alignment;
  header->references = 1;
  header->capacity = bytes;
  header->magic = BLAZE_RT_MAGIC;
  /* The block is the region's: the region owns the memory and hands it out
     again on the next turn, so a release of this one must not put it on the
     slab's list. The marker is what says so. */
  header->base = BLAZE_RT_REGION_MARK;
  /* Cleared as a whole block rather than as a payload: aligned_alloc clears
     nothing, and the bytes between the payload and the end of the block are
     what a read past the end of an array lands on, which the language answers
     as a zero. Every other cleared path here -- the recycled block above and
     the host calloc below -- zeroes them with the payload, and a region that
     left them holding whatever the previous turn wrote there turns a
     "while (a[i]) i++" into a run off the end of the array. The end of the
     block is where the cursor now is, so the clear never reaches into the
     block after it. */
  if (cleared) memset(aligned, 0, (size_t)((char*)header + total) - (size_t)aligned);
  return aligned;
}

void blaze_rt_initialize(void) {
  setbuf(stdout, NULL);
  /* The random source is the host's. glibc seeds rand() with 1 when nothing
     seeds it, so every process drew the same identifiers and the verifier's
     random vectors were the same vectors on every native run. */
  unsigned seed = 0;
  FILE* source = fopen("/dev/urandom", "rb");
  if (source != NULL) {
    if (fread(&seed, sizeof seed, 1, source) != 1) seed = 0;
    fclose(source);
  }
  if (seed == 0) seed = (unsigned)(time(NULL) ^ (unsigned long)getpid());
  srand(seed);
}

void blaze_rt_finalize(void) {}

void blaze_rt_region_enter(void) {
  /* The rewind is the whole of what a region is for, and it is only sound at
     the outermost one. A turn of a marked loop may call a function whose own
     turn is marked too — the compiler marks the innermost loop it can on a
     path, which is a statement about one body and says nothing about a call
     into another — and a rewind inside that call hands the outer turn's blocks
     out a second time while the outer turn is still reading them. So a nested
     enter shares the cursor the outer region is filling rather than rewinding
     it, and the inner loop loses its own reuse and keeps its blocks sound. */
  if (blaze_rt_region_depth++ == 0) {
    // The caller's address is one per emitted loop: the same loop on its next
    // turn answers the same address, and a different loop or function answers
    // another. Only the same loop may rewind the base; a new one starts a base
    // where the cursor already stands, so the blocks before it are left alone.
    const uint64_t owner = (uint64_t)(uintptr_t)__builtin_return_address(0);
    if (blaze_rt_region_owner == owner) {
      blaze_pointer_forget_range(blaze_rt_region_base, blaze_rt_region_end);
      blaze_rt_region_at = blaze_rt_region_base;
    } else {
      blaze_rt_region_owner = owner;
      blaze_rt_region_base = blaze_rt_region_at;
    }
  }
}

void blaze_rt_region_leave(void) {
  /* Saturating, because a turn that leaves early leaves the region early and
     the compiler writes the closing call on the path out of the body as well.
     One call too many ends the outermost region; one call too few would leave
     the thread allocating from a cursor nothing rewinds again. */
  if (blaze_rt_region_depth > 0) blaze_rt_region_depth -= 1;
}

void blaze_rt_region_begin(void) {
  if (blaze_rt_region_depth < 64) {
    blaze_rt_region_scopes[blaze_rt_region_depth].base = blaze_rt_region_at;
    blaze_rt_region_scopes[blaze_rt_region_depth].slab = blaze_rt_region_base;
  }
  blaze_rt_region_depth += 1;
}

void blaze_rt_region_rewind(void) {
  if (blaze_rt_region_depth == 0) return;
  const unsigned at = blaze_rt_region_depth - 1;
  if (at >= 64) return;
  char* base = blaze_rt_region_scopes[at].base;
  // A slab that filled is abandoned rather than moved, so an invocation whose
  // turn outgrew it continues in the fresh slab and rewinds from its start.
  if (blaze_rt_region_scopes[at].slab != blaze_rt_region_base) base = blaze_rt_region_base;
  if (base == NULL) base = blaze_rt_region_base;
  if (base == NULL) return;
  blaze_pointer_forget_range(base, blaze_rt_region_end);
  blaze_rt_region_at = base;
  blaze_rt_region_scopes[at].base = base;
  blaze_rt_region_scopes[at].slab = blaze_rt_region_base;
}

void blaze_rt_region_finish(void) {
  if (blaze_rt_region_depth > 0) blaze_rt_region_depth -= 1;
}

/* What one thread of a team is handed: the turn to run, the frame to read it
   out of, and which part of the counters this thread answers. */
typedef struct blaze_rt_turn_job {
  void (*turn)(void*, size_t, size_t);
  void* frame;
  size_t begin;
  size_t end;
} blaze_rt_turn_job;

static void* blaze_rt_run_part(void* argument) {
  blaze_rt_turn_job* job = (blaze_rt_turn_job*)argument;
  job->turn(job->frame, job->begin, job->end);
  return NULL;
}

/* How many parts the counters are cut into. One part per processor, and never
   more parts than there are counters to cut, because a part of nothing is a
   thread that was started to do no work at all.

   The cap is the cap the two arrays below are sized to, and it is applied here
   rather than trusted. A processor count is read from the host and nothing
   bounds it: a machine reporting more than BLAZE_RT_PARALLEL_PARTS online
   processors made this write a part past the end of each of the two arrays,
   over the caller's stack and into a frame that was live. */
static size_t blaze_rt_parts_for(size_t count) {
  long processors = sysconf(_SC_NPROCESSORS_ONLN);
  if (processors < 1) processors = 1;
  if ((size_t)processors > count) processors = (long)count;
  if ((size_t)processors > BLAZE_RT_PARALLEL_PARTS) processors = BLAZE_RT_PARALLEL_PARTS;
  return (size_t)processors;
}

/* A turn is a call the compiler emitted into the object it is linking, and this
   is what calls it. The parts are cut by hand rather than handed out through a
   shared counter, so the code here needs no atomics of its own: a thread is
   given the range it answers before it starts, and no two are given the same
   one. The counters themselves are contiguous, which is what lets a turn read
   the same memory in the same order whichever thread is running it.

   The last part is run by the calling thread rather than by one of its own, so
   a program of one processor spawns nothing and a program whose threads cannot
   be created runs every part here, in order. Either way the parts are joined
   before this returns, so a caller that reads an element a turn wrote reads it
   written rather than reads it while a thread is still writing it. */
void blaze_rt_parallel_for(size_t count, void (*turn)(void*, size_t, size_t), void* frame) {
  size_t parts = blaze_rt_parts_for(count);
  if (parts <= 1) {
    turn(frame, 0, count);
    return;
  }
  pthread_t threads[BLAZE_RT_PARALLEL_PARTS];
  blaze_rt_turn_job jobs[BLAZE_RT_PARALLEL_PARTS];
  size_t started = 0;
  for (size_t part = 0; part + 1 < parts; part += 1) {
    jobs[part].turn = turn;
    jobs[part].frame = frame;
    jobs[part].begin = count * part / parts;
    jobs[part].end = count * (part + 1) / parts;
    if (pthread_create(&threads[started], NULL, blaze_rt_run_part, &jobs[part]) != 0) break;
    started += 1;
  }
  /* The part no thread was given, which is the one this thread runs itself. A
     thread that could not be created leaves its part to be run here too, which
     is why this starts at the first part no thread took rather than at the
     last. */
  for (size_t part = started; part < parts; part += 1) {
    turn(frame, count * part / parts, count * (part + 1) / parts);
  }
  for (size_t at = 0; at < started; at += 1) pthread_join(threads[at], NULL);
}

void* blaze_rt_allocate(size_t bytes) {
  return blaze_rt_block(bytes, BLAZE_RT_DEFAULT_ALIGNMENT, 1);
}

void* blaze_rt_allocate_uninitialized(size_t bytes) {
  return blaze_rt_block(bytes, BLAZE_RT_DEFAULT_ALIGNMENT, 0);
}

void* blaze_rt_reallocate(void* pointer, size_t bytes) {
  if (pointer == NULL) return blaze_rt_allocate(bytes);
  blaze_rt_header* header = blaze_rt_header_of(pointer);
  /* A block asked to grow into room it already has is already that block. This
     is what makes a geometric growth policy free: the first append over a
     literal allocates once and every later one lands here. */
  if (bytes <= header->capacity) {
    if (bytes > header->length) memset((char*)pointer + header->length, 0, bytes - header->length);
    header->length = bytes;
    return pointer;
  }
  /* A block that grows *moves*: the bytes are copied into a new block and this
     one is released. Every other holder of it is therefore left holding the
     block that was just released, which is a use after free whatever the count
     says — carrying the count across the move would keep the new block alive for
     holders that are reading the old one, so the same dangling pointer with the
     count agreeing about it. A resize is the same program only where the caller
     holds the only reference, so that is what is asked here. */
${guarded ? '  if (header->references > 1) blaze_rt_refuse("a block that is resized must be the only reference to it");' : ""}
  /* Doubling is what keeps a loop of appends from being quadratic. The request
     is a floor rather than a target: a caller that asks for the exact size it
     needs still gets at least twice the block it had, so the next append of a
     similar size is free. */
  size_t wanted = header->capacity + header->capacity / 2 + 16;
  // A list that grows keeps being a list. The block moves, and the address the
  // registry remembered was the old one: a read of the grown block through the
  // dynamic bridge would find no entry and take its address for a number.
  const uint32_t oldSlot = blaze_pointer_find(pointer);
  const int wasArray = oldSlot != 0 && blaze_rt_registry[oldSlot - 1].kind == BLAZE_HANDLE_ARRAY;
  void* grown = blaze_rt_block(bytes < wanted ? wanted : bytes, header->alignment, 1);
  memcpy(grown, pointer, header->length);
  blaze_rt_release(pointer);
  if (grown != NULL && wasArray) blaze_pointer_array(grown, bytes, BLAZE_ENTRY_OWNED);
  return grown;
}

void* blaze_rt_retain(void* pointer) {
${guarded ? "  if (pointer == NULL) return NULL;" : ""}
  blaze_rt_header_of(pointer)->references += 1;
  return pointer;
}

void blaze_rt_release(void* pointer) {
  /* The ABI promises that a null pointer is ignored, in every mode. It is the
     runtime's own answer to a value that is nothing rather than a check the
     program makes of itself: a program releases a name when it goes out of
     scope, and a name whose value is nothing is a program that never made one,
     not a program that has to be told. Dropping this reads the header of a
     null pointer, which is a fault on the first release of a value that was
     never built. */
  if (pointer == NULL) return;
  /* A block of an open region is not recycled on its own. A block put on the
     released list of its class would be handed out again by the slab path
     while the region is rewound over the same memory, and two blocks would be
     live in one piece of it. The rewind takes the whole region instead, which
     is what the region exists for and what every block in it is there for. */
  if (blaze_rt_region_depth > 0) {
    /* The block is not recycled while the region is open — the rewind takes the
       whole region — but its count is still a count. Another holder of this block
       is not going away because this one released it, and a count that reads as
       nothing while two holders still hold it is what sends the *next* release
       down the recycling path for a block that is live: the class hands the same
       address out and two values are then one piece of memory. */
    blaze_rt_header* open = blaze_rt_header_of(pointer);
    if (open->references > 0) open->references -= 1;
    return;
  }
  blaze_rt_header* header = blaze_rt_header_of(pointer);
  if (header->references > 1) {
    header->references -= 1;
    return;
  }
  if (header->base == BLAZE_RT_REGION_MARK) {
    /* A block of a region whose region has closed. The region owns the memory
       and hands it out again on the next turn, so this block is not the slab's
       to keep: a block put on the slab's released list is handed out again by
       the slab path while the region is rewound over the same bytes, and two
       blocks would be live in one piece of it. The block is dropped instead:
       the memory is the region's, and the region is what hands it out again. */
    blaze_pointer_forget(pointer);
    header->references = 0;
${guarded ? "    header->magic = 0;" : ""}
    return;
  }
  if (header->base == NULL) {
    /* A block that came from a slab goes back onto the list of its own class
       rather than to the host, which is the whole of what the slab is for. The
       class is the size the block occupies, and its capacity and its alignment
       are the two that size is made of, so a block is put back on the class it
       was taken off: capacity and alignment do not change under a live block,
       because the block that grows into a new capacity is a new block. The magic
       is poisoned here as it is on the path below, because this block is dead
       too: a block that keeps it reads as live to every check, which is the one
       the release of a pooled block is most often missed by — a second release
       links it to itself and the class hands the same address out forever. The
       slab takes it back without looking at the magic (blaze_rt_block writes
       every header field afresh), so a poisoned entry is revalidated on the way
       out. */
    const size_t cls = blaze_rt_class_of(header->capacity + header->alignment + BLAZE_RT_HEADER_SIZE, header->alignment);
    if (cls != 0) {
      header->base = (void*)blaze_rt_released[cls - 1];
      blaze_rt_released[cls - 1] = header;
      blaze_pointer_forget(pointer);
${guarded ? "      header->magic = 0;" : ""}
      return;
    }
  }
  blaze_pointer_forget(pointer);
${guarded ? "  header->magic = 0;" : ""}
  free(header->base);
}

const char* blaze_rt_string_new(const unsigned char* bytes, size_t length) {
  /* The whole payload is written below, terminator included, so the block is
     not cleared first. */
  char* text = (char*)blaze_rt_allocate_uninitialized(length + 1);
  /* The length goes into the registry, not into a word before the pointer: a
     reader of a text never looks at memory it was not handed. */
  BlazeValue handle = blaze_registry_register(BLAZE_HANDLE_STRING, text, (uint64_t)length + 1, BLAZE_ENTRY_OWNED);
  blaze_pointer_remember(text, blaze_value_index(&handle));
  if (length > 0) memcpy(text, bytes, length);
  text[length] = '\\0';
  return text;
}

/* The length of a string. A string the runtime allocated has its length in its
   registry entry; a C literal the compiler wrote out has no entry and is
   measured by scanning the bytes it was given. Neither case reads a word before
   the pointer, so a literal beside unrelated read-only data is still a string
   and an arbitrary pointer is not taken for one. */
size_t blaze_rt_text_length(const char* text) {
  if (text == NULL) return 0;
  const BlazeValue value = blaze_pointer_value((const void*)text);
  if (blaze_value_is_handle(&value, BLAZE_HANDLE_STRING)) {
    return blaze_registry_length(&value, BLAZE_HANDLE_STRING, "blaze_rt_text_length") - 1;
  }
  return strlen(text);
}

size_t blaze_rt_string_length(const char* text) {
${guarded ? "  if (text == NULL) return 0;" : ""}
  return blaze_rt_header_of((void*)text)->length - 1;
}

/* Object.is on two numbers: the bits are what the question is about, so -0 and
   0 are different and a NaN is the same as itself, which == answers the other
   way round for both. */
double blaze_rt_number_same(BlazeValue left, BlazeValue right) {
  if (left.tag != BLAZE_VALUE_NUMBER || right.tag != BLAZE_VALUE_NUMBER) return 0.0;
  return left.payload == right.payload ? 1.0 : 0.0;
}

/* A whole number wrapped to a width: the low bits of the number, and for the
   signed one the sign of the highest of those bits carried up. A width of the
   whole carrier is the number itself. */
int64_t blaze_rt_as_uint_n(double bits, int64_t value) {
  if (bits <= 0.0) return 0;
  if (bits >= 64.0) return value;
  const uint64_t mask = (UINT64_C(1) << (unsigned)bits) - UINT64_C(1);
  return (int64_t)((uint64_t)value & mask);
}

int64_t blaze_rt_as_int_n(double bits, int64_t value) {
  if (bits <= 0.0) return 0;
  if (bits >= 64.0) return value;
  const unsigned shift = 64u - (unsigned)bits;
  const int64_t narrowed = (int64_t)((uint64_t)value << shift);
  return narrowed >> shift;
}

/* The wall clock, which is the one a build stamps its records with. The
   milliseconds are the double a source holds a date as, and the stamp is the
   text an ISO 8601 timestamp writes: UTC, to the millisecond, with the Z the
   language writes for it. */
double blaze_rt_fround(double value) {
  return (double)(float)value;
}

double blaze_rt_now_ms(void) {
  struct timespec parts;
  clock_gettime(CLOCK_REALTIME, &parts);
  return (double)parts.tv_sec * 1000.0 + (double)parts.tv_nsec / 1000000.0;
}

/* The cells a module-level value lives in. A compiled function has no
   environment, so a file's top-level counter is a slot here and every function
   that reads or writes it goes through these. The table grows on demand and a
   slot past its end is an error: the earlier fixed array answered slot zero,
   which made one module's counter another module's value. */
const char* blaze_rt_path_extname(const char* path) {
  if (path == NULL) return blaze_rt_string_new(NULL, 0);
  const char* base = strrchr(path, '/');
  base = base == NULL ? path : base + 1;
  const char* dot = strrchr(base, '.');
  if (dot == NULL || dot == base) return blaze_rt_string_new(NULL, 0);
  return blaze_rt_string_new((const unsigned char*)dot, strlen(dot));
}

const char* blaze_rt_exec_path(void) {
  char buffer[4096];
  const ssize_t written = readlink("/proc/self/exe", buffer, sizeof buffer - 1);
  if (written <= 0) return blaze_rt_string_new(NULL, 0);
  return blaze_rt_string_new((const unsigned char*)buffer, (size_t)written);
}

typedef struct {
  char* key;
  /* The whole tagged value, not just its number: a cell may hold a map, a
     list or another handle whose tag the next read needs to see again. */
  BlazeValue value;
} blaze_rt_state_cell;

static blaze_rt_state_cell* blaze_rt_state_cells = NULL;
static size_t blaze_rt_state_count = 0;
static size_t blaze_rt_state_capacity = 0;

/* A module value the program holds, by the name the module and the value
   spell together. The table grows once per cell and never gives one back, the
   same life the module's own values have. */
static blaze_rt_state_cell* blaze_rt_state_cell_of(const char* key) {
  if (key == NULL) return NULL;
  for (size_t index = 0; index < blaze_rt_state_count; index += 1) {
    if (strcmp(blaze_rt_state_cells[index].key, key) == 0) return &blaze_rt_state_cells[index];
  }
  if (blaze_rt_state_count + 1 >= blaze_rt_state_capacity) {
    const size_t capacity = blaze_rt_state_capacity ? blaze_rt_state_capacity * 2 : 32;
    blaze_rt_state_cell* grown = (blaze_rt_state_cell*)realloc(blaze_rt_state_cells, capacity * sizeof(blaze_rt_state_cell));
    if (grown == NULL) return NULL;
    blaze_rt_state_cells = grown;
    blaze_rt_state_capacity = capacity;
  }
  const size_t length = strlen(key);
  char* copied = (char*)malloc(length + 1);
  if (copied == NULL) return NULL;
  memcpy(copied, key, length + 1);
  blaze_rt_state_cell* cell = &blaze_rt_state_cells[blaze_rt_state_count];
  cell->key = copied;
  cell->value = blaze_value_number(0.0);
  blaze_rt_state_count += 1;
  return cell;
}

BlazeValue blaze_rt_state_get(const char* key) {
  blaze_rt_state_cell* cell = blaze_rt_state_cell_of(key);
  return cell == NULL ? blaze_value_null() : cell->value;
}

BlazeValue blaze_rt_state_set(const char* key, BlazeValue value) {
  blaze_rt_state_cell* cell = blaze_rt_state_cell_of(key);
  if (cell != NULL) cell->value = value;
  return value;
}

BlazeValue blaze_rt_global_get(double slot) {
  if (slot < 0.0) {
    fprintf(stderr, "blaze: negative global slot\\n");
    exit(2);
  }
  blaze_global_grow((uint64_t)slot);
  BlazeValue* cell = blaze_global_at((uint64_t)slot, "blaze_rt_global_get");
  return cell == NULL ? blaze_value_null() : *cell;
}
BlazeValue blaze_rt_global_set(double slot, BlazeValue value) {
  if (slot < 0.0) {
    fprintf(stderr, "blaze: negative global slot\\n");
    exit(2);
  }
  blaze_global_grow((uint64_t)slot);
  BlazeValue* cell = blaze_global_at((uint64_t)slot, "blaze_rt_global_set");
  if (cell != NULL) *cell = value;
  return value;
}
BlazeValue blaze_rt_global_post_inc(double slot) {
  BlazeValue before = blaze_rt_global_get(slot);
  blaze_rt_global_set(slot, blaze_value_number(blaze_value_number_of(&before) + 1.0));
  return before;
}
BlazeValue blaze_rt_global_post_dec(double slot) {
  BlazeValue before = blaze_rt_global_get(slot);
  blaze_rt_global_set(slot, blaze_value_number(blaze_value_number_of(&before) - 1.0));
  return before;
}

const char* blaze_rt_timestamp_iso(void) {
  const time_t now = time(NULL);
  struct tm parts;
  gmtime_r(&now, &parts);
  char text[32];
  const size_t written = strftime(text, sizeof text, "%Y-%m-%dT%H:%M:%S.000Z", &parts);
  return blaze_rt_string_new((const unsigned char*)text, written);
}

const char* blaze_rt_string_clone(const char* text) {
  return blaze_rt_string_new((const unsigned char*)text, blaze_rt_string_length(text));
}

/* The characters a URI component leaves as they are: the unreserved set of
   RFC 3986 and the four marks a JavaScript source keeps. Every other byte is
   percent-encoded, so a text of UTF-8 is encoded one byte at a time. */
const char* blaze_rt_encode_uri_component(const char* text) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const size_t length = strlen(text);
  char* out = (char*)malloc(length * 3 + 1);
  if (out == NULL) return blaze_rt_string_new(NULL, 0);
  static const char hex[] = "0123456789ABCDEF";
  size_t written = 0;
  for (size_t index = 0; index < length; index += 1) {
    const unsigned char letter = (unsigned char)text[index];
    const int unreserved = (letter >= 'A' && letter <= 'Z') || (letter >= 'a' && letter <= 'z') ||
      (letter >= '0' && letter <= '9') || letter == '-' || letter == '_' || letter == '.' ||
      letter == '!' || letter == '~' || letter == '*' || letter == '\\'' || letter == '(' || letter == ')';
    if (unreserved) {
      out[written] = (char)letter;
      written += 1;
      continue;
    }
    out[written] = '%';
    out[written + 1] = hex[(letter >> 4) & 0x0F];
    out[written + 2] = hex[letter & 0x0F];
    written += 3;
  }
  const char* made = blaze_rt_string_new((const unsigned char*)out, written);
  free(out);
  return made;
}

/* Two texts are compared by what they say and not by where they are: a text
   built at run time and one written out are two addresses that can say the
   same thing. A text that is nothing is the smaller of the two, so two texts
   that are nothing are the same thing, which is what a comparison of two
   absent values answers. */
int blaze_rt_text_compare(const char* left, const char* right) {
  if (left == NULL || right == NULL) {
    if (left == right) return 0;
    return left == NULL ? -1 : 1;
  }
  return strcmp(left, right);
}

const char* blaze_rt_string_append(const char* left, const char* right) {
  if (left == NULL) return right == NULL ? blaze_rt_string_new(NULL, 0) : blaze_rt_string_new((const unsigned char*)right, blaze_rt_text_length(right));
  if (right == NULL) return blaze_rt_string_new((const unsigned char*)left, blaze_rt_text_length(left));
  const size_t left_length = blaze_rt_text_length(left);
  const size_t right_length = blaze_rt_text_length(right);
  const size_t wanted = left_length + right_length + 1;
  /* The result is always a block of its own. The left string is a value the
     program may still be holding, and the runtime cannot tell whether it is:
     a text value is never retained and never released, so every text block's
     count is permanently one, and a count of one says only that this call is
     the first to have reached it — never that nothing else is looking at it.
     Writing into the block when the count is one is how a program that joined
     two literals into "x" + "y" and then interpolated that name with a "!" at
     the end printed the longer string for the name: the append landed in the
     bytes of a string two names were pointing at, and every later append to
     either of them rewrote the other.

     The room is still grown geometrically, so a string built in a loop copies
     its bytes a linear number of times rather than a quadratic one. */
  const size_t room = left_length * 2 + 16;
  char* joined = (char*)blaze_rt_allocate_uninitialized(wanted < room ? room : wanted);
  memcpy(joined, left, left_length);
  /* The right side is copied before anything is handed back, and a right side
     that is the left one is read out of the copy just made rather than out of
     the block being released. */
  memcpy(joined + left_length, right == left ? joined : right, right_length);
  blaze_rt_header_of(joined)->length = wanted;
  joined[left_length + right_length] = '\\0';
  return joined;
}

/* The whitespace a text may carry at its ends: the space the keyboard writes
   and the ends of a line a file of configuration is read with. The C library
   has a function for the question, but the runtime asks it of one character
   at a time in two places and a helper of its own says the one answer twice
   rather than reaching for a header the rest of the source never wants. */
static int blaze_rt_text_is_space(char character) {
  return character == ' ' || character == '\\t' || character == '\\n' || character == '\\r' || character == '\\v' || character == '\\f';
}

/* Where a needle first says itself in a text, counted in bytes from the
   front, and nowhere (-1) when it never does. A text that is nothing holds
   no needle at all, and a needle that is nothing is nowhere in one. */
/* The code point at a byte position: the text is bytes, so the position is a
   byte and the character there is the UTF-8 value it starts. Past the end is
   NaN, which is what the absent value is where the source wrote it. */
double blaze_rt_text_code_point_at(const char* text, double at) {
  if (text == NULL) return NAN;
  const long long pos = (long long)at;
  const long long length = (long long)blaze_rt_text_length(text);
  if (pos < 0 || pos >= length) return NAN;
  const unsigned char b0 = (unsigned char)text[pos];
  if (b0 < 0x80) return (double)b0;
  if ((b0 & 0xe0) == 0xc0 && pos + 1 < length) {
    const unsigned char b1 = (unsigned char)text[pos + 1];
    if ((b1 & 0xc0) == 0x80) return (double)(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    return NAN;
  }
  if ((b0 & 0xf0) == 0xe0 && pos + 2 < length) {
    const unsigned char b1 = (unsigned char)text[pos + 1];
    const unsigned char b2 = (unsigned char)text[pos + 2];
    if ((b1 & 0xc0) == 0x80 && (b2 & 0xc0) == 0x80) return (double)(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    return NAN;
  }
  if ((b0 & 0xf8) == 0xf0 && pos + 3 < length) {
    const unsigned char b1 = (unsigned char)text[pos + 1];
    const unsigned char b2 = (unsigned char)text[pos + 2];
    const unsigned char b3 = (unsigned char)text[pos + 3];
    if ((b1 & 0xc0) == 0x80 && (b2 & 0xc0) == 0x80 && (b3 & 0xc0) == 0x80) return (double)(((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
    return NAN;
  }
  return NAN;
}
/* The bytes a text is written as, copied into a block of its own. A text is a
   UTF-8 sequence of bytes, and what the encoder half of the decoder answers is
   the same bytes under the type a byte array is: the block's length is the
   count of them, with no terminator, because a byte array is not a text. */
const unsigned char* blaze_rt_text_bytes(const char* text) {
  const size_t length = text == NULL ? 0 : blaze_rt_text_length(text);
  unsigned char* bytes = (unsigned char*)blaze_rt_allocate_uninitialized(length == 0 ? 1 : length);
  if (length > 0) memcpy(bytes, text, length);
  blaze_rt_header_of(bytes)->length = length;
  return bytes;
}
/* The float a window of bytes holds at a byte offset, and the bytes a float is
   written into: a view of a block reads four bytes as an f32 or eight as an
   f64, and the C library's copy is the reinterpretation, which the language
   asks for exactly where a number is read out of the bytes another program
   wrote (a module's own encoding, above all). */
double blaze_rt_view_load_float(const unsigned char* block, double at, double width) {
  if (block == NULL) return 0.0;
  const size_t offset = (size_t)(long long)at;
  if (width == 4) {
    float value = 0.0f;
    memcpy(&value, block + offset, sizeof value);
    return (double)value;
  }
  if (width == 8) {
    double value = 0.0;
    memcpy(&value, block + offset, sizeof value);
    return value;
  }
  return 0.0;
}
void blaze_rt_view_store_float(unsigned char* block, double at, double value, double width) {
  if (block == NULL) return;
  const size_t offset = (size_t)(long long)at;
  if (width == 4) {
    const float narrow = (float)value;
    memcpy(block + offset, &narrow, sizeof narrow);
    return;
  }
  if (width == 8) memcpy(block + offset, &value, sizeof value);
}
long long blaze_rt_text_index_of(const char* text, const char* needle) {
  if (text == NULL || needle == NULL) return -1;
  const char* at = strstr(text, needle);
  return at == NULL ? -1 : (long long)(at - text);
}

/* The number a text states in its radix: the digits are read in that base,
   with an optional sign before them and leading whitespace skipped, and NaN
   where no digits are there. */
double blaze_rt_parse_int(const char* text, double radix) {
  if (text == NULL) return NAN;
  const int base = (int)radix;
  if (base < 2 || base > 36) return NAN;
  const char* at = text;
  while (*at == ' ' || *at == '\\t' || *at == '\\n' || *at == '\\r') at += 1;
  if (*at == '\\0') return NAN;
  int negative = 0;
  if (*at == '-') { negative = 1; at += 1; }
  else if (*at == '+') at += 1;
  if (*at == '\\0') return NAN;
  double answer = 0;
  int digits = 0;
  while (*at != '\\0') {
    int digit;
    if (*at >= '0' && *at <= '9') digit = *at - '0';
    else if (*at >= 'a' && *at <= 'z') digit = *at - 'a' + 10;
    else if (*at >= 'A' && *at <= 'Z') digit = *at - 'A' + 10;
    else break;
    if (digit >= base) break;
    answer = answer * (double)base + (double)digit;
    digits += 1;
    at += 1;
  }
  if (digits == 0) return NAN;
  return negative ? -answer : answer;
}
/* The text of one code point: the UTF-8 value it is, copied into a managed
   string. A value outside the range is the replacement character. */
const char* blaze_rt_from_code_point(double value) {
  const long long code = (long long)value;
  if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return blaze_rt_string_new((const unsigned char*)"\xef\xbf\xbd", 3);
  if (code < 0x80) {
    const unsigned char bytes[1] = { (unsigned char)code };
    return blaze_rt_string_new(bytes, 1);
  }
  if (code < 0x800) {
    const unsigned char bytes[2] = { (unsigned char)(0xc0 | (code >> 6)), (unsigned char)(0x80 | (code & 0x3f)) };
    return blaze_rt_string_new(bytes, 2);
  }
  if (code < 0x10000) {
    const unsigned char bytes[3] = { (unsigned char)(0xe0 | (code >> 12)), (unsigned char)(0x80 | ((code >> 6) & 0x3f)), (unsigned char)(0x80 | (code & 0x3f)) };
    return blaze_rt_string_new(bytes, 3);
  }
  const unsigned char bytes[4] = { (unsigned char)(0xf0 | (code >> 18)), (unsigned char)(0x80 | ((code >> 12) & 0x3f)), (unsigned char)(0x80 | ((code >> 6) & 0x3f)), (unsigned char)(0x80 | (code & 0x3f)) };
  return blaze_rt_string_new(bytes, 4);
}
/* The bytes of a text between two indexes. An index below zero counts back
   from the end, an index past the end stops at the end, and a range that
   holds nothing answers an empty text: the language answers a read past the
   end of an array with zero and not an error, and a slice that holds nothing
   is the text that says nothing. */
const char* blaze_rt_text_slice(const char* text, long long start, long long stop) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const long long length = (long long)blaze_rt_text_length(text);
  long long from = start;
  long long to = stop;
  if (from < 0) from += length;
  if (to < 0) to += length;
  if (from < 0) from = 0;
  if (to > length) to = length;
  if (to <= from) return blaze_rt_string_new(NULL, 0);
  return blaze_rt_string_new((const unsigned char*)text + from, (size_t)(to - from));
}

/* The text with the whitespace at both ends gone. A key or a value read out
   of a file of configuration arrives with the end of the line it sat on
   still attached, and a key read with it would never compare equal to the
   key that was written: the trim is what makes the two the same text. */
const char* blaze_rt_text_trim(const char* text) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const long long length = (long long)blaze_rt_text_length(text);
  long long start = 0;
  long long stop = length;
  while (start < stop && blaze_rt_text_is_space(text[start])) start += 1;
  while (stop > start && blaze_rt_text_is_space(text[stop - 1])) stop -= 1;
  return blaze_rt_string_new((const unsigned char*)text + start, (size_t)(stop - start));
}

/* The text with the whitespace at its front, or at its back, gone. A source
   that cuts a line of a file apart trims one end of it: the line arrives with
   the newline at its back and nothing at its front. */
const char* blaze_rt_text_trim_start(const char* text) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const long long length = (long long)blaze_rt_text_length(text);
  long long start = 0;
  while (start < length && blaze_rt_text_is_space(text[start])) start += 1;
  return blaze_rt_string_new((const unsigned char*)text + start, (size_t)(length - start));
}

const char* blaze_rt_text_trim_end(const char* text) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const long long length = (long long)blaze_rt_text_length(text);
  long long stop = length;
  while (stop > 0 && blaze_rt_text_is_space(text[stop - 1])) stop -= 1;
  return blaze_rt_string_new((const unsigned char*)text, (size_t)stop);
}

/* The text with its ASCII letters folded. A text is the bytes the source
   wrote, and every other text helper counts those bytes, so the fold is the
   ASCII one: a byte that is not a letter is copied as it is. */
const char* blaze_rt_text_lower(const char* text) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const size_t length = blaze_rt_text_length(text);
  char* out = (char*)blaze_rt_allocate_uninitialized(length + 1);
  for (size_t at = 0; at < length; at += 1) {
    const unsigned char byte = (unsigned char)text[at];
    out[at] = (char)(byte >= 'A' && byte <= 'Z' ? byte + ('a' - 'A') : byte);
  }
  out[length] = '\\0';
  return out;
}

const char* blaze_rt_text_upper(const char* text) {
  if (text == NULL) return blaze_rt_string_new(NULL, 0);
  const size_t length = blaze_rt_text_length(text);
  char* out = (char*)blaze_rt_allocate_uninitialized(length + 1);
  for (size_t at = 0; at < length; at += 1) {
    const unsigned char byte = (unsigned char)text[at];
    out[at] = (char)(byte >= 'a' && byte <= 'z' ? byte - ('a' - 'A') : byte);
  }
  out[length] = '\\0';
  return out;
}

${REGEX_RUNTIME_SOURCE}

void* blaze_rt_array_new(size_t count, size_t elementSize) {
  /* Cleared, and deliberately so. A program is allowed to read past what it
     filled: a while loop over an array runs until the read comes back
     false, and a cleared block is what makes that read false rather than
     whatever the allocator handed back. The source language answers the same
     read as nothing, so zeroing is what agrees with it, and there is no bounds
     check to answer it with: the IR holds no length for an element access. */
  void* made = blaze_rt_allocate(blaze_rt_array_bytes(count, elementSize${guarded ? ', "blaze_rt_array_new"' : ""}));
  blaze_pointer_array(made, (uint64_t)count * (uint64_t)elementSize, BLAZE_ENTRY_OWNED);
  return made;
}

/* A slice is a window into storage its caller already owns. Register the
   address and the exact number of bytes the window covers, without copying the
   elements or retaining the allocation. JSON reads this length instead of the
   header of the base allocation, which an interior pointer does not have. */
void* blaze_rt_array_view(void* pointer, size_t bytes) {
  blaze_pointer_array(pointer, (uint64_t)bytes, BLAZE_ENTRY_EXTERNAL);
  return pointer;
}

void* blaze_rt_array_resize(void* pointer, size_t count, size_t elementSize) {
  const size_t bytes = blaze_rt_array_bytes(count, elementSize${guarded ? ', "blaze_rt_array_resize"' : ""});
  blaze_pointer_forget(pointer);
  void* made = blaze_rt_reallocate(pointer, bytes);
  blaze_pointer_array(made, bytes, BLAZE_ENTRY_OWNED);
  return made;
}

void* blaze_rt_object_new(size_t bytes, size_t alignment) {
  /* Cleared for the same reason an array is: a program may read a field it
     never wrote, and a zeroed block is what answers that read the way the
     source language does. */
  return blaze_rt_block(bytes, alignment, 1);
}

/* The layout an object was laid out with. The descriptor is each field's name,
   the offset it sits at and the type it holds, each NUL separated and ending in
   an empty name; the header carries it. */
void blaze_rt_object_describe(void* object, const char* descriptor) {
  if (object == NULL) return;
  ((blaze_rt_header*)((char*)object - BLAZE_RT_HEADER_SIZE))->descriptor = descriptor;
  uint32_t slot = blaze_pointer_find(object);
  if (slot == 0) {
    const blaze_rt_header* header = (const blaze_rt_header*)((char*)object - BLAZE_RT_HEADER_SIZE);
    BlazeValue handle = blaze_registry_register(BLAZE_HANDLE_RECORD, object, header->length, BLAZE_ENTRY_OWNED);
    slot = blaze_value_index(&handle);
    blaze_pointer_remember(object, slot);
  }
  blaze_rt_entry* entry = &blaze_rt_registry[slot - 1];
  // A value registered by an address before it was described is the record the
  // descriptor now names: a buffer handle that answers a record's fields would
  // otherwise be refused by every read of one.
  if (entry->kind != BLAZE_HANDLE_RECORD) entry->kind = BLAZE_HANDLE_RECORD;
  entry->descriptor = descriptor;
}

/* Named layouts: a record type's descriptor is registered the first time a
   value of it is laid out, so a nested record rebuilt from a dynamic object can
   find the layout its field type names without every translation unit carrying
   a table of the whole program. The buckets keep the lookup constant for the
   many views a build makes. */
typedef struct blaze_rt_named_layout_s {
  const char* name;
  const char* descriptor;
  struct blaze_rt_named_layout_s* next;
} blaze_rt_named_layout;
#define BLAZE_NAMED_LAYOUT_BUCKETS 4096u
static blaze_rt_named_layout* blaze_rt_named_layout_buckets[BLAZE_NAMED_LAYOUT_BUCKETS];

static uint32_t blaze_rt_named_layout_hash(const char* name) {
  uint32_t hash = 2166136261u;
  for (const unsigned char* at = (const unsigned char*)name; at != NULL && *at != 0; at += 1) {
    hash ^= *at;
    hash *= 16777619u;
  }
  return hash & (BLAZE_NAMED_LAYOUT_BUCKETS - 1u);
}

void blaze_rt_named_layout_register(const char* name, const char* descriptor) {
  if (name == NULL || descriptor == NULL) return;
  const uint32_t bucket = blaze_rt_named_layout_hash(name);
  for (blaze_rt_named_layout* at = blaze_rt_named_layout_buckets[bucket]; at != NULL; at = at->next) {
    if (strcmp(at->name, name) == 0) {
      at->descriptor = descriptor;
      return;
    }
  }
  blaze_rt_named_layout* entry = (blaze_rt_named_layout*)malloc(sizeof(blaze_rt_named_layout));
  if (entry == NULL) return;
  entry->name = name;
  entry->descriptor = descriptor;
  entry->next = blaze_rt_named_layout_buckets[bucket];
  blaze_rt_named_layout_buckets[bucket] = entry;
}

const char* blaze_rt_named_layout_descriptor(const char* name) {
  if (name == NULL) return NULL;
  const uint32_t bucket = blaze_rt_named_layout_hash(name);
  for (blaze_rt_named_layout* at = blaze_rt_named_layout_buckets[bucket]; at != NULL; at = at->next) {
    if (strcmp(at->name, name) == 0) return at->descriptor;
  }
  return NULL;
}

static size_t blaze_rt_descriptor_field_alignment(const char* kind) {
  if (strcmp(kind, "f32") == 0 || strcmp(kind, "i32") == 0 || strcmp(kind, "u32") == 0) return 4;
  if (strcmp(kind, "i16") == 0 || strcmp(kind, "u16") == 0) return 2;
  if (strcmp(kind, "i8") == 0 || strcmp(kind, "u8") == 0 || strcmp(kind, "bool") == 0) return 1;
  return sizeof(void*);
}

size_t blaze_rt_descriptor_alignment(const char* descriptor) {
  size_t alignment = 1;
  const char* at = descriptor;
  while (at != NULL && at[0] != '\0') {
    at += strlen(at) + 1;
    at += strlen(at) + 1;
    const char* kind = at;
    at += strlen(at) + 1;
    const size_t field = blaze_rt_descriptor_field_alignment(kind);
    if (field > alignment) alignment = field;
  }
  return alignment;
}

size_t blaze_rt_descriptor_size(const char* descriptor) {
  const size_t alignment = blaze_rt_descriptor_alignment(descriptor);
  size_t size = 0;
  const char* at = descriptor;
  while (at != NULL && at[0] != '\0') {
    at += strlen(at) + 1;
    const size_t offset = (size_t)strtoull(at, NULL, 10);
    at += strlen(at) + 1;
    const char* kind = at;
    at += strlen(at) + 1;
    const size_t end = offset + blaze_rt_descriptor_field_alignment(kind);
    if (end > size) size = end;
  }
  if (alignment > 1) size = (size + alignment - 1) & ~(alignment - 1);
  return size;
}

double blaze_rt_object_has_field(const void* object, const char* field) {
  if (object == NULL || field == NULL) return 0.0;
  const BlazeValue value = blaze_pointer_value(object);
  if (!blaze_value_is_handle(&value, BLAZE_HANDLE_RECORD)) return 0.0;
  const char* at = blaze_rt_registry[blaze_value_index(&value) - 1].descriptor;
  if (at == NULL) return 0.0;
  while (*at != '\\0') {
    if (strcmp(at, field) == 0) return 1.0;
    /* A field is its name, the offset it sits at and the type it holds: the
       next field starts after all three. */
    at += strlen(at) + 1;
    at += strlen(at) + 1;
    at += strlen(at) + 1;
  }
  return 0.0;
}

size_t blaze_rt_object_size(void* pointer) {
${guarded ? "  if (pointer == NULL) return 0;" : ""}
  return blaze_rt_header_of(pointer)->length;
}


/* Dynamic value representation. */
typedef enum { BLAZE_DYN_NULL, BLAZE_DYN_NUMBER, BLAZE_DYN_BOOL, BLAZE_DYN_TEXT, BLAZE_DYN_ARRAY, BLAZE_DYN_OBJECT, BLAZE_DYN_HASHER, BLAZE_DYN_BIGINT } blaze_dyn_kind;
typedef struct blaze_dyn {
  blaze_dyn_kind kind;
  double number;
  char* text;
  void* items;
  size_t count;
  size_t capacity;
} blaze_dyn;

/* The dynamic value a handle names, or NULL where the handle names nothing.
   Declared here because the dictionary services read a parsed object. */
static blaze_dyn* blaze_dyn_lookup(double h);

/* A small string-keyed dictionary. Keys are owned copies; values are doubles. */
typedef struct { char* key; double value; } blaze_rt_dict_entry;
typedef struct { blaze_rt_dict_entry* entries; size_t count; size_t capacity; } blaze_rt_dict;

static blaze_rt_dict* blaze_rt_dict_alloc(void) {
  blaze_rt_dict* d = (blaze_rt_dict*)malloc(sizeof(blaze_rt_dict));
  if (d == NULL) return NULL;
  d->entries = NULL;
  d->count = 0;
  d->capacity = 0;
  return d;
}

/* The dictionaries this runtime has handed out are entries of the one typed
   registry. A handle names a slot and its generation, never the address of the
   dictionary, so a number the runtime did not hand out is refused here rather
   than followed into memory. */
static double blaze_dict_handle(const blaze_rt_dict* d) {
  const uint32_t slot = blaze_pointer_find((const void*)d);
  if (slot == 0) return 0.0;
  const blaze_rt_entry* entry = &blaze_rt_registry[slot - 1];
  const uint64_t payload = ((uint64_t)entry->generation << 32) | slot;
  double number = 0.0;
  memcpy(&number, &payload, sizeof number);
  return number;
}

double blaze_rt_dict_new(void) {
  blaze_rt_dict* d = blaze_rt_dict_alloc();
  if (d == NULL) return 0.0;
  BlazeValue handle = blaze_registry_register(BLAZE_HANDLE_DICTIONARY, d, 0, BLAZE_ENTRY_OWNED);
  blaze_pointer_remember(d, blaze_value_index(&handle));
  double number = 0.0;
  memcpy(&number, &handle.payload, sizeof number);
  return number;
}

/** The dictionary a handle names, refused where the runtime never made one. */
static blaze_rt_dict* blaze_rt_dict_known(double handle) {
  uint64_t payload = 0;
  memcpy(&payload, &handle, sizeof payload);
  blaze_rt_entry* entry = blaze_registry_entry_of_payload(payload);
  if (entry == NULL || entry->kind != BLAZE_HANDLE_DICTIONARY) return NULL;
  return (blaze_rt_dict*)entry->pointer;
}

static blaze_rt_dict* blaze_rt_dict_of(double handle) {
  blaze_rt_dict* d = blaze_rt_dict_known(handle);
  if (d != NULL || handle == 0.0) return d;
  blaze_rt_raise("a dictionary handle that the runtime did not create");
  return NULL;
}

/* A dynamic object is a dictionary too.

   JSON gives a record and a map the one shape at run time: an object the parser
   laid down holds its fields as (key handle, value handle) pairs, in the order
   the document wrote them. A program that reads the entries of a value it cannot
   name walks those fields, and a record passed to a parameter typed as a record
   of unknowns is one, so the dictionary services read them. A
   handle of another kind is not an object and holds no fields, which is what the
   language answers for the entries of a number.
*/
static int blaze_rt_dict_dynamic(double handle, blaze_dyn** out) {
  blaze_dyn* d = blaze_dyn_lookup(handle);
  if (d != NULL && d->kind == BLAZE_DYN_OBJECT) {
    if (out != NULL) *out = d;
    return 1;
  }
  return 0;
}

double blaze_rt_box_number(double value);
double blaze_rt_box_bool(int truth);
double blaze_rt_box_string(const char* value);

/* The layout a compiled record carries, or NULL where the handle is not one.

   A record this compiler lays out is a block whose header names its fields: each
   field's name, the offset it sits at and the type it holds. A value the read
   cannot name may be such a record, and its entries are the fields the layout
   names. */
static void* blaze_rt_record_object(double handle, const char** layout) {
  /* A handle carries the registry index, not the address, and a legacy
     lowering may carry the address itself. The dynamic bridge reads both. */
  const BlazeValue value = blaze_value_from_dynamic(handle);
  if (!blaze_value_is_handle(&value, BLAZE_HANDLE_RECORD)) return NULL;
  void* object = blaze_pointer_of_value(&value, BLAZE_HANDLE_RECORD, "blaze_rt_record");
  if (object == NULL) return NULL;
  if (layout != NULL) *layout = blaze_rt_header_of(object)->descriptor;
  return object;
}

static const char* blaze_rt_record_layout(double handle) {
  const char* layout = NULL;
  blaze_rt_record_object(handle, &layout);
  return layout;
}

/* The layout descriptor a record handle names, for the C view that decides
   whether a value is already the record layout a use asks for. */
const char* blaze_rt_record_descriptor(double handle) {
  return blaze_rt_record_layout(handle);
}

/* How many fields the layout of a record names. */
static int blaze_rt_record_count(const char* layout) {
  int count = 0;
  const char* at = layout;
  while (layout != NULL && at[0] != '\\0') {
    at += strlen(at) + 1;
    at += strlen(at) + 1;
    at += strlen(at) + 1;
    count += 1;
  }
  return count;
}

/* One field of a record's layout: its name, where it sits and what it holds. */
static const char* blaze_rt_record_field(const char* layout, int index, size_t* offset, const char** type) {
  const char* at = layout;
  int at_index = 0;
  while (layout != NULL && at[0] != '\\0') {
    const char* name = at;
    at += strlen(at) + 1;
    const size_t where = (size_t)strtoul(at, NULL, 10);
    at += strlen(at) + 1;
    const char* kind = at;
    at += strlen(at) + 1;
    if (at_index == index) {
      if (offset != NULL) *offset = where;
      if (type != NULL) *type = kind;
      return name;
    }
    at_index += 1;
  }
  return NULL;
}

/* A field of a record as the dynamic value the entries of a value are: a number
   is boxed, a text is boxed as the text it says, and a reference is the handle
   its address is. */
static double blaze_rt_record_value(const unsigned char* at, const char* type) {
  if (strcmp(type, "text") == 0) {
    const char* text = NULL;
    memcpy(&text, at, sizeof text);
    // A record's text field is the pointer the record holds, registered as
    // the text it is rather than boxed through the turn's text pool.
    return text == NULL ? 0.0 : blaze_dynamic_from_value(blaze_value_c_text(text));
  }
  // A slice, an array and a pointer are the address the field holds. A named
  // reference is a handle, which its reader takes back to an address; the
  // sequence is read by a consumer that wants the pointer itself.
  if (strncmp(type, "slice<", 6) == 0 || strncmp(type, "array<", 6) == 0 || strncmp(type, "ptr<", 4) == 0) {
    double pointer = 0;
    memcpy(&pointer, at, sizeof pointer);
    return pointer;
  }
  // An unshaped reference is the dynamic word itself: the field holds a handle
  // or the bits of a pointer, and reading it as a pointer made the handle's
  // payload an address the registry never named, which answered the zero word.
  if (strcmp(type, "ref<any>") == 0) {
    double held = 0;
    memcpy(&held, at, sizeof held);
    return held;
  }
  if (strncmp(type, "ref<", 4) == 0) {
    const void* pointer = NULL;
    memcpy(&pointer, at, sizeof pointer);
    return blaze_dynamic_from_value(blaze_pointer_value(pointer));
  }
  if (strcmp(type, "f32") == 0) { float small = 0; memcpy(&small, at, sizeof small); return blaze_rt_box_number((double)small); }
  if (strcmp(type, "f64") == 0) { double number = 0; memcpy(&number, at, sizeof number); return blaze_rt_box_number(number); }
  if (strcmp(type, "bool") == 0) return blaze_rt_box_bool(at[0] != 0);
  return blaze_rt_box_number(0.0);
}

/* The position of a field of a dynamic object, or -1 where it holds none.
   Parsed keys carry their byte length, so an embedded NUL is part of the name
   rather than the end of it. */
static int blaze_rt_dynamic_field_n(blaze_dyn* d, const char* key, size_t length) {
  if (d == NULL || d->items == NULL || key == NULL) return -1;
  for (size_t at = 0; at < d->count; at += 1) {
    blaze_dyn* kd = blaze_dyn_lookup(((double*)d->items)[at * 2]);
    if (kd != NULL && kd->kind == BLAZE_DYN_TEXT && kd->text != NULL &&
        kd->count == length && memcmp(kd->text, key, length) == 0) return (int)at;
  }
  return -1;
}

static int blaze_rt_dynamic_field(blaze_dyn* d, const char* key) {
  return blaze_rt_dynamic_field_n(d, key, key == NULL ? 0 : strlen(key));
}

/* A block of elements copied, and two blocks joined.

   A list a program holds is the block and the length its header measures, so a
   spread of one is a copy of those bytes: a spread alone is a block of its own,
   and a spread of two is the two blocks' bytes one after the other. */

double blaze_rt_array_equal(void* left, void* right) {
  if (left == right) return 1.0;
  if (left == NULL || right == NULL) return 0.0;
  const size_t leftBytes = blaze_rt_header_of(left)->length;
  if (leftBytes != blaze_rt_header_of(right)->length) return 0.0;
  if (leftBytes > 0 && memcmp(left, right, leftBytes) != 0) return 0.0;
  return 1.0;
}

void* blaze_rt_array_copy(void* block) {
  if (block == NULL) return blaze_rt_allocate(0);
  const size_t bytes = blaze_rt_header_of(block)->length;
  void* copy = blaze_rt_allocate(bytes);
  if (copy == NULL) blaze_rt_raise("out of memory");
  if (bytes > 0) memcpy(copy, block, bytes);
  blaze_pointer_array(copy, bytes, BLAZE_ENTRY_OWNED);
  return copy;
}

void* blaze_rt_array_join(void* left, void* right) {
  const size_t leftBytes = left == NULL ? 0 : blaze_rt_header_of(left)->length;
  const size_t rightBytes = right == NULL ? 0 : blaze_rt_header_of(right)->length;
  void* joined = blaze_rt_allocate(leftBytes + rightBytes);
  if (joined == NULL) blaze_rt_raise("out of memory");
  if (leftBytes > 0) memcpy(joined, left, leftBytes);
  if (rightBytes > 0) memcpy((char*)joined + leftBytes, right, rightBytes);
  blaze_pointer_array(joined, leftBytes + rightBytes, BLAZE_ENTRY_OWNED);
  return joined;
}

/* The values of a dictionary, laid down as a block in the order the keys were
   first written. A program reads the entries of a map by walking this: the
   header of the block states how many there are, and the block is the list the
   program holds. */
double* blaze_rt_dict_values(BlazeValue dictValue) {
  // An absent value or an explicit null names no sequence: the block the
  // caller reads is the null block, not a dictionary the runtime must refuse.
  if (dictValue.tag == BLAZE_VALUE_NULL ||
      (dictValue.tag == BLAZE_VALUE_HANDLE && dictValue.kind == BLAZE_HANDLE_NIL)) return NULL;
  const double dict = blaze_dyn_untagged(dictValue);
  /* A sequence a compiled layout holds is read through the dynamic bridge as
     the address of its block, not as a handle the registry names. The block
     already is the values the read wants, so the address is the answer. A
     number that is not an address is still refused. */
  uint64_t payload = 0;
  memcpy(&payload, &dict, sizeof payload);
  if (dictValue.tag == BLAZE_VALUE_HANDLE && dictValue.kind == BLAZE_HANDLE_NUMBER &&
      payload >= 4096 && payload <= 0x00007fffffffffffULL && (payload % 8) == 0) {
    return (double*)(uintptr_t)payload;
  }
  /* A compiled block a record field holds may reach the dynamic bridge as the
     address itself, tagged as the number its bits are. The header in front of
     it says whether the address is a block; one that is is remembered as the
     list it is, so every read after the first finds the entry it expects. */
  if (dictValue.tag == BLAZE_VALUE_NUMBER &&
      payload >= 0x100000ULL && payload <= 0x00007fffffffffffULL && (payload % 8) == 0) {
    void* candidate = (void*)(uintptr_t)payload;
    const blaze_rt_header* block = (const blaze_rt_header*)((char*)candidate - BLAZE_RT_HEADER_SIZE);
    if (block->magic == BLAZE_RT_MAGIC) {
      blaze_pointer_array(candidate, block->length, BLAZE_ENTRY_EXTERNAL);
      return (double*)(uintptr_t)candidate;
    }
  }
  /* A value the runtime boxes as an array holds each element as the dynamic
     word it is. A read at a compiled list type wants the block those words
     name: a record is its pointer, a text its characters, a number itself. */
  if (dictValue.tag == BLAZE_VALUE_HANDLE && dictValue.kind == BLAZE_HANDLE_ARRAY) {
    blaze_dyn* array = blaze_dyn_lookup(dict);
    /* A compiled list of records is a block registered as an array, not a
       dynamic array whose entries are boxed. Its header measures the block. */
    if (array == NULL) {
      blaze_rt_entry* entry = blaze_registry_entry_of_payload(payload);
      if (entry != NULL && entry->kind == BLAZE_HANDLE_ARRAY && entry->pointer != NULL) {
        return (double*)entry->pointer;
      }
      if (payload >= 4096 && payload <= 0x00007fffffffffffULL && (payload % 8) == 0) {
        return (double*)(uintptr_t)payload;
      }
    }
    if (array != NULL && array->kind == BLAZE_DYN_ARRAY) {
      const size_t count = array->count;
      double* values = (double*)blaze_rt_array_new(count, sizeof(double));
      for (size_t at = 0; at < count; at += 1) {
        const double item = ((double*)array->items)[at];
        const BlazeValue one = blaze_value_from_dynamic(item);
        if (one.tag == BLAZE_VALUE_HANDLE &&
            (one.kind == BLAZE_HANDLE_RECORD || one.kind == BLAZE_HANDLE_ARRAY || one.kind == BLAZE_HANDLE_OBJECT ||
             one.kind == BLAZE_HANDLE_BUFFER)) {
          // A block a dynamic list holds is a record when it was laid out with
          // a descriptor and a buffer when it is a table of other blocks: a
          // module value such as a table of operator rows holds its rows as
          // buffers. Both are the pointer the compiled list reads.
          values[at] = (double)(uintptr_t)blaze_pointer_of_value(&one, one.kind, "blaze_rt_dict_values");
          continue;
        }
        if (one.tag == BLAZE_VALUE_HANDLE && one.kind == BLAZE_HANDLE_STRING) {
          values[at] = (double)(uintptr_t)blaze_pointer_of_value(&one, BLAZE_HANDLE_STRING, "blaze_rt_dict_values");
          continue;
        }
        if (one.tag == BLAZE_VALUE_HANDLE &&
            (one.kind == BLAZE_HANDLE_NUMBER || one.kind == BLAZE_HANDLE_BOOLEAN || one.kind == BLAZE_HANDLE_NIL)) {
          blaze_dyn* boxed = blaze_dyn_lookup(item);
          values[at] = boxed == NULL ? item : boxed->number;
          continue;
        }
        values[at] = item;
      }
      return values;
    }
  }
  blaze_rt_dict* d = blaze_rt_dict_of(dict);
  const size_t count = d == NULL ? 0 : d->count;
  double* values = (double*)blaze_rt_allocate(count * sizeof(double));
  if (values == NULL) blaze_rt_raise("out of memory");
  for (size_t at = 0; at < count; at += 1) values[at] = d->entries[at].value;
  blaze_pointer_array(values, count * sizeof(double), BLAZE_ENTRY_OWNED);
  return values;
}

/* The values of a dynamic list as the pointers a compiled list of references
   holds. A word that names a registry entry is that entry's address, carried
   as the bits of a pointer so a reader that loads the block as references
   reads the object the word named; a number that is an address the registry
   knows is laid down the same way. Any other word is already the value the
   block stores and is left as it is. */
double* blaze_rt_dict_values_pointers(double handle) {
  double* values = blaze_rt_dict_values(blaze_value_from_dynamic(handle));
  if (values == NULL) return values;
  const size_t count = blaze_rt_object_size(values) / sizeof(double);
  for (size_t at = 0; at < count; at += 1) {
    uint64_t payload = 0;
    memcpy(&payload, &values[at], sizeof payload);
    blaze_rt_entry* entry = blaze_registry_entry_of_payload(payload);
    void* pointer = entry == NULL ? NULL : entry->pointer;
    if (pointer == NULL) {
      const double word = values[at];
      if (isfinite(word) && word >= 4096.0 && (long double)word <= (long double)UINTPTR_MAX) {
        void* address = (void*)(uintptr_t)word;
        if (blaze_pointer_find(address) != 0) pointer = address;
      }
    }
    if (pointer != NULL) memcpy(&values[at], &pointer, sizeof pointer);
  }
  return values;
}

/* The values of a dynamic list as the block of text pointers a compiled list
   of texts holds. A text is carried as a handle, and the block a field stores
   is read as the pointers to the bytes themselves: a word written as the
   number a pointer is would read back as a double's bits, not the address. */
double* blaze_rt_dict_values_texts(double handle) {
  blaze_dyn* d = blaze_dyn_lookup(handle);
  if (d == NULL || d->kind != BLAZE_DYN_ARRAY) return NULL;
  const size_t count = d->count;
  double* values = (double*)blaze_rt_array_new(count, sizeof(double));
  if (values == NULL) blaze_rt_raise("out of memory");
  for (size_t at = 0; at < count; at += 1) {
    const char* text = blaze_rt_to_text(blaze_value_from_dynamic(((double*)d->items)[at]));
    memcpy(&values[at], &text, sizeof text);
  }
  return values;
}

static blaze_rt_dict_entry* blaze_rt_dict_find(blaze_rt_dict* d, const char* key) {
  for (size_t i = 0; i < d->count; i++) {
    if (strcmp(d->entries[i].key, key) == 0) return &d->entries[i];
  }
  return NULL;
}

double blaze_rt_dict_get(BlazeValue dictValue, const char* key) {
  const double dict = blaze_dyn_untagged(dictValue);
  // A field read of an absent value is absent: the dynamic word is the boxed
  // null or the empty handle, not a dictionary the runtime did not make.
  if (dict == 0.0 || (dictValue.tag == BLAZE_VALUE_HANDLE && dictValue.kind == BLAZE_HANDLE_NIL)) return 0.0 / 0.0;
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) {
    const int at = blaze_rt_dynamic_field(object, key);
    // A key the document does not have is the absence the source reads, not a
    // number: a field tested against undefined asks the null handle, and a NaN
    // answered as a value that was there.
    return at < 0 ? blaze_rt_box_null() : ((double*)object->items)[at * 2 + 1];
  }
  if (dict != 0.0 && key != NULL) {
    const char* layout = NULL;
    unsigned char* object = (unsigned char*)blaze_rt_record_object(dict, &layout);
    if (object != NULL && layout != NULL) {
      const int count = blaze_rt_record_count(layout);
      for (int at = 0; at < count; at += 1) {
        size_t where = 0;
        const char* kind = NULL;
        const char* name = blaze_rt_record_field(layout, at, &where, &kind);
        if (name == NULL || kind == NULL || strcmp(name, key) != 0) continue;
        return blaze_rt_record_value(object + where, kind);
      }
      return blaze_rt_box_null(); /* the record has no such field */
    }
  }
  blaze_rt_dict* d = blaze_rt_dict_of(dict);
  if (d == NULL || key == NULL) return 0.0 / 0.0; /* NaN */
  blaze_rt_dict_entry* e = blaze_rt_dict_find(d, key);
  if (e == NULL) return blaze_rt_box_null();
  return e->value;
}

double blaze_rt_dict_has(BlazeValue dictValue, const char* key) {
  const double dict = blaze_dyn_untagged(dictValue);
  if (dict == 0.0 || (dictValue.tag == BLAZE_VALUE_HANDLE && dictValue.kind == BLAZE_HANDLE_NIL)) return 0.0;
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) return blaze_rt_dynamic_field(object, key) >= 0 ? 1.0 : 0.0;
  if (dict != 0.0 && key != NULL) {
    const char* layout = blaze_rt_record_layout(dict);
    if (layout != NULL) {
      const int count = blaze_rt_record_count(layout);
      for (int at = 0; at < count; at += 1) {
        const char* name = blaze_rt_record_field(layout, at, NULL, NULL);
        if (name != NULL && strcmp(name, key) == 0) return 1.0;
      }
      return 0.0;
    }
  }
  blaze_rt_dict* d = blaze_rt_dict_of(dict);
  if (d == NULL || key == NULL) return 0.0;
  return blaze_rt_dict_find(d, key) != NULL ? 1.0 : 0.0;
}

/* Whether a value the compiler could not shape holds a key of its own.

   The shapes a value takes are three: a dynamic object the JSON reader laid
   down, a dictionary the runtime created, and a record this compiler laid out.
   Each is asked the way its own entries are read, so the answer is one question
   whatever the value turned out to be; a number, an empty handle and a block
   that carries no layout answer no. */
double blaze_rt_own_key(BlazeValue value, const char* key) {
  if (key == NULL || value.tag != BLAZE_VALUE_HANDLE) return 0.0;
  if (value.kind == BLAZE_HANDLE_OBJECT) {
    blaze_dyn* object = blaze_dyn_lookup(blaze_dyn_untagged(value));
    return object != NULL && blaze_rt_dynamic_field(object, key) >= 0 ? 1.0 : 0.0;
  }
  if (value.kind == BLAZE_HANDLE_DICTIONARY) {
    blaze_rt_dict* d = blaze_rt_dict_known(blaze_dyn_untagged(value));
    return d != NULL && blaze_rt_dict_find(d, key) != NULL ? 1.0 : 0.0;
  }
  if (value.kind == BLAZE_HANDLE_RECORD) {
    const char* layout = blaze_pointer_descriptor(blaze_pointer_of_value(&value, BLAZE_HANDLE_RECORD, "blaze_rt_own_key"));
    if (layout != NULL) {
      const int count = blaze_rt_record_count(layout);
      for (int at = 0; at < count; at += 1) {
        const char* name = blaze_rt_record_field(layout, at, NULL, NULL);
        if (name != NULL && strcmp(name, key) == 0) return 1.0;
      }
    }
  }
  return 0.0;
}

/* Whether a field's declared kind is a list of references a layout named.
   Such a field holds the block whose words are the pointers of those records;
   a slice of ref<any> holds the dynamic words instead, and a list written
   into it stays the dynamic list it is. */
static int blaze_rt_field_lays_pointers(const char* kind) {
  if (kind == NULL) return 0;
  if (strncmp(kind, "slice<ref<", 10) != 0 && strncmp(kind, "array<ref<", 10) != 0) return 0;
  const char* inner = kind + 10;
  return strncmp(inner, "any>", 4) != 0 && strncmp(inner, "any,", 4) != 0;
}

/* Whether a field's declared kind is a list of texts. A text's word is the
   pointer to its bytes rather than a handle, so a list of them is laid down by
   reading each text, not by the handle lookup a list of records uses. */
static int blaze_rt_field_lays_texts(const char* kind) {
  if (kind == NULL) return 0;
  if (strncmp(kind, "slice<text>", 11) == 0) return kind[11] == '\\0';
  if (strncmp(kind, "array<text>", 11) == 0) return kind[11] == '\\0';
  // A layout states the length the field was written with, as in
  // "array<text,0>", and a list written later is any length.
  if (strncmp(kind, "array<text,", 11) != 0) return 0;
  const char* at = kind + 11;
  while (*at >= '0' && *at <= '9') at += 1;
  return at != kind + 11 && at[0] == '>' && at[1] == '\\0';
}

/* A field written by the name a dictionary entry would use. A compiled
   record holds the field at the offset and kind its descriptor states; a
   dictionary or dynamic object is left to the dictionary setter. */
static int blaze_rt_record_set_value(BlazeValue dictValue, const char* key, double value, int text) {
  const double dict = blaze_dyn_untagged(dictValue);
  const char* layout = NULL;
  unsigned char* object = (unsigned char*)blaze_rt_record_object(dict, &layout);
  if (object == NULL || layout == NULL || key == NULL) return 0;
  const int count = blaze_rt_record_count(layout);
  for (int at = 0; at < count; at += 1) {
    size_t where = 0;
    const char* kind = NULL;
    const char* name = blaze_rt_record_field(layout, at, &where, &kind);
    if (name == NULL || kind == NULL || strcmp(name, key) != 0) continue;
    unsigned char* field = object + where;
    if (strcmp(kind, "text") == 0) {
      const char* stored = text
        ? (const char*)(uintptr_t)value
        : blaze_rt_to_text(blaze_value_from_dynamic(value));
      memcpy(field, &stored, sizeof stored);
      return 1;
    }
    if (strcmp(kind, "ref<any>") == 0) {
      // An unshaped reference field holds the dynamic word itself: a handle
      // stays a handle and a number stays its bits. Converting it to a pointer
      // made the reader rebuild a number from the address's bits.
      memcpy(field, &value, sizeof value);
      return 1;
    }
    if (strncmp(kind, "ref", 3) == 0 || strncmp(kind, "slice", 5) == 0 ||
        strncmp(kind, "array", 5) == 0 || strncmp(kind, "ptr", 3) == 0) {
      // A field holds the address itself. A dynamic value that names a
      // record or a block is the handle the address is read out of.
      double reference = value;
      const BlazeValue held = blaze_value_from_dynamic(value);
      // A named list is a block of the pointers its entries name, and a
      // dynamic array written into one is laid down as that block. The list a
      // record of an erased layout holds keeps its dynamic words.
      if (held.tag == BLAZE_VALUE_HANDLE && held.kind == BLAZE_HANDLE_ARRAY &&
          blaze_rt_field_lays_pointers(kind) && blaze_dyn_lookup(value) != NULL) {
        double* block = blaze_rt_dict_values_pointers(value);
        if (block != NULL) {
          const void* stored = block;
          memcpy(field, &stored, sizeof stored);
          return 1;
        }
      }
      // A named list of texts is a block of the pointers to their bytes. The
      // boxed list's words are text values, and each is read as the text it
      // names; storing the boxed array's own address made the field's reader
      // measure a dynamic array as a list of text pointers.
      if (held.tag == BLAZE_VALUE_HANDLE && held.kind == BLAZE_HANDLE_ARRAY &&
          blaze_rt_field_lays_texts(kind) && blaze_dyn_lookup(value) != NULL) {
        double* block = blaze_rt_dict_values_texts(value);
        if (block != NULL) {
          const void* stored = block;
          memcpy(field, &stored, sizeof stored);
          return 1;
        }
      }
      if (held.tag == BLAZE_VALUE_HANDLE &&
          (held.kind == BLAZE_HANDLE_RECORD || held.kind == BLAZE_HANDLE_ARRAY || held.kind == BLAZE_HANDLE_STRING)) {
        reference = (double)(uintptr_t)blaze_pointer_of_handle(value);
      }
      const void* stored = (const void*)(uintptr_t)reference;
      memcpy(field, &stored, sizeof stored);
      return 1;
    }
    const double number = blaze_rt_to_number(value);
    if (strcmp(kind, "bool") == 0) {
      const unsigned char truth = number != 0.0 ? 1 : 0;
      memcpy(field, &truth, sizeof truth);
      return 1;
    }
    if (strcmp(kind, "f32") == 0) {
      const float narrowed = (float)number;
      memcpy(field, &narrowed, sizeof narrowed);
      return 1;
    }
    if (strcmp(kind, "i32") == 0 || strcmp(kind, "u32") == 0) {
      const uint32_t narrowed = (uint32_t)number;
      memcpy(field, &narrowed, sizeof narrowed);
      return 1;
    }
    memcpy(field, &number, sizeof number);
    return 1;
  }
  return 1;
}

double blaze_rt_dict_set(BlazeValue dictValue, const char* key, double value) {
  if (blaze_rt_record_set_value(dictValue, key, value, 0)) return blaze_dyn_untagged(dictValue);
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_rt_dict* d = blaze_rt_dict_of(dict);
  if (d == NULL || key == NULL) return 0.0 / 0.0;
  blaze_rt_dict_entry* e = blaze_rt_dict_find(d, key);
  if (e != NULL) { e->value = value; return blaze_dict_handle(d); }
  if (d->count == d->capacity) {
    size_t nc = d->capacity == 0 ? 8 : d->capacity * 2;
    blaze_rt_dict_entry* ne = (blaze_rt_dict_entry*)realloc(d->entries, nc * sizeof(blaze_rt_dict_entry));
    if (ne == NULL) return 0.0 / 0.0;
    d->entries = ne;
    d->capacity = nc;
  }
  d->entries[d->count].key = (char*)malloc(strlen(key) + 1);
  if (d->entries[d->count].key == NULL) return 0.0 / 0.0;
  strcpy(d->entries[d->count].key, key);
  d->entries[d->count].value = value;
  d->count++;
  return blaze_dict_handle(d);
}

double blaze_rt_dict_len(BlazeValue dictValue) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) return (double)object->count;
  // The dictionary is asked before the record, because the record test reads
  // the header in front of a pointer and a dictionary handle is one the
  // allocator laid out rather than a managed block.
  const blaze_rt_dict* d = blaze_rt_dict_known(dict);
  if (d != NULL) return (double)d->count;
  if (dict == 0.0) return 0.0;
  {
    const char* layout = blaze_rt_record_layout(dict);
    if (layout != NULL) return (double)blaze_rt_record_count(layout);
  }
  return 0.0;
}

double blaze_rt_dict_delete(BlazeValue dictValue, const char* key) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) {
    /* A parsed object is read, not edited here: removing a field of one is a
       shape the program would then read differently from the document it came
       from. Refused rather than quietly answered as a dictionary it is not. */
    blaze_rt_raise("a dynamic object is not edited");
    return dict;
  }
  blaze_rt_dict* d = blaze_rt_dict_of(dict);
  if (d == NULL || key == NULL) return 0.0 / 0.0;
  blaze_rt_dict_entry* e = blaze_rt_dict_find(d, key);
  if (e == NULL) return blaze_dict_handle(d);
  free(e->key);
  /* The last entry takes the place of the one that went, so the block stays
     whole: no gap is left for the next lookup to walk into. */
  blaze_rt_dict_entry* last = &d->entries[d->count - 1];
  if (e != last) *e = *last;
  d->count--;
  return blaze_dict_handle(d);
}

/* A reference is a handle this runtime carries as a double, so the reference
   entry points are the number ones under a name that says which the source
   meant: the frontend types the read without casting a double to a pointer in
   the C it writes. */
double blaze_rt_dict_get_ref(BlazeValue dictValue, const char* key) {
  const double dict = blaze_dyn_untagged(dictValue);
  return blaze_rt_dict_get(blaze_value_from_dynamic(dict), key);
}

/* One element of a dynamic value read through a key whose kind the read could
   not state. An array answers its eight-byte element, a dictionary its entry;
   the source's arrays are pointers or numbers at that width. */
double blaze_rt_dynamic_get_ref(double base, double key) {
  const BlazeValue held = blaze_value_from_dynamic(base);
  if (held.tag == BLAZE_VALUE_HANDLE && held.kind == BLAZE_HANDLE_ARRAY) {
    const double index = blaze_rt_to_number(key);
    blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(held));
    if (d != NULL && d->kind == BLAZE_DYN_ARRAY) {
      if (index < 0.0) return 0.0;
      return blaze_dynamic_from_value(blaze_rt_array_get(held, index));
    }
    blaze_rt_entry* entry = blaze_registry_entry_of_payload(blaze_dyn_untagged(held));
    if (entry == NULL || index < 0.0 || (size_t)index >= entry->length / 8) return 0.0;
    uint64_t bits = 0;
    memcpy(&bits, (const char*)entry->pointer + (size_t)index * 8, sizeof bits);
    double word = 0.0;
    memcpy(&word, &bits, sizeof word);
    return blaze_dynamic_from_value(blaze_value_from_dynamic(word));
  }
  return blaze_rt_dict_get_ref(held, blaze_rt_to_text(blaze_value_from_dynamic(key)));
}

/* A sequence is a block and a length, and a dictionary entry is one double:
   the block the source wrote is copied into a block the runtime laid out, whose
   header says how many bytes it holds, so the pointer alone carries the length
   the read needs. The copy is what keeps a list written out at the call site —
   a block of the stack the name that wrote it frees — from outliving it. */
double blaze_rt_dict_set_seq(BlazeValue dictValue, const char* key, void* value, double count, double size) {
  const double dict = blaze_dyn_untagged(dictValue);
  const size_t elements = (size_t)count;
  const size_t bytes = elements * (size_t)size;
  void* copy = blaze_rt_allocate(bytes);
  if (copy == NULL) blaze_rt_raise("out of memory");
  if (bytes > 0 && value != NULL) memcpy(copy, value, bytes);
  // The reader casts the stored word straight back to a pointer. A handle
  // would name a registry slot instead, so the sequence would be read from the
  // wrong address.
  return blaze_rt_dict_set(blaze_value_from_dynamic(dict), key, (double)(uintptr_t)copy);
}

void* blaze_rt_dict_get_seq(BlazeValue dictValue, const char* key) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_rt_dict* d = blaze_rt_dict_known(dict);
  if (d == NULL || key == NULL) return NULL;
  blaze_rt_dict_entry* e = blaze_rt_dict_find(d, key);
  if (e == NULL) return NULL;
  return (void*)(uintptr_t)e->value;
}


double blaze_rt_dict_set_ref(BlazeValue dictValue, const char* key, double value) {
  const double dict = blaze_dyn_untagged(dictValue);
  return blaze_rt_dict_set(blaze_value_from_dynamic(dict), key, value);
}

/* A text is a pointer held in the same double an entry carries, and the two
   directions are the casts the ABI spells once here rather than at every use. */
const char* blaze_rt_dict_get_text(BlazeValue dictValue, const char* key) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) {
    const int at = blaze_rt_dynamic_field(object, key);
    if (at < 0) return "";
    blaze_dyn* held = blaze_dyn_lookup(((double*)object->items)[at * 2 + 1]);
    return held != NULL && held->kind == BLAZE_DYN_TEXT && held->text != NULL ? held->text : "";
  }
  /* A compiled record answers a text field by its layout, not by the
     dictionary's entries. The field holds the pointer itself. */
  const char* layout = NULL;
  unsigned char* record = (unsigned char*)blaze_rt_record_object(dict, &layout);
  if (record != NULL && layout != NULL) {
    const int count = blaze_rt_record_count(layout);
    for (int at = 0; at < count; at += 1) {
      size_t where = 0;
      const char* kind = NULL;
      const char* name = blaze_rt_record_field(layout, at, &where, &kind);
      if (name == NULL || kind == NULL || strcmp(name, key) != 0) continue;
      if (strcmp(kind, "text") == 0) {
        const char* text = NULL;
        memcpy(&text, record + where, sizeof text);
        return text == NULL ? "" : text;
      }
      return blaze_rt_to_text(blaze_value_from_dynamic(blaze_rt_record_value(record + where, kind)));
    }
    return "";
  }
  blaze_rt_dict* d = blaze_rt_dict_known(dict);
  if (d == NULL || key == NULL) return "";
  blaze_rt_dict_entry* e = blaze_rt_dict_find(d, key);
  if (e == NULL) return "";
  /* A program value written into a dictionary is a registered handle, while
     the text setter stores the pointer itself. A registered value is written
     as the text the language would print for it; a raw pointer is the text it
     is. A text handle registered from a record's field is not a boxed dynamic
     value, so the registry entry is what tells the two apart. */
  const BlazeValue held = blaze_value_from_dynamic(e->value);
  if (held.tag == BLAZE_VALUE_HANDLE || held.tag == BLAZE_VALUE_EXTERNAL) return blaze_rt_to_text(held);
  return (const char*)(uintptr_t)e->value;
}

double blaze_rt_dict_set_text(BlazeValue dictValue, const char* key, const char* value) {
  if (blaze_rt_record_set_value(dictValue, key, (double)(uintptr_t)value, 1)) return blaze_dyn_untagged(dictValue);
  const double dict = blaze_dyn_untagged(dictValue);
  // The reader of a text field casts the stored word straight back to a
  // pointer. A C string the caller handed over need not be a registered
  // pointer, so asking the registry for its handle answered zero and the field
  // read as the empty text.
  return blaze_rt_dict_set(blaze_value_from_dynamic(dict), key, (double)(uintptr_t)value);
}

const char* blaze_rt_dict_key_at(BlazeValue dictValue, double index) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) return blaze_rt_json_field_key(dict, index);
  const blaze_rt_dict* d = blaze_rt_dict_known(dict);
  if (d != NULL) {
    const size_t at = (size_t)index;
    return at >= d->count ? "" : d->entries[at].key;
  }
  if (dict != 0.0) {
    const char* layout = blaze_rt_record_layout(dict);
    if (layout != NULL) {
      const char* name = blaze_rt_record_field(layout, (int)index, NULL, NULL);
      return name == NULL ? "" : name;
    }
  }
  return "";
}

double blaze_rt_dict_value_at(BlazeValue dictValue, double index) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) return blaze_rt_json_field_value(dict, index);
  const blaze_rt_dict* d = blaze_rt_dict_known(dict);
  if (d != NULL) {
    const size_t at = (size_t)index;
    return at >= d->count ? 0.0 : d->entries[at].value;
  }
  if (dict != 0.0) {
    const char* layout = NULL;
    unsigned char* object = (unsigned char*)blaze_rt_record_object(dict, &layout);
    if (object != NULL && layout != NULL) {
      size_t where = 0;
      const char* kind = NULL;
      if (blaze_rt_record_field(layout, (int)index, &where, &kind) == NULL) return 0.0;
      const unsigned char* at = object + where;
      if (strcmp(kind, "f64") == 0) { double number = 0; memcpy(&number, at, sizeof number); return number; }
      if (strcmp(kind, "f32") == 0) { float small = 0; memcpy(&small, at, sizeof small); return (double)small; }
      if (strcmp(kind, "text") == 0) { const char* text = NULL; memcpy(&text, at, sizeof text); return blaze_dynamic_from_value(blaze_pointer_value(text)); }
      const void* pointer = NULL; memcpy(&pointer, at, sizeof pointer); return blaze_dynamic_from_value(blaze_pointer_value(pointer));
    }
  }
  return 0.0;
}

double blaze_rt_dict_value_at_ref(BlazeValue dictValue, double index) {
  const double dict = blaze_dyn_untagged(dictValue);
  // A compiled record's field is boxed as the dynamic value it is, so the loop
  // that reads the key and the value holds a value a typeof and a stringify
  // read. A dictionary is read before the record test, for the reason the length
  // is.
  if (dict == 0.0 || blaze_rt_dict_known(dict) != NULL) return blaze_rt_dict_value_at(blaze_value_from_dynamic(dict), index);
  const char* layout = NULL;
  unsigned char* object = (unsigned char*)blaze_rt_record_object(dict, &layout);
  if (object != NULL && layout != NULL) {
    size_t where = 0;
    const char* kind = NULL;
    if (blaze_rt_record_field(layout, (int)index, &where, &kind) == NULL) return 0.0;
    return blaze_rt_record_value(object + where, kind);
  }
  return blaze_rt_dict_value_at(blaze_value_from_dynamic(dict), index);
}

const char* blaze_rt_dict_value_at_text(BlazeValue dictValue, double index) {
  const double dict = blaze_dyn_untagged(dictValue);
  blaze_dyn* object = NULL;
  if (blaze_rt_dict_dynamic(dict, &object)) {
    blaze_dyn* held = blaze_dyn_lookup(blaze_rt_json_field_value(dict, index));
    return held != NULL && held->kind == BLAZE_DYN_TEXT && held->text != NULL ? held->text : "";
  }
  const blaze_rt_dict* d = blaze_rt_dict_known(dict);
  if (d != NULL) {
    const size_t at = (size_t)index;
    return at >= d->count ? "" : (const char*)(uintptr_t)d->entries[at].value;
  }
  if (dict != 0.0) {
    const char* layout = NULL;
    unsigned char* object = (unsigned char*)blaze_rt_record_object(dict, &layout);
    if (object != NULL && layout != NULL) {
      size_t where = 0;
      const char* kind = NULL;
      if (blaze_rt_record_field(layout, (int)index, &where, &kind) == NULL) return "";
      if (strcmp(kind, "text") != 0) return "";
      const char* text = NULL;
      memcpy(&text, object + where, sizeof text);
      return text == NULL ? "" : text;
    }
  }
  return "";
}

/* A reference key is the address the handle carries, written in base sixteen:
   the dictionary already keeps a text for every key, and one reference is one
   address, so the address is the key. */
static const char* blaze_rt_dict_refkey(double key, char* buffer, size_t size) {
  // A reference is the address it names. A handle's payload is not the
  // address, and the registry slot behind it may be reused long before the
  // dictionary entry is read; the pointer is what both keys compare.
  const BlazeValue value = blaze_value_from_dynamic(key);
  uint64_t address = 0;
  if (value.tag == BLAZE_VALUE_HANDLE) {
    blaze_rt_entry* entry = blaze_registry_entry_of_payload(value.payload);
    if (entry != NULL && entry->pointer != NULL) address = (uint64_t)(uintptr_t)entry->pointer;
  }
  if (address == 0) memcpy(&address, &key, sizeof address);
  snprintf(buffer, size, "%016llx", (unsigned long long)address);
  return buffer;
}

double blaze_rt_dict_set_refkey(BlazeValue dictValue, double key, double value) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_set(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer), value);
}

double blaze_rt_dict_get_refkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_get(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_get_refkey_ref(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  return blaze_rt_dict_get_refkey(blaze_value_from_dynamic(dict), key);
}

const char* blaze_rt_dict_get_refkey_text(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_get_text(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_set_refkey_text(BlazeValue dictValue, double key, const char* value) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_set_text(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer), value);
}

double blaze_rt_dict_set_refkey_ref(BlazeValue dictValue, double key, double value) {
  const double dict = blaze_dyn_untagged(dictValue);
  return blaze_rt_dict_set_refkey(blaze_value_from_dynamic(dict), key, value);
}

double blaze_rt_dict_has_refkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_has(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_delete_refkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_delete(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_key_ref_at(BlazeValue dictValue, double index) {
  const double dict = blaze_dyn_untagged(dictValue);
  const char* key = blaze_rt_dict_key_at(blaze_value_from_dynamic(dict), index);
  if (key == NULL || key[0] == '\\0') return 0.0;
  // The text is the address the reference names, so the answer is the word
  // those bits spell rather than the number the text reads as.
  const uint64_t address = (uint64_t)strtoull(key, NULL, 16);
  double reference = 0.0;
  memcpy(&reference, &address, sizeof reference);
  return reference;
}

/* A number key is the number itself. The dictionary keeps a text for every
   key, so the number is written as the bits of its double in base sixteen: two
   keys that are the same number are the same bits, and the text reads back as
   the number it was. A zero is one key whatever its sign, and every NaN is one
   key, which is what the language's maps say. */
static const char* blaze_rt_dict_numkey(double key, char* buffer, size_t size) {
  uint64_t bits;
  memcpy(&bits, &key, sizeof bits);
  if (key == 0.0) bits = 0;
  else if (key != key) bits = 0x7ff8000000000000ULL;
  snprintf(buffer, size, "%016llx", (unsigned long long)bits);
  return buffer;
}

double blaze_rt_dict_set_numkey(BlazeValue dictValue, double key, double value) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_set(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer), value);
}

double blaze_rt_dict_get_numkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_get(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_get_numkey_ref(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  return blaze_rt_dict_get_numkey(blaze_value_from_dynamic(dict), key);
}

const char* blaze_rt_dict_get_numkey_text(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_get_text(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_set_numkey_text(BlazeValue dictValue, double key, const char* value) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_set_text(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer), value);
}

double blaze_rt_dict_set_numkey_ref(BlazeValue dictValue, double key, double value) {
  const double dict = blaze_dyn_untagged(dictValue);
  return blaze_rt_dict_set_numkey(blaze_value_from_dynamic(dict), key, value);
}

double blaze_rt_dict_has_numkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_has(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer));
}

/* A sequence under a number key: the copy and the block are the text-keyed
   ones, and the key is the text the number is written as. */
double blaze_rt_dict_set_seq_numkey(BlazeValue dictValue, double key, void* value, double count, double size) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_set_seq(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer), value, count, size);
}

void* blaze_rt_dict_get_seq_numkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_get_seq(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_set_seq_refkey(BlazeValue dictValue, double key, void* value, double count, double size) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_set_seq(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer), value, count, size);
}

void* blaze_rt_dict_get_seq_refkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_get_seq(blaze_value_from_dynamic(dict), blaze_rt_dict_refkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_delete_numkey(BlazeValue dictValue, double key) {
  const double dict = blaze_dyn_untagged(dictValue);
  char buffer[32];
  return blaze_rt_dict_delete(blaze_value_from_dynamic(dict), blaze_rt_dict_numkey(key, buffer, sizeof buffer));
}

double blaze_rt_dict_key_num_at(BlazeValue dictValue, double index) {
  const double dict = blaze_dyn_untagged(dictValue);
  const char* key = blaze_rt_dict_key_at(blaze_value_from_dynamic(dict), index);
  uint64_t bits = 0;
  double answer;
  if (key == NULL || key[0] == '\\0') return 0.0;
  bits = strtoull(key, NULL, 16);
  memcpy(&answer, &bits, sizeof answer);
  return answer;
}

static const double* blaze_rt_arguments = NULL;
static size_t blaze_rt_argument_count = 0;

void blaze_rt_arguments_set(const double* values, size_t count) {
  blaze_rt_arguments = values;
  blaze_rt_argument_count = count;
}

size_t blaze_rt_argv_count(void) {
  /* The length process.argv has: the program, the file it runs, and the
     arguments it was given. blaze_rt_argv counts from the same place, so the
     two have to agree on where the first argument is. */
  return blaze_rt_argument_count + 2;
}

double blaze_rt_argv(size_t index) {
  /* The index is the one process.argv uses: 0 is where the program runs, 1 is
     the file it runs, and 2 is the first argument it was given. Both the two
     entries the host does not hold arguments for and the read past the end of
     the array are settled here in every mode, because the index is the
     runtime's own arithmetic rather than a check a program makes of itself:
     the ABI promises NaN for an index that names no argument, and a danger
     build leaves out the checks a program makes of itself, not this. Without
     it a program that reads an argument it was not given reads a pointer
     before the array, or off the end of a VLA the host sized for the
     arguments that exist.

     NaN is the answer because the source reads it as one: process.argv holds
     strings, and the two entries before the arguments are the path the
     program runs and the file it runs, neither of which is a number. Reading
     an argument the program was not given is +undefined, and a zero there
     would be a value the source never wrote. */
  if (index < 2) return NAN;
  const size_t argument = index - 2;
  if (blaze_rt_arguments == NULL || argument >= blaze_rt_argument_count) return NAN;
  return blaze_rt_arguments[argument];
}

/* The argument texts, borrowed from the host's own array: a native compiler's
   command line is texts (a project file, a flag, a directory), while a program
   the source runs reads its arguments as the numbers the runtime hands it. */
static const char* const* blaze_rt_host_argument_values = NULL;
static size_t blaze_rt_host_argument_total = 0;

void blaze_rt_host_arguments_set(const char* values, size_t count) {
  blaze_rt_host_argument_values = (const char* const*)values;
  blaze_rt_host_argument_total = values == NULL ? 0 : count;
}

size_t blaze_rt_host_argument_count(void) {
  return blaze_rt_host_argument_total;
}

const char* blaze_rt_host_argument(size_t index) {
  const char* value = NULL;
  if (blaze_rt_host_argument_values != NULL && index < blaze_rt_host_argument_total) {
    value = blaze_rt_host_argument_values[index];
  }
  if (value == NULL) value = "";
  return blaze_rt_string_new((const unsigned char*)value, strlen(value));
}

/* The style a value is written as text in: the way the language writes it.
   The style is a state of the runtime, set once when the program starts, and
   every place the runtime writes a value as text writes it in the style that
   is set. Two languages place a number differently, and one of them writes a
   whole number with a marker the other has no word for. */
static int blaze_rt_text_style = 0;

void blaze_rt_set_text_style(int style) {
  blaze_rt_text_style = style;
}

void blaze_rt_print_text(const char* text) {
${guarded ? "  if (text == NULL) return;" : ""}
  /* fputs rather than a write of a known length: a caller may hand this a
     buffer of its own rather than a string the runtime allocated, and reading
     the header in front of one of those is reading memory that is not there.
     blaze_rt_text_length is for a value the compiler knows is a string. */
  fputs(text, stdout);
}

void blaze_rt_print_error_text(const char* text) {
${guarded ? "  if (text == NULL) return;" : ""}
  /* The error stream is not buffered with the output, so a program that writes a
     line and then fails has both, in the order it wrote them. */
  fflush(stdout);
  fputs(text, stderr);
}

void blaze_rt_print_text_n(const char* text, size_t length) {
${guarded ? "  if (text == NULL) return;" : ""}
  /* fwrite rather than a write: the output is buffered, so a template written
     a part at a time is still written out once. The count is the length rather
     than what fputs would find, which is the work this entry exists to save. */
  fwrite(text, 1, length, stdout);
}

/* Copies the bytes of a number that fit, NUL terminated, and reports how many
   were written. The length the ABI promises is the number of bytes written,
   so a caller that sizes or walks its buffer by it never steps past the end
   of the buffer it was given. */
static size_t blaze_rt_write_number(const char* text, size_t length, unsigned char* buffer, size_t size) {
  /* A buffer of nothing holds nothing. The subtraction below underflows at
     size 0, so the case is settled before it rather than by a guard a danger
     build leaves out: the ABI promises 0 for a size of 0 in every mode, and
     the subtraction is the runtime's own arithmetic rather than a check the
     program makes of itself. */
  if (size == 0) return 0;
  const size_t written = length < size - 1 ? length : size - 1;
  memcpy(buffer, text, written);
  buffer[written] = '\\0';
  return written;
}

/* The answer a value's shortest decimal has been, kept.

   What a number is written as does not depend on when it is asked for, and a
   program writes the same few numbers out over and over: the scale of a
   record, the price of an item, the constant of a computation, the same field
   of every element of an array. The search below is what a value costs the
   first time it is said and not what it costs every time: a slot holds the
   bits of the value, the style it was written in and the bytes it was written
   as, and a value whose bits are in a slot is copied out rather than searched
   for again.

   The table belongs to the thread, because two threads writing two numbers do
   not have to be told about each other and a torn slot would be a wrong number
   rather than a slow one. It is direct-mapped: a slot is the value's bits
   folded and cut, so two values that land in one slot take turns rather than
   growing a table nothing ever shrinks. */
#define BLAZE_RT_NUMBER_SLOTS 128u
/* The longest a double is written: -1.7976931348623157e+308 is 24 bytes. */
#define BLAZE_RT_NUMBER_TEXT 28u

typedef struct {
  uint64_t bits;
  unsigned char style;
  unsigned char length;
  unsigned char text[BLAZE_RT_NUMBER_TEXT];
} blaze_number_slot;

static _Thread_local blaze_number_slot blaze_number_known[BLAZE_RT_NUMBER_SLOTS];

static blaze_number_slot* blaze_number_slot_of(double value) {
  uint64_t bits;
  memcpy(&bits, &value, sizeof bits);
  /* A value's low bits are the ones a written decimal has few of: 12.5 and
     7.25 are two mantissas whose bottom bits are all zero, so folding the word
     onto itself puts both in one slot. Multiplying by the golden ratio's odd
     neighbour and taking the top bits mixes every bit into the choice. */
  bits ^= (uint64_t)blaze_rt_text_style;
  return &blaze_number_known[(size_t)((bits * 0x9E3779B97F4A7C15ULL) >> 57)];
}

size_t blaze_rt_format_number(double value, unsigned char* buffer, size_t size) {
  /* The shortest decimal that reads back as this value, placed the way the
     source language places it: in full from 1e-6 up to 1e21, and in exponential
     form outside that range. The program this build delivers is compared
     against the source, so both have to write a number the same way. A value
     that is not finite has no shortest decimal, so the language writes those as
     Infinity, -Infinity and NaN. A zero of either sign is written as 0: the
     language writes a negative zero the same way it writes a positive one, and
     only a test for the sign of a zero can tell them apart. */
  const char* fixed = NULL;
  /* A language writes a value that is not a number its own way, and so does a
     zero of either sign: one language writes "-0.0" and the other writes "0".
     The style is what says which, and it is set once when the program starts. */
  if (blaze_rt_text_style == 1) {
    if (isnan(value)) fixed = "nan";
    else if (isinf(value)) fixed = signbit(value) ? "-inf" : "inf";
    else if (value == 0.0) fixed = signbit(value) ? "-0.0" : "0.0";
  } else {
    if (isnan(value)) fixed = "NaN";
    else if (isinf(value)) fixed = signbit(value) ? "-Infinity" : "Infinity";
    else if (value == 0.0) fixed = "0";
  }
  if (fixed != NULL) {
    return blaze_rt_write_number(fixed, strlen(fixed), buffer, size);
  }
  const int negative = signbit(value);
  const double magnitude = negative ? -value : value;
  /* A whole number below 2^53 is written as its own digits, with no search and
     no probe.

     The search below finds the shortest decimal that reads back as this value.
     Below 2^53 that shortest decimal is the number itself: every integer in
     that range is exactly representable, and no other integer rounds to it,
     because doubles are at most one apart there and the half-step between two
     of them is under one. So the digits the search goes on to write are the
     digits of the integer, and the search found nothing a shorter form did not.

     The bound is load-bearing and is the reason this is not simply "any whole
     number". Past 2^53 a double no longer holds the integer it was given, and
     the shortest form that reads back is a shorter decimal of the number the
     double really holds — which is what the search is for, and what writing the
     integer's own digits would not be. */
  if (magnitude < 9007199254740992.0 && magnitude == (double)(long long)magnitude) {
    unsigned long long whole = (unsigned long long)magnitude;
    char written[24];
    int used = 0;
    if (negative) written[used++] = '-';
    do {
      written[used++] = (char)('0' + (int)(whole % 10ULL));
      whole /= 10ULL;
    } while (whole != 0ULL && used < (int)sizeof written);
    for (int left = 0, right = used - (negative ? 1 : 0) - 1; left < right; left += 1, right -= 1) {
      const char swap = written[negative ? left + 1 : left];
      written[negative ? left + 1 : left] = written[negative ? right + 1 : right];
      written[negative ? right + 1 : right] = swap;
    }
    /* A whole number written as a fraction keeps its point: the language
       writes 1.0 and not 1, because the two are two numbers. */
    if (blaze_rt_text_style == 1) {
      written[used++] = '.';
      written[used++] = '0';
    }
    written[used] = '\\0';
    return blaze_rt_write_number(written, (size_t)used, buffer, size);
  }
  /* A value the thread has already written is written again from what it was
     written as. */
  {
    blaze_number_slot* slot = blaze_number_slot_of(value);
    uint64_t bits;
    memcpy(&bits, &value, sizeof bits);
    if (slot->length != 0 && slot->bits == bits && slot->style == (unsigned char)blaze_rt_text_style) {
      return blaze_rt_write_number((const char*)slot->text, (size_t)slot->length, buffer, size);
    }
  }
  /* The shortest decimal that reads back as this value.

     The obvious search for it starts at no digits and adds one at a time, and
     every step is a snprintf followed by a strtod: a number that needs three
     digits costs three of each, one that needs seventeen costs seventeen, and
     both are locale-aware libc calls. Printing a number runs this.

     Whether a given number of digits reads back is monotone in the number of
     digits. A form with more digits is the same value written with more of it
     said, so once one reads back every longer one does too, and the shortest
     form is therefore the first precision that reads back — a boundary, which
     is what a binary search is for. Five or so probes find it instead of
     seventeen, and the answer is the same one the walk found because it is the
     same number rather than a differently rounded one.

     Seventeen digits always read back, since that is the whole of a double, so
     the search has an upper end that is known to hold. */
  char text[40];
  int low = 0;
  int high = 16;
  while (low < high) {
    const int middle = (low + high) / 2;
    snprintf(text, sizeof text, "%.*e", middle, magnitude);
    if (strtod(text, NULL) == magnitude) high = middle;
    else low = middle + 1;
  }
  snprintf(text, sizeof text, "%.*e", low, magnitude);

  /* text is d.dddde[+-]XX: the digits, and where the decimal point belongs. */
  char digits[24];
  int count = 0;
  int exponent = 0;
  for (int index = 0; text[index] != '\\0'; index += 1) {
    if (text[index] == 'e') { exponent = atoi(text + index + 1); break; }
    if (text[index] == '.') continue;
    digits[count++] = text[index];
  }
  digits[count] = '\\0';
  const int point = exponent + 1;


  /* The three shapes a number takes, each written byte by byte. Formatting
     two characters, a digit string and a small integer through snprintf is a
     locale-aware libc call each, and this runs for every number a program
     prints. */
  char written[64];
  int used = 0;
  if (negative) written[used++] = '-';
  /* The range a number is written in full, which is the language's own: one
     writes it in full from 1e-6 up to 1e21 and the other from 1e-4 up to
     1e16, and outside that range both write it in exponential form. */
  const int python = blaze_rt_text_style == 1;
  const int lowest = python ? -3 : -5;
  const int highest = python ? 16 : 21;
  if (point >= lowest && point <= highest) {
    if (point <= 0) {
      written[used++] = '0';
      written[used++] = '.';
      for (int index = 0; index < -point; index += 1) written[used++] = '0';
      memcpy(written + used, digits, (size_t)count);
      used += count;
    } else if (point >= count) {
      memcpy(written + used, digits, (size_t)count);
      used += count;
      for (int index = 0; index < point - count; index += 1) written[used++] = '0';
      /* A whole number written as a fraction keeps its point: the language
         writes 8.0 and not 8, because the two are two numbers. */
      if (python) {
        written[used++] = '.';
        written[used++] = '0';
      }
    } else {
      memcpy(written + used, digits, (size_t)point);
      used += point;
      written[used++] = '.';
      memcpy(written + used, digits + point, (size_t)(count - point));
      used += count - point;
    }
    written[used] = '\\0';
  } else {
    written[used++] = digits[0];
    if (count > 1) {
      written[used++] = '.';
      memcpy(written + used, digits + 1, (size_t)(count - 1));
      used += count - 1;
    }
    written[used++] = 'e';
    int scale = point - 1;
    if (scale < 0) {
      written[used++] = '-';
      scale = -scale;
    } else {
      written[used++] = '+';
    }
    /* The digits of the exponent, with no leading zero: the language writes
       1e-7 and not 1e-07, and three digits is the most a double needs. */
    char scale_text[4];
    int scale_count = 0;
    do {
      scale_text[scale_count++] = (char)('0' + scale % 10);
      scale /= 10;
    } while (scale > 0);
    /* The exponent of one language is written with a zero in front of a single
       digit, and the other's is not: 1e-05 and 1e-5 are two spellings of one
       number and only one of them is the language's. */
    if (python && scale_count < 2) {
      scale_text[scale_count] = '0';
      scale_count += 1;
    }
    while (scale_count > 0) written[used++] = scale_text[--scale_count];
    written[used] = '\\0';
  }

  /* The bytes are kept for the next writing of this value, which is the whole
     of what the search above is worth keeping: a value said twice is searched
     for once. A slot holds the sign as well as the digits, because the value's
     bits are what the slot is found by. */
  if (used > 0 && used <= (int)BLAZE_RT_NUMBER_TEXT) {
    blaze_number_slot* slot = blaze_number_slot_of(value);
    memcpy(&slot->bits, &value, sizeof slot->bits);
    slot->style = (unsigned char)blaze_rt_text_style;
    slot->length = (unsigned char)used;
    memcpy(slot->text, written, (size_t)used);
  }

  return blaze_rt_write_number(written, (size_t)used, buffer, size);
}

/* Whether "value", written at "digits" digits after the point, is a tie the C
   library breaks downwards — that is, one whose even neighbour is the smaller
   of the two and so has to be written the other way round.

   See the note above the caller for the derivation: a tie at "f" digits is a
   value "m * 2^e" whose twos are exactly "-(e + f + 1)" of them, and it breaks
   downwards exactly when "(m / 2^d) * 5^f" is one more than a multiple of
   four. */
static int blaze_fixed_breaks_down(double value, int digits) {
  if (value == 0.0 || !isfinite(value)) return 0;
  int exponent = 0;
  /* The magnitude, because a tie is written away from zero and the two numbers
     it stands between are the same whichever side of it the value is on. A
     negative double has a negative mantissa, and reading one as an unsigned
     whole number is not a number at all. */
  const double fraction = frexp(fabs(value), &exponent);
  /* "value" as a whole number times a power of two: the mantissa is exact at
     53 bits, which is every bit a double carries. */
  uint64_t mantissa = (uint64_t)ldexp(fraction, 53);
  const int twos = -(exponent - 53 + digits + 1);
  if (twos < 0) return 0;
  uint64_t whole = mantissa;
  for (int at = 0; at < twos; at += 1) {
    if (whole % 2 != 0) return 0;
    whole /= 2;
  }
  /* "5^digits" is one more than a multiple of four however large it is, so the
     residue of "(mantissa / 2^d) * 5^digits" is the residue of the quotient. */
  return whole % 4 == 1;
}

size_t blaze_rt_format_number_fixed(double value, int digits, unsigned char* buffer, size_t size) {
  /* What x.toFixed(d) writes: the same digits every time, rounded at the last of
     them, and never the exponent form the shortest writing falls back on. A
     value that is not finite, and one of a million million million and over, is
     written as the language writes it rather than at the digits asked for:
     (1e21).toFixed(2) is 1e+21 and not the twenty two digits that follow the
     point, and what follows the point of a value that is not a number is
     nothing at all. */
  if (isnan(value) || isinf(value) || fabs(value) >= 1e21) {
    return blaze_rt_format_number(value, buffer, size);
  }
  char text[512];
  const int wanted = digits < 0 ? 0 : (digits > 400 ? 400 : digits);
  int written = snprintf(text, sizeof text, "%.*f", wanted, value);
  if (written < 0) return blaze_rt_format_number(NAN, buffer, size);
  /* A tie is written away from zero and the C library breaks one to even, so
     "(2.5).toFixed(0)" is 3 and "(0.5).toFixed(0)" is 1 where "%.*f" writes 2
     and 0 — and "(3.5).toFixed(0)" is 4 where both write 4. A program that
     prints a number at a fixed number of digits prints what its source
     prints, so the break is corrected here rather than left to the library.

     A tie is decided on the exact value rather than on the digits, because the
     digits cannot tell one: "1.005" is written "1.005" at three digits by a
     library rounding it correctly, and it is not a tie, because the double
     under it is a hair below 1.005.

     Write the value as "m * 2^e", which every double can be written as with
     "m" a whole number. It is a tie at "f" digits exactly when
     "m * 5^f * 2^(e + f + 1)" is an odd whole number — which it can only be
     when "e + f + 1" is negative, and then only when the twos in "m" are
     exactly as many as cancel them. That test is "blaze_fixed_breaks_down".

     Of the two numbers a tie stands between, the library wrote the even one.
     Away from zero is the other one exactly when the even one is the smaller,
     which is when "(m / 2^d) * 5^f" is one more than a multiple of four —
     "5^f" being one more than a multiple of four however large "f" is. */
  if (blaze_fixed_breaks_down(value, wanted)) {
    int at = 0;
    while (at < written && text[written - 1 - at] == '9') {
      text[written - 1 - at] = '0';
      at += 1;
    }
    if (at == written) {
      /* Every digit was a nine, so the value grew by a whole digit. */
      memmove(text + 1, text, (size_t)written);
      text[0] = '1';
      written += 1;
    } else {
      text[written - 1 - at] = (char)(text[written - 1 - at] + 1);
    }
  }
  /* A number that needs more of the buffer than it has is written at the width
     of the buffer rather than past the end of it. */
  const size_t used = (size_t)written > size - 1 ? size - 1 : (size_t)written;
  /* The sign of a zero is not written, and only a value that is one has none to
     write: (-0).toFixed(9) is 0.000000000, while -0.004 at two digits is -0.00
     in the language as well. */
  if (used > 0 && text[0] == '-' && value == 0.0) {
    memmove(text, text + 1, used - 1);
    return blaze_rt_write_number(text, used - 1, buffer, size);
  }
  return blaze_rt_write_number(text, used, buffer, size);
}

size_t blaze_rt_format_number_precision(double value, int digits, unsigned char* buffer, size_t size) {
  /* What x.toPrecision(p) writes: p significant digits, in full where the
     decimal exponent is from -6 up to p - 1 and in exponential form outside
     that range. A value that is not finite has no digits to write, so the
     language's own writing of it is answered. */
  if (!isfinite(value)) return blaze_rt_format_number(value, buffer, size);
  const int wanted = digits < 1 ? 1 : (digits > 100 ? 100 : digits);
  const int negative = signbit(value);
  const double magnitude = negative ? -value : value;
  if (magnitude == 0.0) {
    /* A zero has no significant digit to write, so it is the whole part and
       the zeros down to the last of the digits asked for: (0).toPrecision(3)
       is 0.00. Its sign is not written, as the shortest writing of a zero does
       not write it either. */
    char zero[128];
    int used = 0;
    zero[used++] = '0';
    if (wanted > 1) {
      zero[used++] = '.';
      for (int index = 1; index < wanted; index += 1) zero[used++] = '0';
    }
    zero[used] = '\\0';
    return blaze_rt_write_number(zero, (size_t)used, buffer, size);
  }
  /* The p significant digits are the library's writing of the value in
     scientific form, and its exponent is the decimal exponent. */
  char scientific[128];
  if (snprintf(scientific, sizeof scientific, "%.*e", wanted - 1, magnitude) < 0) {
    return blaze_rt_format_number(NAN, buffer, size);
  }
  char significant[128];
  int count = 0;
  int exponent = 0;
  for (int index = 0; scientific[index] != '\\0'; index += 1) {
    if (scientific[index] == 'e') {
      exponent = atoi(scientific + index + 1);
      break;
    }
    if (scientific[index] == '.') continue;
    if (scientific[index] >= '0' && scientific[index] <= '9') significant[count++] = scientific[index];
  }
  significant[count] = '\\0';
  /* A tie is written away from zero and the C library breaks one to even. The
     digit a tie is rounded at is the p-th significant digit, which is the same
     decimal place as (p - 1 - exponent) digits after the point, so the test is
     the one toFixed already uses. */
  const int place = wanted - 1 - exponent;
  if (place >= 0 && blaze_fixed_breaks_down(value, place)) {
    int at = count - 1;
    while (at >= 0 && significant[at] == '9') {
      significant[at] = '0';
      at -= 1;
    }
    if (at < 0) {
      /* Every digit was a nine: the value grew by a place, and the writing is
         one and the zeros down to the digit asked for, with the exponent one
         higher. */
      significant[0] = '1';
      for (int index = 1; index < wanted; index += 1) significant[index] = '0';
      count = wanted;
      exponent += 1;
    } else {
      significant[at] = (char)(significant[at] + 1);
    }
    significant[count] = '\\0';
  }
  char text[160];
  int used = 0;
  if (negative) text[used++] = '-';
  if (exponent < -6 || exponent >= wanted) {
    /* The exponential form writes one digit before the point and p - 1 after
       it, and the exponent with its sign and no zeros in front of it. */
    text[used++] = significant[0];
    if (wanted > 1) {
      text[used++] = '.';
      memcpy(text + used, significant + 1, (size_t)(wanted - 1));
      used += wanted - 1;
    }
    text[used++] = 'e';
    int scale = exponent;
    if (scale < 0) {
      text[used++] = '-';
      scale = -scale;
    } else {
      text[used++] = '+';
    }
    char scale_text[4];
    int scale_count = 0;
    do {
      scale_text[scale_count++] = (char)('0' + scale % 10);
      scale /= 10;
    } while (scale > 0);
    while (scale_count > 0) text[used++] = scale_text[--scale_count];
  } else if (exponent >= 0) {
    /* Every significant digit is before the point, or some of them after it;
       a value whose last digit is the unit keeps no point at all. */
    const int point = exponent + 1;
    memcpy(text + used, significant, (size_t)point);
    used += point;
    if (point < wanted) {
      text[used++] = '.';
      memcpy(text + used, significant + point, (size_t)(wanted - point));
      used += wanted - point;
    }
  } else {
    /* The value is below one: the zeros between the point and the first
       significant digit belong to the writing. */
    text[used++] = '0';
    text[used++] = '.';
    for (int index = 0; index < -exponent - 1; index += 1) text[used++] = '0';
    memcpy(text + used, significant, (size_t)wanted);
    used += wanted;
  }
  text[used] = '\\0';
  return blaze_rt_write_number(text, (size_t)used, buffer, size);
}

/* A number written in base two or base sixteen the way the language writes
   Number.prototype.toString(radix): the exact binary value of the double, a
   leading minus for a negative number, and no exponent. A double is a dyadic
   rational, so its writing in a power of two ends; snprintf's %a already names
   the bits exactly, and the exponent says where the point goes. */
size_t blaze_rt_format_number_radix(double value, unsigned base, unsigned char* buffer, size_t size) {
  if (base != 2u && base != 16u) return 0;
  if (isnan(value)) return blaze_rt_write_number("NaN", 3, buffer, size);
  if (isinf(value)) {
    return signbit(value)
      ? blaze_rt_write_number("-Infinity", 9, buffer, size)
      : blaze_rt_write_number("Infinity", 8, buffer, size);
  }
  if (value == 0.0) return blaze_rt_write_number("0", 1, buffer, size);
  const int negative = value < 0.0;
  const double magnitude = negative ? -value : value;
  char exact[64];
  const int length = snprintf(exact, sizeof exact, "%a", magnitude);
  if (length <= 0 || (size_t)length >= sizeof exact) return blaze_rt_write_number("0", 1, buffer, size);
  /* "0x1.8p+3": the hexadecimal digits after the prefix are the bits of the
     mantissa, the digits after the point are its fraction, and the exponent
     says how many bits the point moves. */
  char bits[1200];
  size_t bitCount = 0;
  int fractionDigits = 0;
  int afterPoint = 0;
  int at = 2;
  for (; at < length && exact[at] != 'p'; at += 1) {
    const char digit = exact[at];
    if (digit == '.') {
      afterPoint = 1;
      continue;
    }
    unsigned nibble;
    if (digit >= '0' && digit <= '9') nibble = (unsigned)(digit - '0');
    else if (digit >= 'a' && digit <= 'f') nibble = (unsigned)(digit - 'a' + 10);
    else return blaze_rt_write_number("0", 1, buffer, size);
    for (int shift = 3; shift >= 0; shift -= 1) {
      if (bitCount + 1 < sizeof bits) bits[bitCount++] = (char)('0' + ((nibble >> shift) & 1u));
    }
    if (afterPoint) fractionDigits += 1;
  }
  const int exponent = at < length ? (int)strtol(exact + at + 1, NULL, 10) : 0;
  /* value = bits * 2^(exponent - 4 * fractionDigits), so the point sits that
     many bits from the right of the digit string. */
  const int shift = exponent - 4 * fractionDigits;
  if (shift >= 0) {
    for (int zero = 0; zero < shift && bitCount + 1 < sizeof bits; zero += 1) bits[bitCount++] = '0';
  } else {
    const size_t wanted = (size_t)(-shift);
    if (wanted >= sizeof bits) return blaze_rt_write_number("0", 1, buffer, size);
    if (wanted > bitCount) {
      const size_t pad = wanted - bitCount;
      for (size_t index = bitCount; index > 0; index -= 1) bits[index + pad - 1] = bits[index - 1];
      for (size_t index = 0; index < pad; index += 1) bits[index] = '0';
      bitCount = wanted;
    }
  }
  const size_t fractionBits = shift >= 0 ? 0 : (size_t)(-shift);
  const size_t integerBits = bitCount - fractionBits;
  char text[1200];
  size_t used = 0;
  if (negative) text[used++] = '-';
  if (base == 2u) {
    size_t first = 0;
    while (first + 1 < integerBits && bits[first] == '0') first += 1;
    if (integerBits == 0) text[used++] = '0';
    else for (size_t index = first; index < integerBits; index += 1) text[used++] = bits[index];
    size_t last = bitCount;
    while (last > integerBits && bits[last - 1] == '0') last -= 1;
    if (last > integerBits) {
      text[used++] = '.';
      for (size_t index = integerBits; index < last; index += 1) text[used++] = bits[index];
    }
  } else {
    size_t first = 0;
    while (first + 1 < integerBits && bits[first] == '0') first += 1;
    if (integerBits == 0) {
      text[used++] = '0';
    } else {
      /* A partial leading nibble is written first, then the whole ones. */
      const size_t lead = (integerBits - first) % 4u;
      if (lead != 0u) {
        unsigned nibble = 0;
        for (size_t index = first; index < first + lead; index += 1) nibble = (nibble << 1) | (bits[index] == '1' ? 1u : 0u);
        text[used++] = "0123456789abcdef"[nibble];
        first += lead;
      }
      while (first < integerBits) {
        unsigned nibble = 0;
        for (size_t index = first; index < first + 4; index += 1) nibble = (nibble << 1) | (bits[index] == '1' ? 1u : 0u);
        text[used++] = "0123456789abcdef"[nibble];
        first += 4;
      }
    }
    size_t last = bitCount;
    while (last > integerBits && bits[last - 1] == '0') last -= 1;
    if (last > integerBits) {
      text[used++] = '.';
      for (size_t index = integerBits; index < last; index += 4) {
        unsigned nibble = 0;
        for (size_t bit = 0; bit < 4; bit += 1) nibble = (nibble << 1) | (index + bit < last && bits[index + bit] == '1' ? 1u : 0u);
        text[used++] = "0123456789abcdef"[nibble];
      }
      while (used > 0 && text[used - 1] == '0') used -= 1;
    }
  }
  text[used] = '\\0';
  return blaze_rt_write_number(text, used, buffer, size);
}

void blaze_rt_print_number(double value) {
  char text[64];
  /* A program prints a number the way the host it was written for prints it,
     and that host writes a negative zero with its sign. Only an interpolation
     reads one as the plain zero the language makes of it, which is what
     blaze_rt_format_number answers and what this would answer without this. */
  if (value == 0.0 && signbit(value)) {
    /* A negative zero is written with its sign, and the way it is written is
       the language's: one writes -0 and the other writes -0.0. */
    if (blaze_rt_text_style == 1) {
      fwrite("-0.0", 1, 4, stdout);
      return;
    }
    fwrite("-0", 1, 2, stdout);
    return;
  }
  const size_t written = blaze_rt_format_number(value, (unsigned char*)text, sizeof text);
  fwrite(text, 1, written, stdout);
}

void blaze_rt_print_whole(long long value, int bigint) {
  /* A whole number above 2^53 is not a number a double holds, so handing one to
     the formatter above answers a different number than the program wrote: a
     bigint literal of 9007199254740993 printed as 9007199254740992. The digits
     are therefore written from the integer itself. The magnitude is taken
     unsigned because the most negative value negates to itself as a signed one
     and its digits would then never come out. The n of a bigint is the word the
     language prints after the digits, and it is written here rather than by the
     backend because the backend has no way to write one character. */
  char digits[20];
  int count = 0;
  unsigned long long magnitude = value < 0 ? 0ULL - (unsigned long long)value : (unsigned long long)value;
  do {
    digits[count++] = (char)('0' + (int)(magnitude % 10));
    magnitude /= 10;
  } while (magnitude > 0);
  if (value < 0) fputc('-', stdout);
  while (count > 0) fputc(digits[--count], stdout);
  /* The marker is the word one language prints after the digits of a whole
     number and the other has no word for. */
  if (bigint && blaze_rt_text_style != 1) fputc('n', stdout);
}
void blaze_rt_print_newline(void) {
  fputc('\\n', stdout);
  fflush(stdout);
}

/* Prints one 64 bit limb as eight lowercase hex digits, most significant
   nibble first. Used to print a u256 in hex, limb by limb from the top down. */
void blaze_rt_print_hex_u64(uint64_t value) {
  static const char hex[] = "0123456789abcdef";
  for (int i = 28; i >= 0; i -= 4) {
    fputc(hex[(value >> i) & 0xfu], stdout);
  }
}

void blaze_rt_raise(const char* message) {
  blaze_rt_last_message = message == NULL ? "" : message;
  fprintf(stderr, "blaze: %s\\n", blaze_rt_last_message);
  exit(2);
}

const char* blaze_rt_last_error(void) {
  return blaze_rt_last_message;
}

/* The kind a boxed dynamic value is registered as. The old runtime kept a
   second, untyped registry beside this one; the one registry now names every
   value, with the kind and the generation in its entry. */
static uint32_t blaze_dyn_kind_of(const blaze_dyn* d) {
  switch (d->kind) {
    case BLAZE_DYN_NUMBER: return BLAZE_HANDLE_NUMBER;
    case BLAZE_DYN_BOOL: return BLAZE_HANDLE_BOOLEAN;
    case BLAZE_DYN_NULL: return BLAZE_HANDLE_NIL;
    case BLAZE_DYN_TEXT: return BLAZE_HANDLE_STRING;
    case BLAZE_DYN_ARRAY: return BLAZE_HANDLE_ARRAY;
    case BLAZE_DYN_OBJECT: return BLAZE_HANDLE_OBJECT;
    case BLAZE_DYN_BIGINT: return BLAZE_HANDLE_BIGINT;
    default: return BLAZE_HANDLE_CLOSURE;
  }
}

/* The entry a handle payload names, or NULL where the slot is out of range,
   released stale. The payload is the index and the generation of the slot,
   both carried in the double a program holds. */
static blaze_rt_entry* blaze_registry_entry_of_payload(uint64_t payload) {
  const uint32_t index = (uint32_t)(payload & 0xffffffffULL);
  const uint32_t generation = (uint32_t)(payload >> 32);
  if (index == 0 || index > blaze_rt_registry_count) return NULL;
  blaze_rt_entry* entry = &blaze_rt_registry[index - 1];
  if (entry->state != BLAZE_ENTRY_LIVE || entry->generation != generation) return NULL;
  return entry;
}

static double blaze_dyn_register(void* p) {
  blaze_dyn* d = (blaze_dyn*)p;
  /* The pool owns the value and never gives it back, so a registry release
     must not free a pointer to it. Handle 0 stays the invalid handle. */
  BlazeValue handle = blaze_registry_register(blaze_dyn_kind_of(d), p, d->count, BLAZE_ENTRY_EXTERNAL);
  blaze_rt_registry[blaze_value_index(&handle) - 1].dynamic = 1;
  // A dynamic value is passed as the word its handle is, but a lowering may
  // also carry the address of the value it holds. The pointer table is what
  // reads that address back as the handle it names, so the address of a boxed
  // value is remembered beside the entries of compiled objects.
  blaze_pointer_remember(p, blaze_value_index(&handle));
  double number = 0.0;
  memcpy(&number, &handle.payload, sizeof number);
  return number;
}
/* A boxed value as the tagged ABI carries it, and back. The payload is the
   handle itself; the tag and kind are read from the registry entry the handle
   names, so they cannot be forged by a number that happens to look similar. */
static BlazeValue blaze_dyn_tagged(double h) {
  BlazeValue value;
  memcpy(&value.payload, &h, sizeof value.payload);
  value.tag = BLAZE_VALUE_HANDLE;
  value.kind = 0;
  blaze_rt_entry* entry = blaze_registry_entry_of_payload(value.payload);
  if (entry != NULL) {
    value.kind = entry->kind;
    if (entry->external) value.tag = BLAZE_VALUE_EXTERNAL;
  }
  return value;
}

static double blaze_dyn_untagged(BlazeValue value) {
  double number = 0.0;
  memcpy(&number, &value.payload, sizeof number);
  return number;
}

/* The bridge from a lowering that still carries a value in a double. A double
   that names a live registry entry is that entry's tagged value; anything else
   is a number, with every bit of its IEEE-754 representation preserved. */
BlazeValue blaze_value_from_dynamic(double value) {
  /* A lowering that still carries a reference in a double may hand over the
     address itself. The pointer registry names such a value without reading
     anything before it; a handle payload names a boxed value; otherwise it is
     a number. */
  BlazeValue byPointer = blaze_value_null();
  /* Older generated C carried a reference as the numeric value of its
     address. Preserve that form while also accepting the bit-preserved word
     the machine backend and ref<any> fields carry. */
  if (isfinite(value) && value >= 0.0 && (long double)value <= (long double)UINTPTR_MAX) {
    byPointer = blaze_pointer_value((const void*)(uintptr_t)value);
    if (byPointer.tag == BLAZE_VALUE_HANDLE) return byPointer;
  }
  uint64_t pointerBits = 0;
  memcpy(&pointerBits, &value, sizeof pointerBits);
  byPointer = blaze_pointer_value((const void*)(uintptr_t)pointerBits);
  if (byPointer.tag == BLAZE_VALUE_HANDLE) return byPointer;
  BlazeValue tagged = blaze_dyn_tagged(value);
  if (tagged.kind == 0) return blaze_value_number(value);
  return tagged;
}

double blaze_dynamic_from_value(BlazeValue value) {
  return blaze_dyn_untagged(value);
}

BlazeValue blaze_value_c_text(const char* text) {
  return blaze_registry_register(BLAZE_HANDLE_STRING, (void*)text, text == NULL ? 0 : strlen(text) + 1, BLAZE_ENTRY_EXTERNAL);
}

BlazeValue blaze_value_from_text(const char* text) {
  return blaze_pointer_value((const void*)text);
}

double blaze_value_ref(void* pointer) {
  if (pointer == NULL) return 0.0;
  if (blaze_pointer_find(pointer) == 0) {
    const blaze_rt_header* header = blaze_rt_header_of(pointer);
    // An address whose block carries a layout is the record it was laid out
    // as; a field read of it asks the registry for a record and not for a
    // buffer of bytes.
    const uint32_t kind = header->descriptor != NULL ? BLAZE_HANDLE_RECORD : BLAZE_HANDLE_BUFFER;
    BlazeValue handle = blaze_registry_register(kind, pointer, header->length, BLAZE_ENTRY_EXTERNAL);
    blaze_pointer_remember(pointer, blaze_value_index(&handle));
    blaze_rt_registry[blaze_value_index(&handle) - 1].descriptor = header->descriptor;
  }
  return blaze_dynamic_from_value(blaze_pointer_value(pointer));
}
void* blaze_pointer_of_handle(double handle) {
  // The word is either a handle's payload or a raw pointer a body carried as
  // a double. The payload is inspected directly, because a handle is a bit
  // pattern rather than the number its bits make. A body that carried a
  // pointer as the number its address is, as (double)(uintptr_t)p does, is
  // the address that number names: reading its bits instead answered the
  // pointer's IEEE-754 exponent, and a field read through it faulted. Only a
  // user-space, aligned address is a block, so a number that is not one keeps
  // the old bit-pattern answer.
  BlazeValue value = blaze_dyn_tagged(handle);
  blaze_rt_entry* entry = blaze_registry_entry_of_payload(value.payload);
  if (entry != NULL) return entry->pointer;
  const uintptr_t numeric = (uintptr_t)handle;
  if (numeric >= 0x100000u && numeric < ((uintptr_t)1 << 47) && (numeric & 7u) == 0) return (void*)numeric;
  uint64_t bits = 0;
  memcpy(&bits, &handle, sizeof bits);
  return (void*)(uintptr_t)bits;
}

/* A named reference read from a dynamic value. A record is the address its
   fields are read through; a dictionary is the handle its keyed reads take, and
   the handle is already the word the lowering holds. */
double blaze_rt_pointer_or_handle(double handle) {
  /* A dynamic absent read as a number is NaN (the language's Number of an
     absent value); a named pointer use of it is the null pointer, not a NaN
     number passed on to a record view or a field read. */
  if (handle != handle) return 0.0;
  const BlazeValue value = blaze_value_from_dynamic(handle);
  if (value.tag == BLAZE_VALUE_HANDLE && value.kind == BLAZE_HANDLE_RECORD) {
    void* object = blaze_pointer_of_value(&value, BLAZE_HANDLE_RECORD, "blaze_rt_pointer_or_handle");
    return (double)(uintptr_t)object;
  }
  return handle;
}

static blaze_dyn* blaze_dyn_lookup(double h) {
  uint64_t payload = 0;
  memcpy(&payload, &h, sizeof payload);
  blaze_rt_entry* entry = blaze_registry_entry_of_payload(payload);
  if (entry == NULL || entry->dynamic == 0) return NULL;
  const uint32_t kind = entry->kind;
  if (kind != BLAZE_HANDLE_NUMBER && kind != BLAZE_HANDLE_BOOLEAN && kind != BLAZE_HANDLE_NIL &&
      kind != BLAZE_HANDLE_STRING && kind != BLAZE_HANDLE_ARRAY && kind != BLAZE_HANDLE_OBJECT &&
      kind != BLAZE_HANDLE_CLOSURE && kind != BLAZE_HANDLE_BIGINT) return NULL;
  return (blaze_dyn*)entry->pointer;
}

/* The pool a dynamic value and the text it holds are written in.

   A dynamic value is a handle: the number a program passes around is the index
   of the value in the registry, and the registry only ever grows, so a value of
   this kind is asked for once and never given back. A parse of a document is
   therefore a run of allocations with no release behind any of them, and a
   small document is seventy or so of them, a few words each. The host
   allocator answers every one with a size class, a free list and a header of
   its own, and none of what it does is ever used again.

   The pool answers all of them with a cursor. A chunk is taken a page at a
   time and never handed back — the same life the registry has — and a value is
   written where the cursor is and the cursor moves past it. What is left of
   the ask is the memory the value had to have.

   The text a value holds comes out of the same cursor, because a text is
   written once and read for as long as the program runs, and the pool's
   alignment is not worth a second mechanism for it. The first text of a chunk
   The pool is per thread for the reason the slab is: a turn of a parallel loop
   that builds values of its own must not share a cursor with the turn beside
   it. That the registry itself is one list every thread appends to is a
   separate matter, and one this pool does not make worse. There is no guard at
   the start of a chunk: a length lives in the registry entry, so no reader ever
   looks at bytes before a pointer. */
#define BLAZE_RT_DYN_POOL_BYTES (64u * 1024u)

static _Thread_local char* blaze_rt_dyn_pool_at = NULL;
static _Thread_local char* blaze_rt_dyn_pool_end = NULL;

static void* blaze_rt_dyn_pool_take(size_t bytes, size_t alignment) {
  if (blaze_rt_dyn_pool_at != NULL) {
    const uintptr_t start = (uintptr_t)blaze_rt_dyn_pool_at;
    const uintptr_t aligned = (start + (alignment - 1)) & ~(uintptr_t)(alignment - 1);
    if ((size_t)((uintptr_t)blaze_rt_dyn_pool_end - aligned) >= bytes) {
      blaze_rt_dyn_pool_at = (char*)(aligned + bytes);
      return (void*)aligned;
    }
  }
  size_t room = BLAZE_RT_DYN_POOL_BYTES;
  if (bytes + alignment > room) room = bytes + alignment;
  /* The chunk is not cleared. Every byte a value occupies is written before it
     is read, and a value's length is in its registry entry rather than in a
     word before its address. */
  char* chunk = (char*)malloc(room);
  if (chunk == NULL) { blaze_rt_raise("out of memory"); return NULL; }
  const uintptr_t aligned = ((uintptr_t)chunk + (alignment - 1)) & ~(uintptr_t)(alignment - 1);
  blaze_rt_dyn_pool_at = (char*)(aligned + bytes);
  blaze_rt_dyn_pool_end = chunk + room;
  return (void*)aligned;
}

/* A dynamic value with no field set. Every field is written, so the chunk it
   came out of did not have to be cleared for it. */
static blaze_dyn* blaze_dyn_new(blaze_dyn_kind k) {
  blaze_dyn* d = (blaze_dyn*)blaze_rt_dyn_pool_take(sizeof(blaze_dyn), sizeof(double));
  d->kind = k;
  d->number = 0.0;
  d->text = NULL;
  d->items = NULL;
  d->count = 0;
  d->capacity = 0;
  return d;
}

/* Text the pool holds a copy of, which is what a dynamic value's text is when
   the value outlives the bytes it was written from. */
static char* blaze_dyn_text(const char* text, size_t length) {
  char* copy = (char*)blaze_rt_dyn_pool_take(length + 1, 1);
  if (length > 0) memcpy(copy, text, length);
  copy[length] = '\\0';
  return copy;
}

/* A text value whose text the pool already holds, which is the form a parsed
   string takes: the parser writes the bytes once and the value is the handle
   that points at them.

   The length of the text is kept in the value's count, which nothing else uses
   for a text: a value that writes its own text out then measures it by two
   loads rather than by walking it, and a walk of a document writes every text
   it holds. */
static double blaze_dyn_text_handle(char* text, size_t length) {
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_TEXT);
  d->text = text;
  d->count = length;
  return blaze_dyn_register(d);
}

double blaze_rt_box_number(double value) {
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_NUMBER);
  d->number = value;
  return blaze_dyn_register(d);
}
double blaze_rt_box_bool(int truth) {
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_BOOL);
  d->number = truth != 0 ? 1.0 : 0.0;
  return blaze_dyn_register(d);
}
double blaze_rt_box_string(const char* value) {
  // A text value that is no pointer is the absent text, not the empty text:
  // the empty text is the string the source wrote, and the type of an absent
  // value is not a string.
  if (value == NULL) return blaze_rt_box_null();
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_TEXT);
  /* The length a managed text carries is the length it holds, including the
     zero bytes in it. A literal has no header and is measured by scanning. */
  const size_t length = blaze_rt_text_length(value);
  d->text = blaze_dyn_text(value, length);
  d->count = length;
  return blaze_dyn_register(d);
}
double blaze_rt_box_null(void) {
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_NULL);
  return blaze_dyn_register(d);
}
double blaze_rt_random(void) {
  return (double)rand() / ((double)RAND_MAX + 1.0);
}
/* The milliseconds on a monotonic clock. The clock does not move backwards, so
   the difference of two readings of it is a duration and not the difference of
   two readings of a clock that was moved. The fraction is kept: a duration is
   measured in microseconds often enough that a clock that answers whole
   milliseconds answers half of them as zero. */
double blaze_rt_monotonic_ms(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0.0;
  return (double)now.tv_sec * 1000.0 + (double)now.tv_nsec / 1000000.0;
}
/* The same monotonic clock in whole nanoseconds, which is the reading a source
   that measures a duration keeps: the fraction a millisecond reading carries is
   a whole number here, so two readings a microsecond apart differ. */
int64_t blaze_rt_monotonic_ns(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
  return (int64_t)now.tv_sec * 1000000000LL + (int64_t)now.tv_nsec;
}
double blaze_rt_to_number(double value) {
  blaze_dyn* d = blaze_dyn_lookup(value);
  if (!d) return value;
  if (d->kind == BLAZE_DYN_NUMBER || d->kind == BLAZE_DYN_BOOL) return d->number;
  if (d->kind == BLAZE_DYN_NULL) return 0.0 / 0.0; /* the language's Number(undefined) */
  if (d->kind == BLAZE_DYN_TEXT && d->text) return atof(d->text);
  if (d->kind == BLAZE_DYN_BIGINT && d->text) return atof(d->text);
  return value;
}
/* Whether a dynamic word is true in a condition. A boxed truth is its own
   truth and not the handle word that carries it, a boxed number is false at
   zero and at NaN, an empty text is false, and every other value the runtime
   holds is true; the words read as numbers are asked the same way. */
double blaze_rt_truth(double word) {
  if (word == 0.0 || word != word) return 0.0;
  const BlazeValue value = blaze_value_from_dynamic(word);
  if (value.tag == BLAZE_VALUE_NUMBER) {
    const double number = blaze_value_number_of(&value);
    return number == number && number != 0.0 ? 1.0 : 0.0;
  }
  if (value.tag == BLAZE_VALUE_BOOLEAN) return value.payload ? 1.0 : 0.0;
  if (value.tag == BLAZE_VALUE_NULL) return 0.0;
  if (value.tag != BLAZE_VALUE_HANDLE) return 1.0;
  if (value.kind == BLAZE_HANDLE_NIL) return 0.0;
  if (value.kind == BLAZE_HANDLE_BOOLEAN || value.kind == BLAZE_HANDLE_NUMBER) {
    blaze_dyn* boxed = blaze_dyn_lookup(blaze_dyn_untagged(value));
    return boxed != NULL && boxed->number == boxed->number && boxed->number != 0.0 ? 1.0 : 0.0;
  }
  if (value.kind == BLAZE_HANDLE_STRING) {
    const char* text = blaze_rt_to_text(value);
    return text != NULL && text[0] != '\0' ? 1.0 : 0.0;
  }
  if (value.kind == BLAZE_HANDLE_BIGINT) {
    blaze_dyn* boxed = blaze_dyn_lookup(blaze_dyn_untagged(value));
    if (boxed == NULL || boxed->text == NULL) return 0.0;
    return strcmp(boxed->text, "0") == 0 || strcmp(boxed->text, "0n") == 0 ? 0.0 : 1.0;
  }
  return 1.0;
}
/* The name typeof answers for a value the compiler could not read the type
   of. A value the registry holds answers the kind it was registered as; a value
   it does not hold is a number, or a text where the number is the pointer the
   text sits at. A null is an object in the language, and every other kind a
   program can hold is one too. */
double blaze_rt_is_array(BlazeValue value) {
  // A typed array is a block the runtime registered as an array, and a list
  // the program built is the dynamic array of its elements. Both are arrays
  // to the language, whether or not a dynamic entry stands behind the handle.
  return blaze_value_is_handle(&value, BLAZE_HANDLE_ARRAY) ? 1.0 : 0.0;
}
const char* blaze_rt_type_of(BlazeValue value) {
  if (value.tag == BLAZE_VALUE_NUMBER) return "number";
  if (value.tag == BLAZE_VALUE_BOOLEAN) return "boolean";
  // A null is an object in the language, and the typeof question must say so
  // rather than falling through to the number the other non-handles answer.
  if (value.tag == BLAZE_VALUE_NULL) return "object";
  if (value.tag != BLAZE_VALUE_HANDLE) return "number";
  if (value.kind == BLAZE_HANDLE_STRING) return "string";
  if (value.kind == BLAZE_HANDLE_NIL) return "object";
  if (value.kind == BLAZE_HANDLE_RECORD || value.kind == BLAZE_HANDLE_DICTIONARY ||
      value.kind == BLAZE_HANDLE_ARRAY || value.kind == BLAZE_HANDLE_OBJECT) return "object";
  if (value.kind == BLAZE_HANDLE_NUMBER) return "number";
  if (value.kind == BLAZE_HANDLE_BOOLEAN) return "boolean";
  if (value.kind == BLAZE_HANDLE_BIGINT) return "bigint";
  return "number";
}
/* The text of a dynamic value that may be absent. An optional text read from a
   record or a dictionary is the empty word where the source has no value, and
   handing that word to a text parameter would turn an absence into the text
   "0". A text argument keeps the absence instead: it is the null pointer, which
   is what the callee's undefined test reads. */
const char* blaze_rt_to_text_or_absent(double handle) {
  if (handle == 0.0) return NULL;
  const BlazeValue value = blaze_value_from_dynamic(handle);
  if (value.tag == BLAZE_VALUE_NULL) return NULL;
  if (value.tag == BLAZE_VALUE_HANDLE && value.kind == BLAZE_HANDLE_NIL) return NULL;
  return blaze_rt_to_text(value);
}

/* The text a dynamic word names, where the word may also be the raw pointer a
   text literal already is. A method entry a call through an interface enters
   takes the word the field holds: a text literal crosses as its pointer and a
   dynamic value as the handle its kind names, and both are the text the method
   parameter reads. */
const char* blaze_rt_text_of_word(double word) {
  if (word == 0.0 || word != word) return NULL;
  const BlazeValue value = blaze_value_from_dynamic(word);
  if (value.tag == BLAZE_VALUE_HANDLE) {
    if (value.kind == BLAZE_HANDLE_NIL) return NULL;
    /* A boxed text carries its length beside its bytes, and the bytes are the
       pool's. A caller that measures the text, or writes it to a file, needs a
       string whose length reader answers that count; the raw pool pointer has
       no registration and would be measured to its first zero byte. */
    if (value.kind == BLAZE_HANDLE_STRING) {
      blaze_dyn* boxed = blaze_dyn_lookup(blaze_dyn_untagged(value));
      if (boxed != NULL && boxed->kind == BLAZE_DYN_TEXT && boxed->text != NULL) {
        return blaze_rt_string_new((const unsigned char*)boxed->text, boxed->count);
      }
    }
    return blaze_rt_to_text(value);
  }
  return (const char*)(uintptr_t)word;
}

/* The text a value is written as by the source's String and interpolation: an
   absent word is undefined, a null value is null, and every other value is the
   text it prints as. Unlike text_of_word this keeps the absence as words
   instead of a null pointer, because a rendered value is always there. */
const char* blaze_rt_string_of_word(double word) {
  if (word == 0.0) return "undefined";
  if (word != word) return "NaN";
  const BlazeValue value = blaze_value_from_dynamic(word);
  if (value.tag == BLAZE_VALUE_NULL) return "null";
  if (value.tag == BLAZE_VALUE_HANDLE) {
    if (value.kind == BLAZE_HANDLE_NIL) return "null";
    if (value.kind == BLAZE_HANDLE_STRING) {
      blaze_dyn* boxed = blaze_dyn_lookup(blaze_dyn_untagged(value));
      if (boxed != NULL && boxed->kind == BLAZE_DYN_TEXT && boxed->text != NULL) {
        return blaze_rt_string_new((const unsigned char*)boxed->text, boxed->count);
      }
    }
    return blaze_rt_to_text(value);
  }
  return (const char*)(uintptr_t)word;
}
const char* blaze_rt_to_text(BlazeValue value) {
  if (value.tag == BLAZE_VALUE_NUMBER) {
    char* buf = (char*)blaze_rt_dyn_pool_take(64, 1);
    size_t written = blaze_rt_format_number(blaze_value_number_of(&value), (unsigned char*)buf, 64);
    buf[written] = '\\0';
    return buf;
  }
  if (value.tag == BLAZE_VALUE_BOOLEAN) return value.payload ? "true" : "false";
  if (value.tag == BLAZE_VALUE_NULL) return blaze_rt_text_style == 1 ? "None" : "null";
  if (value.tag != BLAZE_VALUE_HANDLE) return "null";
  if (value.kind == BLAZE_HANDLE_STRING) {
    blaze_rt_entry* held = blaze_registry_get(&value, BLAZE_HANDLE_STRING, "blaze_rt_to_text");
    if (held == NULL || held->pointer == NULL) return "";
    /* A string a program boxed is a dynamic value, and its text is the text
       the box holds. Every other string entry registered the pointer itself. */
    blaze_dyn* boxed = blaze_dyn_lookup(blaze_dyn_untagged(value));
    if (boxed != NULL && boxed->kind == BLAZE_DYN_TEXT && boxed->text != NULL) return boxed->text;
    return (const char*)held->pointer;
  }
  blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(value));
  if (!d) return "null";
  if (d->kind == BLAZE_DYN_NUMBER) {
    /* The number is written the way the language writes it, which is the
       shortest decimal that reads back as it. */
    char* buf = (char*)blaze_rt_dyn_pool_take(64, 1);
    size_t written = blaze_rt_format_number(d->number, (unsigned char*)buf, 64);
    buf[written] = '\\0';
    return buf;
  }
  /* A boolean and a null are written the way the language writes them, and the
     style is what says which. */
  if (d->kind == BLAZE_DYN_BOOL) {
    if (blaze_rt_text_style == 1) return d->number ? "True" : "False";
    return d->number ? "true" : "false";
  }
  if (d->kind == BLAZE_DYN_TEXT) return d->text ? d->text : "";
  if (d->kind == BLAZE_DYN_BIGINT) return d->text ? d->text : "0";
  if (d->kind == BLAZE_DYN_NULL) return blaze_rt_text_style == 1 ? "None" : "null";
  if (d->kind == BLAZE_DYN_ARRAY) {
    size_t cap = 64, len = 0;
    char* out = malloc(cap);
    out[len++] = '[';
    for (size_t i = 0; i < d->count; i++) {
      if (i) { if (len + 2 >= cap) { cap *= 2; out = realloc(out, cap); } out[len++] = ','; }
      double h = ((double*)d->items)[i];
      const char* t = blaze_rt_to_text(blaze_value_from_dynamic(h));
      blaze_dyn* id = blaze_dyn_lookup(h);
      int isText = id && id->kind == BLAZE_DYN_TEXT;
      size_t tl = strlen(t);
      size_t need = tl + (isText?2:0) + 1;
      if (len + need >= cap) { cap = cap*2 + need; out = realloc(out, cap); }
      if (isText) out[len++] = '"';
      memcpy(out + len, t, tl); len += tl;
      if (isText) out[len++] = '"';
    }
    if (len + 2 >= cap) { cap += 2; out = realloc(out, cap); }
    out[len++] = ']';
    out[len] = 0;
    return out;
  }
  if (d->kind == BLAZE_DYN_OBJECT) {
    double s = blaze_dynamic_from_value(blaze_rt_json_stringify_value(value));
    blaze_dyn* sd = blaze_dyn_lookup(s);
    return sd && sd->text ? sd->text : "{}";
  }
  return "null";
}

/* A block of elements as the dynamic array they are.

   A list a program holds is a block and the length its header measures, and a
   value the compiler could not name is one handle: handing the list to such a
   use used to answer an empty dynamic array, so asking one whether it was an
   array was true and every element the list held was gone. The elements are
   boxed one at a time here instead, so the dynamic value is the list. */
/* The inverse of the box above: a dynamic array read where a typed block is
   expected, as a generic function's return is. The elements are copied at the
   width and kind the target block states; a keep of the dynamic array would
   leave the reader indexing boxed words as the records they name. */
void* blaze_rt_unbox_sequence(double handle, size_t elementSize, int64_t kind) {
  blaze_dyn* d = blaze_dyn_lookup(handle);
  if (d == NULL || d->kind != BLAZE_DYN_ARRAY) return blaze_pointer_of_handle(handle);
  const size_t count = d->count;
  unsigned char* block = (unsigned char*)blaze_rt_array_new(count, elementSize);
  if (block == NULL && count > 0) blaze_rt_raise("out of memory");
  for (size_t at = 0; at < count; at += 1) {
    const double item = ((double*)d->items)[at];
    unsigned char* element = block + at * elementSize;
    if (kind == 4) {
      memcpy(element, &item, sizeof item);
    } else if (kind == 3) {
      void* pointer = blaze_pointer_of_handle(item);
      memcpy(element, &pointer, sizeof pointer);
    } else if (kind == 1) {
      const char* text = blaze_rt_text_of_word(item);
      memcpy(element, &text, sizeof text);
    } else if (kind == 2) {
      const unsigned char truth = blaze_rt_to_number(item) != 0.0 ? 1 : 0;
      if (elementSize == 1) element[0] = truth;
      else { double number = truth; memcpy(element, &number, sizeof number); }
    } else {
      const double number = blaze_rt_to_number(item);
      if (elementSize == 1) element[0] = number != 0.0 ? 1 : 0;
      else if (elementSize == 2) { uint16_t small = (uint16_t)number; memcpy(element, &small, sizeof small); }
      else if (elementSize == 4) { float small = (float)number; memcpy(element, &small, sizeof small); }
      else memcpy(element, &number, sizeof number);
    }
  }
  return block;
}

double blaze_rt_box_sequence(const void* block, size_t elementSize, int64_t kind) {
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_ARRAY);
  d->items = NULL;
  d->count = 0;
  d->capacity = 0;
  const size_t size = elementSize;
  const size_t count = block == NULL || size == 0 ? 0 : (size_t)(blaze_rt_header_of((void*)block)->length / size);
  if (count > 0) {
    d->items = (double*)blaze_rt_allocate_uninitialized(count * sizeof(double));
    if (d->items == NULL) blaze_rt_raise("out of memory");
    d->capacity = count;
    for (size_t at = 0; at < count; at += 1) {
      const unsigned char* element = (const unsigned char*)block + at * size;
      double boxed;
      if (kind == 4) {
        /* A word the list already holds as the dynamic value it is. */
        memcpy(&boxed, element, sizeof boxed);
      } else if (kind == 3) {
        /* A list of names is a block of their pointers: each element is the
           record it points at, boxed as the handle a dynamic list holds. */
        const void* pointer = NULL;
        memcpy(&pointer, element, sizeof pointer);
        boxed = pointer == NULL ? 0.0 : blaze_value_ref((void*)pointer);
      } else if (kind == 1) {
        const char* text = NULL;
        memcpy(&text, element, sizeof text);
        boxed = blaze_rt_box_string(text);
      } else {
        double number = 0.0;
        if (size == 8) memcpy(&number, element, sizeof number);
        else if (size == 4) { float small = 0; memcpy(&small, element, sizeof small); number = (double)small; }
        else if (size == 2) { uint16_t small = 0; memcpy(&small, element, sizeof small); number = (double)small; }
        else { number = element[0] != 0 ? 1.0 : 0.0; }
        if (kind == 2) {
          boxed = blaze_rt_box_bool(number != 0.0);
        } else {
          boxed = blaze_rt_box_number(number);
        }
      }
      ((double*)d->items)[at] = boxed;
      d->count = at + 1;
    }
  }
  return blaze_dyn_register(d);
}

BlazeValue blaze_rt_dyn_array_new(void) {
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_ARRAY);
  d->items = NULL;
  d->count = 0;
  d->capacity = 0;
  return blaze_dyn_tagged(blaze_dyn_register(d));
}
BlazeValue blaze_rt_array_push(BlazeValue array, BlazeValue value) {
  blaze_dyn* d = blaze_value_is_handle(&array, BLAZE_HANDLE_ARRAY) ? blaze_dyn_lookup(blaze_dyn_untagged(array)) : NULL;
  if (!d || d->kind != BLAZE_DYN_ARRAY) {
    d = blaze_dyn_new(BLAZE_DYN_ARRAY);
    array = blaze_dyn_tagged(blaze_dyn_register(d));
  }
  if (d->count == d->capacity) {
    d->capacity = d->capacity ? d->capacity * 2 : 8;
    d->items = realloc(d->items, d->capacity * sizeof(double));
  }
  ((double*)d->items)[d->count++] = blaze_dyn_untagged(value);
  return array;
}
BlazeValue blaze_rt_array_get(BlazeValue array, double index) {
  if (!blaze_value_is_handle(&array, BLAZE_HANDLE_ARRAY)) return blaze_value_null();
  blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(array));
  if (!d || d->kind != BLAZE_DYN_ARRAY) return blaze_value_null();
  size_t i = (size_t)index;
  if (i >= d->count) return blaze_value_null();
  return blaze_value_from_dynamic(((double*)d->items)[i]);
}
double blaze_rt_array_length(BlazeValue array) {
  if (!blaze_value_is_handle(&array, BLAZE_HANDLE_ARRAY)) return 0.0;
  blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(array));
  if (!d || d->kind != BLAZE_DYN_ARRAY) return 0.0;
  return (double)d->count;
}
void blaze_rt_array_set(BlazeValue array, double index, BlazeValue value) {
  if (!blaze_value_is_handle(&array, BLAZE_HANDLE_ARRAY)) return;
  blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(array));
  if (!d || d->kind != BLAZE_DYN_ARRAY) return;
  size_t i = (size_t)index;
  if (i >= d->count) return;
  ((double*)d->items)[i] = blaze_dyn_untagged(value);
}

/* An environment variable, read by its name. The value belongs to the
   environment and is valid for the life of the process, so it is handed back
   as the borrowed string it is. A name the environment sets nothing for is
   the empty string, which is what a program reads a configuration value
   that is not there as. */
const char* blaze_rt_env_get(const char* name) {
  if (name == NULL) return "";
  const char* value = getenv(name);
  return value == NULL ? "" : value;
}

/* POSIX path work. A path is the text the source wrote, and the three
   operations answer the managed text the language reads a path as. */

/* The path with its empty, '.' and '..' parts resolved, written into OUT,
   which holds at least strlen(PATH) + 2 bytes. Answers how many bytes it
   wrote. */
static size_t blaze_path_normalize_into(const char* path, char* out) {
  const size_t length = strlen(path);
  size_t* starts = (size_t*)malloc(sizeof(size_t) * (length + 2));
  size_t* sizes = (size_t*)malloc(sizeof(size_t) * (length + 2));
  const int absolute = length > 0 && path[0] == '/';
  size_t count = 0;
  size_t used = 0;
  if (absolute) out[used++] = '/';
  const char* at = path;
  while (*at) {
    while (*at == '/') at += 1;
    if (*at == '\\0') break;
    const char* end = at;
    while (*end != '\\0' && *end != '/') end += 1;
    const size_t part = (size_t)(end - at);
    if (part == 1 && at[0] == '.') {
      at = end;
      continue;
    }
    if (part == 2 && at[0] == '.' && at[1] == '.') {
      const int previousIsParent = count > 0 &&
        sizes[count - 1] == 2 &&
        out[starts[count - 1]] == '.' &&
        out[starts[count - 1] + 1] == '.';
      if (count > 0 && !previousIsParent) {
        used = starts[count - 1];
        if (used > (absolute ? 1 : 0)) used -= 1;
        count -= 1;
      } else if (!absolute) {
        if (used > 0) out[used++] = '/';
        starts[count] = used;
        out[used++] = '.';
        out[used++] = '.';
        sizes[count] = 2;
        count += 1;
      }
      at = end;
      continue;
    }
    if (used > (absolute ? 1 : 0)) out[used++] = '/';
    starts[count] = used;
    memcpy(out + used, at, part);
    used += part;
    sizes[count] = part;
    count += 1;
    at = end;
  }
  /* A path written with a trailing separator keeps one: normalize("a/b/")
     is "a/b/", and normalize("a/../") is "./". The root is the one path that
     is written once however many separators reach it. */
  const int trailing = length > 0 && path[length - 1] == '/';
  if (count == 0) {
    if (absolute) {
      used = 1;
      out[0] = '/';
    } else {
      used = 0;
      out[used++] = '.';
      if (trailing) out[used++] = '/';
    }
  } else if (trailing) {
    out[used++] = '/';
  }
  out[used] = '\\0';
  free(starts);
  free(sizes);
  return used;
}

const char* blaze_rt_path_normalize(const char* path) {
  if (path == NULL) path = "";
  const size_t length = strlen(path);
  char* out = (char*)malloc(length + 2);
  const size_t used = blaze_path_normalize_into(path, out);
  const char* answer = blaze_rt_string_new((const unsigned char*)out, used);
  free(out);
  return answer;
}

const char* blaze_rt_path_dirname(const char* path) {
  if (path == NULL || path[0] == '\\0') return blaze_rt_string_new((const unsigned char*)".", 1);
  const int hasRoot = path[0] == '/';
  const int length = (int)strlen(path);
  /* The last separator that is followed by a part, as the language finds it:
     a run of trailing separators names no part of its own, and "a//b" keeps
     the separator before "b" in the directory it answers. */
  int end = -1;
  int matchedSlash = 1;
  for (int at = length - 1; at >= 1; at -= 1) {
    if (path[at] == '/') {
      if (!matchedSlash) {
        end = at;
        break;
      }
    } else {
      matchedSlash = 0;
    }
  }
  if (end == -1) {
    return hasRoot
      ? blaze_rt_string_new((const unsigned char*)"/", 1)
      : blaze_rt_string_new((const unsigned char*)".", 1);
  }
  /* Two root separators are kept, which the language writes as the directory
     of a path directly under a double root: dirname("//a") is "//". */
  if (hasRoot && end == 1) return blaze_rt_string_new((const unsigned char*)"//", 2);
  return blaze_rt_string_new((const unsigned char*)path, (size_t)end);
}

const char* blaze_rt_path_join(const char* left, const char* right) {
  if (left == NULL) left = "";
  if (right == NULL) right = "";
  const size_t leftLength = strlen(left);
  const size_t rightLength = strlen(right);
  char* combined = (char*)malloc(leftLength + rightLength + 2);
  size_t used = 0;
  if (leftLength > 0) {
    memcpy(combined, left, leftLength);
    used = leftLength;
  }
  if (rightLength > 0) {
    if (used > 0) combined[used++] = '/';
    memcpy(combined + used, right, rightLength);
    used += rightLength;
  }
  combined[used] = '\\0';
  char* out = (char*)malloc(used + 2);
  const size_t written = blaze_path_normalize_into(combined, out);
  const char* answer = blaze_rt_string_new((const unsigned char*)out, written);
  free(combined);
  free(out);
  return answer;
}

void blaze_error_set(const char* message);

double blaze_rt_file_read(const char* path, const char* mode) {
  FILE* f = fopen(path, "rb");
  if (!f) {
    /* A missing or unreadable file is a pending failure a catch arm reads,
       carrying the Node-shaped code and path, rather than an exit from here. */
    const int code = errno == 0 ? ENOENT : errno;
    const char* name = code == ENOENT ? "ENOENT" : code == EACCES ? "EACCES" : code == EISDIR ? "EISDIR" : "EIO";
    char message[4096];
    snprintf(message, sizeof message, "%s: %s, open '%s'", name, strerror(code), path == NULL ? "" : path);
    blaze_error_set(blaze_rt_string_new((const unsigned char*)message, strlen(message)));
    return blaze_rt_box_string(blaze_rt_string_new((const unsigned char*)"", 0));
  }
  /* A file that cannot be sought — a pipe, a terminal — has no length to ask
     for, and ftell answers -1 for it. Reading it as if it had a length read
     the whole stream into a block of no bytes at all, so the file is read in
     pieces instead and the pieces are put beside one another. The answer for a
     file that can be sought is the same. */
  size_t cap = 4096, len = 0;
  char* buf = (char*)malloc(cap);
  if (!buf) { fclose(f); blaze_rt_raise("out of memory"); return 0.0; }
  for (;;) {
    if (len == cap) {
      size_t grown_cap = cap * 2;
      char* grown = (char*)realloc(buf, grown_cap);
      if (!grown) { free(buf); fclose(f); blaze_rt_raise("out of memory"); return 0.0; }
      buf = grown;
      cap = grown_cap;
    }
    size_t got = fread(buf + len, 1, cap - len, f);
    len += got;
    if (got == 0) break;
    if (feof(f)) break;
  }
  fclose(f);
  const char* answer = blaze_rt_string_new((const unsigned char*)buf, len);
  free(buf);
  if (answer == NULL) { blaze_rt_raise("out of memory"); return 0.0; }
  return blaze_rt_box_string(answer);
}

/* The file services the compiler's own host adapter asks for.

   Every entry answers a value and raises nothing: a path that is not there is
   the answer a question about it has, and a write that fails is the zero the
   caller branches on. A path is the bytes the host takes, and a name a listing
   answers is a managed text, so it outlives the directory stream it came from.
   */
double blaze_rt_file_write(const char* path, const char* text, double append) {
  if (path == NULL) return 0.0;
  FILE* f = fopen(path, append != 0.0 ? "ab" : "wb");
  if (f == NULL) return 0.0;
  size_t len = text == NULL ? 0 : blaze_rt_text_length(text);
  size_t wrote = len == 0 ? 0 : fwrite(text, 1, len, f);
  int closed = fclose(f);
  return (wrote == len && closed == 0) ? 1.0 : 0.0;
}

double blaze_rt_file_exists(const char* path) {
  struct stat info;
  if (path == NULL) return 0.0;
  return stat(path, &info) == 0 ? 1.0 : 0.0;
}

double blaze_rt_file_size(const char* path) {
  struct stat info;
  if (path == NULL || stat(path, &info) != 0) return -1.0;
  return (double)info.st_size;
}

double blaze_rt_file_kind(const char* path) {
  struct stat info;
  if (path == NULL || stat(path, &info) != 0) return 0.0;
  if (S_ISREG(info.st_mode)) return 1.0;
  if (S_ISDIR(info.st_mode)) return 2.0;
  return 3.0;
}

/* One directory made, and the answer is whether it is one: a directory that is
   already there is the directory the caller asked for, which is what makes a
   recursive make idempotent. */
static int blaze_rt_dir_make_one(const char* path) {
  if (mkdir(path, 0777) == 0) return 1;
  struct stat info;
  return stat(path, &info) == 0 && S_ISDIR(info.st_mode) ? 1 : 0;
}

double blaze_rt_dir_make(const char* path, double parents) {
  if (path == NULL || path[0] == '\\0') return 0.0;
  if (parents == 0.0) return blaze_rt_dir_make_one(path) ? 1.0 : 0.0;
  /* The parents are made left to right, and the path is put back after each
     one: every separator but the first is a point a parent ends at. */
  size_t len = strlen(path);
  char* copy = (char*)malloc(len + 1);
  if (copy == NULL) return 0.0;
  memcpy(copy, path, len + 1);
  int made = 1;
  for (size_t at = 1; at < len; at += 1) {
    if (copy[at] != '/') continue;
    copy[at] = '\\0';
    made = blaze_rt_dir_make_one(copy);
    copy[at] = '/';
    if (!made) break;
  }
  if (made) made = blaze_rt_dir_make_one(copy);
  free(copy);
  return made ? 1.0 : 0.0;
}

static int blaze_remove_tree(const char* path);

double blaze_rt_file_remove(const char* path, double recursive) {
  if (path == NULL) return 0.0;
  if (recursive == 0.0) return remove(path) == 0 ? 1.0 : 0.0;
  /* The one recursive walk is blaze_remove_tree, which asks lstat, so a link
     is removed as the link it is and the two remove services cannot drift. */
  struct stat info;
  if (lstat(path, &info) != 0) return 0.0;
  return blaze_remove_tree(path) ? 1.0 : 0.0;
}

double blaze_rt_file_rename(const char* from, const char* to) {
  if (from == NULL || to == NULL) return 0.0;
  return rename(from, to) == 0 ? 1.0 : 0.0;
}

double blaze_rt_file_copy(const char* from, const char* to) {
  if (from == NULL || to == NULL) return 0.0;
  FILE* in = fopen(from, "rb");
  if (in == NULL) return 0.0;
  FILE* out = fopen(to, "wb");
  if (out == NULL) { fclose(in); return 0.0; }
  char buffer[16384];
  int ok = 1;
  size_t got;
  while ((got = fread(buffer, 1, sizeof buffer, in)) > 0) {
    if (fwrite(buffer, 1, got, out) != got) { ok = 0; break; }
  }
  if (ferror(in)) ok = 0;
  if (fclose(out) != 0) ok = 0;
  fclose(in);
  return ok ? 1.0 : 0.0;
}

/* One entry of a directory, counted the way the listing counts: the two names
   every directory answers with are not entries of it. */
static int blaze_rt_dir_entry_at(const char* path, double index, char* name, size_t room, int* isdir) {
  if (path == NULL || index < 0) return 0;
  DIR* dir = opendir(path);
  if (dir == NULL) return 0;
  long wanted = (long)index;
  long at = 0;
  struct dirent* entry;
  int found = 0;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    if (at == wanted) {
      if (name != NULL && room > 0) {
        strncpy(name, entry->d_name, room - 1);
        name[room - 1] = '\\0';
      }
      if (isdir != NULL) {
        size_t need = strlen(path) + strlen(entry->d_name) + 2;
        char* child = (char*)malloc(need);
        if (child != NULL) {
          snprintf(child, need, "%s/%s", path, entry->d_name);
          struct stat info;
          *isdir = stat(child, &info) == 0 && S_ISDIR(info.st_mode) ? 1 : 0;
          free(child);
        } else {
          *isdir = 0;
        }
      }
      found = 1;
      break;
    }
    at += 1;
  }
  closedir(dir);
  return found;
}

double blaze_rt_dir_count(const char* path) {
  if (path == NULL) return -1.0;
  DIR* dir = opendir(path);
  if (dir == NULL) return -1.0;
  double count = 0;
  struct dirent* entry;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    count += 1;
  }
  closedir(dir);
  return count;
}

const char* blaze_rt_dir_name(const char* path, double index) {
  char name[4096];
  if (!blaze_rt_dir_entry_at(path, index, name, sizeof name, NULL)) {
    return blaze_rt_string_new((const unsigned char*)"", 0);
  }
  return blaze_rt_string_new((const unsigned char*)name, strlen(name));
}

double blaze_rt_dir_is_dir(const char* path, double index) {
  int isdir = 0;
  blaze_rt_dir_entry_at(path, index, NULL, 0, &isdir);
  return isdir ? 1.0 : 0.0;
}

const char* blaze_rt_current_dir(void) {
  char buffer[4096];
  if (getcwd(buffer, sizeof buffer) == NULL) return blaze_rt_string_new((const unsigned char*)".", 1);
  return blaze_rt_string_new((const unsigned char*)buffer, strlen(buffer));
}

const char* blaze_rt_temp_dir(void) {
  const char* name = getenv("TMPDIR");
  if (name == NULL || name[0] == '\\0') name = getenv("TEMP");
  if (name == NULL || name[0] == '\\0') name = "/tmp";
  return blaze_rt_string_new((const unsigned char*)name, strlen(name));
}

double blaze_rt_process_id(void) {
  return (double)getpid();
}

const char* blaze_rt_host_platform(void) {
#if defined(__linux__)
  return "linux";
#elif defined(__APPLE__)
  return "darwin";
#elif defined(__QNXNTO__)
  return "qnx";
#elif defined(_WIN32)
  return "win32";
#else
  return "unknown";
#endif
}

const char* blaze_rt_host_arch(void) {
#if defined(__x86_64__) || defined(_M_X64)
  return "x64";
#elif defined(__aarch64__)
  return "arm64";
#elif defined(__i386__)
  return "ia32";
#else
  return "unknown";
#endif
}

const char* blaze_rt_random_uuid(void) {
  unsigned char bytes[16];
  for (int at = 0; at < 16; at += 1) bytes[at] = (unsigned char)(rand() & 0xff);
  bytes[6] = (unsigned char)((bytes[6] & 0x0f) | 0x40);
  bytes[8] = (unsigned char)((bytes[8] & 0x3f) | 0x80);
  static const char nibbles[] = "0123456789abcdef";
  unsigned char text[37];
  int at = 0;
  for (int byte = 0; byte < 16; byte += 1) {
    if (byte == 4 || byte == 6 || byte == 8 || byte == 10) text[at++] = '-';
    text[at++] = (unsigned char)nibbles[bytes[byte] >> 4];
    text[at++] = (unsigned char)nibbles[bytes[byte] & 15];
  }
  text[36] = 0;
  return blaze_rt_string_new(text, 36);
}

/* A path's bytes and its name written out to the disk.

   A write renamed into place before its bytes are there leaves a name with
   nothing behind it, so the store syncs the temporary file and the directory it
   is renamed in. A directory is opened the way a file is and synced the same
   way, which is what makes the rename durable. */
double blaze_rt_file_sync(const char* path) {
  if (path == NULL) return 0.0;
  int fd = open(path, O_RDONLY);
  if (fd < 0) return 0.0;
  int synced = fsync(fd) == 0 ? 1 : 0;
  close(fd);
  return synced ? 1.0 : 0.0;
}

/* A wait of a number of milliseconds, which a program asks for when a retry or
   a poll has to give the host time. */
double blaze_rt_sleep_ms(double milliseconds) {
  if (!(milliseconds > 0.0)) return 1.0;
  struct timespec wait;
  wait.tv_sec = (time_t)(milliseconds / 1000.0);
  wait.tv_nsec = (long)((milliseconds - (double)wait.tv_sec * 1000.0) * 1000000.0);
  if (wait.tv_nsec < 0) wait.tv_nsec = 0;
  if (wait.tv_nsec > 999999999L) wait.tv_nsec = 999999999L;
  while (nanosleep(&wait, &wait) != 0 && errno == EINTR) {
  }
  return 1.0;
}

/* A program started and waited for.

   The command the adapter builds is the arguments, the directory, the
   environment it overrides, the text it reads on standard input and the two
   streams it wrote. The runtime starts it with fork and execve, reads both of
   its streams while it runs, and enforces the deadline with a signal; the
   answers are the ones the C library gives, so a program that never started
   answers the errno of the failed start and one a signal ended answers the
   signal. A command is released when the caller is done with it, and the
   strings it wrote live until then. */
/* The environment the process was started with, which a command copies and
   overrides: the C library keeps it, and the ABI takes no environment of its
   own. */
extern char** environ;

typedef struct blaze_command {
  char** args;
  size_t argc, argcap;
  char* cwd;
  char** env_names;
  char** env_values;
  size_t envc, envcap;
  char* input;
  size_t input_length;
  char* out;
  size_t out_len, out_cap;
  char* err;
  size_t err_len, err_cap;
  int status, signo, errnum, timed_out;
  size_t max_output;
  int output_overflow;
} blaze_command;

static blaze_command** blaze_commands = NULL;
static size_t blaze_command_count = 0;
static size_t blaze_command_capacity = 0;

static blaze_command* blaze_command_of(double handle) {
  int at = (int)handle;
  if (at <= 0 || (size_t)at > blaze_command_count) return NULL;
  return blaze_commands[at - 1];
}

static void blaze_command_push(char*** list, size_t* count, size_t* cap, const char* value) {
  if (*count + 1 >= *cap) {
    *cap = *cap == 0 ? 8 : *cap * 2;
    *list = (char**)realloc(*list, *cap * sizeof(char*));
    if (*list == NULL) blaze_rt_raise("out of memory");
  }
  (*list)[(*count)++] = value == NULL ? NULL : strdup(value);
  (*list)[*count] = NULL;
}

static void blaze_command_append(blaze_command* command, char** buffer, size_t* len, size_t* cap, const char* bytes, size_t count) {
  /* A child that writes without bound is a compiler that runs out of memory
     where Node stops the child at its maxBuffer. The cap counts both streams
     together, as the host's buffer does. */
  if (command->max_output > 0 && command->out_len + command->err_len + count > command->max_output) {
    command->output_overflow = 1;
    return;
  }
  if (*len + count + 1 > *cap) {
    size_t want = *len + count + 1;
    size_t grown = *cap == 0 ? 256 : *cap;
    while (grown < want) grown *= 2;
    *buffer = (char*)realloc(*buffer, grown);
    if (*buffer == NULL) blaze_rt_raise("out of memory");
    *cap = grown;
  }
  memcpy(*buffer + *len, bytes, count);
  *len += count;
  (*buffer)[*len] = '\\0';
}

/* The file a command names, searched for in PATH where it is a bare name: the
   child calls execve, which takes no search of its own. */
static int blaze_command_resolve(const char* name, char* out, size_t room) {
  if (name == NULL || name[0] == '\\0') { errno = ENOENT; return 0; }
  if (strchr(name, '/') != NULL) {
    snprintf(out, room, "%s", name);
    return access(out, X_OK) == 0;
  }
  const char* path = getenv("PATH");
  if (path == NULL) path = "/usr/local/bin:/usr/bin:/bin";
  const char* at = path;
  int seen_eacces = 0;
  for (;;) {
    const char* colon = strchr(at, ':');
    size_t len = colon == NULL ? strlen(at) : (size_t)(colon - at);
    if (len == 0) snprintf(out, room, "./%s", name);
    else snprintf(out, room, "%.*s/%s", (int)len, at, name);
    if (access(out, X_OK) == 0) return 1;
    if (errno == EACCES) seen_eacces = 1;
    if (colon == NULL) break;
    at = colon + 1;
  }
  if (seen_eacces) errno = EACCES;
  else if (errno == 0) errno = ENOENT;
  return 0;
}

static char** blaze_command_environment(blaze_command* command, size_t* total) {
  size_t count = 0;
  for (char** at = environ; *at != NULL; at += 1) count += 1;
  char** list = (char**)calloc(count + command->envc + 1, sizeof(char*));
  if (list == NULL) blaze_rt_raise("out of memory");
  size_t used = 0;
  for (size_t at = 0; at < count; at += 1) {
    const char* entry = environ[at];
    const char* equals = strchr(entry, '=');
    size_t name_len = equals == NULL ? strlen(entry) : (size_t)(equals - entry);
    int overridden = 0;
    for (size_t env = 0; env < command->envc; env += 1) {
      if (strlen(command->env_names[env]) == name_len && strncmp(command->env_names[env], entry, name_len) == 0) {
        overridden = 1;
        break;
      }
    }
    if (!overridden) list[used++] = strdup(entry);
  }
  for (size_t env = 0; env < command->envc; env += 1) {
    size_t need = strlen(command->env_names[env]) + strlen(command->env_values[env]) + 2;
    char* entry = (char*)malloc(need);
    if (entry == NULL) blaze_rt_raise("out of memory");
    snprintf(entry, need, "%s=%s", command->env_names[env], command->env_values[env]);
    list[used++] = entry;
  }
  list[used] = NULL;
  if (total != NULL) *total = used;
  return list;
}

double blaze_rt_command_new(void) {
  blaze_command* command = (blaze_command*)calloc(1, sizeof(blaze_command));
  if (command == NULL) blaze_rt_raise("out of memory");
  if (blaze_command_count == blaze_command_capacity) {
    blaze_command_capacity = blaze_command_capacity == 0 ? 8 : blaze_command_capacity * 2;
    blaze_commands = (blaze_command**)realloc(blaze_commands, blaze_command_capacity * sizeof(blaze_command*));
    if (blaze_commands == NULL) blaze_rt_raise("out of memory");
  }
  blaze_commands[blaze_command_count] = command;
  blaze_command_count += 1;
  return (double)blaze_command_count;
}

double blaze_rt_command_arg(double handle, const char* text) {
  blaze_command* command = blaze_command_of(handle);
  if (command != NULL) blaze_command_push(&command->args, &command->argc, &command->argcap, text);
  return handle;
}

double blaze_rt_command_cwd(double handle, const char* text) {
  blaze_command* command = blaze_command_of(handle);
  if (command != NULL) {
    free(command->cwd);
    command->cwd = text == NULL ? NULL : strdup(text);
  }
  return handle;
}

double blaze_rt_command_env(double handle, const char* name, const char* value) {
  blaze_command* command = blaze_command_of(handle);
  if (command == NULL || name == NULL || value == NULL) return handle;
  if (command->envc + 1 >= command->envcap) {
    command->envcap = command->envcap == 0 ? 8 : command->envcap * 2;
    command->env_names = (char**)realloc(command->env_names, command->envcap * sizeof(char*));
    command->env_values = (char**)realloc(command->env_values, command->envcap * sizeof(char*));
    if (command->env_names == NULL || command->env_values == NULL) blaze_rt_raise("out of memory");
  }
  command->env_names[command->envc] = strdup(name);
  command->env_values[command->envc] = strdup(value);
  command->envc += 1;
  return handle;
}

double blaze_rt_command_input(double handle, const char* text) {
  blaze_command* command = blaze_command_of(handle);
  if (command != NULL) {
    free(command->input);
    command->input = NULL;
    command->input_length = 0;
    if (text != NULL) {
      /* The input is a text with a length, and a zero byte in it is data a
         child may read, as it is in a file write. */
      const size_t length = blaze_rt_text_length(text);
      char* copy = (char*)malloc(length + 1);
      if (copy == NULL) blaze_rt_raise("out of memory");
      if (length > 0) memcpy(copy, text, length);
      copy[length] = '\\0';
      command->input = copy;
      command->input_length = length;
    }
  }
  return handle;
}

double blaze_rt_command_max_output(double handle, double bytes) {
  blaze_command* command = blaze_command_of(handle);
  if (command != NULL) command->max_output = bytes > 0.0 ? (size_t)bytes : 0;
  return handle;
}

double blaze_rt_command_run(double handle, double timeout_ms) {
  blaze_command* command = blaze_command_of(handle);
  if (command == NULL) return -1.0;
  command->out_len = 0;
  command->err_len = 0;
  command->timed_out = 0;
  command->signo = 0;
  command->errnum = 0;
  command->status = 0;
  if (command->argc == 0) { command->status = -1; command->errnum = EINVAL; return -1.0; }
  char path[4096];
  errno = 0;
  if (!blaze_command_resolve(command->args[0], path, sizeof path)) {
    command->status = -1;
    command->errnum = errno != 0 ? errno : ENOENT;
    return -1.0;
  }
  size_t environment_count = 0;
  char** environment = blaze_command_environment(command, &environment_count);
  int out_pipe[2] = {-1, -1}, err_pipe[2] = {-1, -1}, in_pipe[2] = {-1, -1}, exec_pipe[2] = {-1, -1};
  if (pipe(out_pipe) != 0 || pipe(err_pipe) != 0 || pipe(exec_pipe) != 0) {
    command->status = -1;
    command->errnum = errno;
    for (size_t at = 0; at < environment_count; at += 1) free(environment[at]);
    free(environment);
    return -1.0;
  }
  int wants_input = command->input != NULL;
  if (wants_input && pipe(in_pipe) != 0) {
    command->status = -1;
    command->errnum = errno;
    for (size_t at = 0; at < environment_count; at += 1) free(environment[at]);
    free(environment);
    return -1.0;
  }
  fcntl(exec_pipe[1], F_SETFD, FD_CLOEXEC);
  /* The deadline covers the fork, the exec handshake and the drain alike, so
     its start is taken before the child is made. */
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  const long long started_ns = (long long)now.tv_sec * 1000000000LL + now.tv_nsec;
  pid_t child = fork();
  if (child < 0) {
    command->status = -1;
    command->errnum = errno;
    for (size_t at = 0; at < environment_count; at += 1) free(environment[at]);
    free(environment);
    return -1.0;
  }
  if (child == 0) {
    dup2(out_pipe[1], STDOUT_FILENO);
    dup2(err_pipe[1], STDERR_FILENO);
    if (wants_input) dup2(in_pipe[0], STDIN_FILENO);
    else {
      int none = open("/dev/null", O_RDONLY);
      if (none >= 0) dup2(none, STDIN_FILENO);
    }
    close(out_pipe[0]); close(out_pipe[1]);
    close(err_pipe[0]); close(err_pipe[1]);
    if (wants_input) { close(in_pipe[0]); close(in_pipe[1]); }
    if (command->cwd != NULL && chdir(command->cwd) != 0) {
      int code = errno;
      if (write(exec_pipe[1], &code, sizeof code) < 0) { }
      _exit(127);
    }
    execve(path, command->args, environment);
    int code = errno;
    if (write(exec_pipe[1], &code, sizeof code) < 0) { }
    _exit(127);
  }
  close(out_pipe[1]); close(err_pipe[1]); close(exec_pipe[1]);
  if (wants_input) close(in_pipe[0]);
  size_t input_written = 0;
  const size_t input_length = wants_input ? command->input_length : 0;
  /* A child that exits before it reads its input closes the pipe, and a write
     to it raises SIGPIPE, which would end the compiler where the source asked
     for a child that failed. The write is part of the poll loop below: a child
     that fills its output pipe before reading its input would otherwise block
     the parent's write while the parent blocks reading the output. The input
     end is non-blocking and each turn writes a bounded chunk, beside the
     reads and the exec handshake, so neither side waits for the other. */
  void (*previous_pipe)(int) = signal(SIGPIPE, SIG_IGN);
  int exec_errno = 0;
  int exec_failed = 0;
  int exec_fd = exec_pipe[0];
  int exec_flags = fcntl(exec_fd, F_GETFL, 0);
  if (exec_flags >= 0) fcntl(exec_fd, F_SETFL, exec_flags | O_NONBLOCK);
  int input_fd = wants_input ? in_pipe[1] : -1;
  if (input_fd >= 0) {
    int input_flags = fcntl(input_fd, F_GETFL, 0);
    if (input_flags >= 0) fcntl(input_fd, F_SETFL, input_flags | O_NONBLOCK);
  }
  if (wants_input && input_length == 0) { close(input_fd); input_fd = -1; }
  struct pollfd fds[4];
  fds[0].fd = out_pipe[0]; fds[0].events = POLLIN; fds[0].revents = 0;
  fds[1].fd = err_pipe[0]; fds[1].events = POLLIN; fds[1].revents = 0;
  fds[2].fd = -1; fds[2].events = POLLOUT; fds[2].revents = 0;
  fds[3].fd = exec_fd; fds[3].events = POLLIN; fds[3].revents = 0;
  int open_count = 2;
  int expired = 0;
  while ((open_count > 0 || exec_fd >= 0) && !expired && !command->output_overflow) {
    fds[2].fd = input_fd;
    fds[2].events = POLLOUT;
    fds[2].revents = 0;
    fds[3].fd = exec_fd;
    fds[3].events = POLLIN;
    fds[3].revents = 0;
    int wait_ms = -1;
    if (timeout_ms > 0.0) {
      clock_gettime(CLOCK_MONOTONIC, &now);
      long long elapsed = ((long long)now.tv_sec * 1000000000LL + now.tv_nsec) - started_ns;
      long long remaining_ms = (long long)timeout_ms - elapsed / 1000000LL;
      if (remaining_ms <= 0) { expired = 1; break; }
      wait_ms = (int)(remaining_ms > 1000 ? 1000 : remaining_ms);
    }
    int ready = poll(fds, 4, wait_ms);
    if (ready < 0) {
      if (errno == EINTR) continue;
      break;
    }
    for (int at = 0; at < 4; at += 1) {
      if (fds[at].fd < 0) continue;
      if (at == 3) {
        if ((fds[at].revents & (POLLIN | POLLHUP | POLLERR)) == 0) continue;
        int code = 0;
        ssize_t got_exec = read(exec_fd, &code, sizeof code);
        if (got_exec > 0) {
          exec_errno = code;
          exec_failed = 1;
          close(exec_fd);
          exec_fd = -1;
        } else if (got_exec == 0 || (errno != EINTR && errno != EAGAIN)) {
          close(exec_fd);
          exec_fd = -1;
        }
        continue;
      }
      if (at == 2) {
        if ((fds[at].revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) {
          close(fds[at].fd);
          input_fd = -1;
          continue;
        }
        if ((fds[at].revents & POLLOUT) != 0 && input_written < input_length) {
          const size_t remaining = input_length - input_written;
          const size_t chunk = remaining > 16384 ? 16384 : remaining;
          ssize_t put = write(fds[at].fd, command->input + input_written, chunk);
          if (put > 0) input_written += (size_t)put;
          else if (put < 0 && errno != EINTR && errno != EAGAIN) {
            close(fds[at].fd);
            input_fd = -1;
          }
        }
        if (input_fd >= 0 && input_written >= input_length) {
          close(input_fd);
          input_fd = -1;
        }
        continue;
      }
      if ((fds[at].revents & (POLLIN | POLLHUP | POLLERR)) == 0) continue;
      char buffer[8192];
      ssize_t got = read(fds[at].fd, buffer, sizeof buffer);
      if (got > 0) {
        if (at == 0) blaze_command_append(command, &command->out, &command->out_len, &command->out_cap, buffer, (size_t)got);
        else blaze_command_append(command, &command->err, &command->err_len, &command->err_cap, buffer, (size_t)got);
        if (command->output_overflow) {
          kill(child, SIGKILL);
          open_count = 0;
          break;
        }
      } else if (got == 0) {
        close(fds[at].fd);
        fds[at].fd = -1;
        open_count -= 1;
      } else if (errno != EINTR && errno != EAGAIN) {
        close(fds[at].fd);
        fds[at].fd = -1;
        open_count -= 1;
      }
    }
  }
  if (fds[0].fd >= 0) close(fds[0].fd);
  if (fds[1].fd >= 0) close(fds[1].fd);
  if (input_fd >= 0) close(input_fd);
  if (exec_fd >= 0) close(exec_fd);
  signal(SIGPIPE, previous_pipe);
  if (expired) {
    command->timed_out = 1;
    kill(child, SIGKILL);
  }
  int state = 0;
  while (waitpid(child, &state, 0) < 0 && errno == EINTR) { }
  if (exec_failed) {
    command->status = -1;
    command->errnum = exec_errno;
  } else if (command->output_overflow) {
    command->status = -1;
    command->errnum = ENOBUFS;
  } else if (WIFEXITED(state)) {
    command->status = WEXITSTATUS(state);
  } else if (WIFSIGNALED(state)) {
    command->status = -3;
    command->signo = WTERMSIG(state);
  }
  for (size_t at = 0; at < environment_count; at += 1) free(environment[at]);
  free(environment);
  return (double)command->status;
}

double blaze_rt_command_signal(double handle) {
  blaze_command* command = blaze_command_of(handle);
  return command == NULL ? 0.0 : (double)command->signo;
}

double blaze_rt_command_errno(double handle) {
  blaze_command* command = blaze_command_of(handle);
  return command == NULL ? 0.0 : (double)command->errnum;
}

double blaze_rt_command_timed_out(double handle) {
  blaze_command* command = blaze_command_of(handle);
  return command == NULL ? 0.0 : (command->timed_out ? 1.0 : 0.0);
}

const char* blaze_rt_command_stdout(double handle) {
  blaze_command* command = blaze_command_of(handle);
  return command == NULL || command->out == NULL ? "" : command->out;
}

const char* blaze_rt_command_stderr(double handle) {
  blaze_command* command = blaze_command_of(handle);
  return command == NULL || command->err == NULL ? "" : command->err;
}

void blaze_rt_command_free(double handle) {
  blaze_command* command = blaze_command_of(handle);
  if (command == NULL) return;
  for (size_t at = 0; at < command->argc; at += 1) free(command->args[at]);
  free(command->args);
  for (size_t at = 0; at < command->envc; at += 1) {
    free(command->env_names[at]);
    free(command->env_values[at]);
  }
  free(command->env_names);
  free(command->env_values);
  free(command->cwd);
  free(command->input);
  free(command->out);
  free(command->err);
  free(command);
  blaze_commands[(int)handle - 1] = NULL;
}

/* The environment the process was started with, as the variables it holds:
   a caller that builds a child's environment copies them by position. */
double blaze_rt_env_count(void) {
  double count = 0;
  for (char** at = environ; *at != NULL; at += 1) count += 1;
  return count;
}

const char* blaze_rt_env_at(double index) {
  int wanted = (int)index;
  if (wanted < 0) return "";
  int at = 0;
  for (char** item = environ; *item != NULL; item += 1) {
    if (at == wanted) return blaze_rt_string_new((const unsigned char*)*item, strlen(*item));
    at += 1;
  }
  return "";
}

double blaze_rt_cpu_count(void) {
  long count = sysconf(_SC_NPROCESSORS_ONLN);
  return count > 0 ? (double)count : 1.0;
}

/* The four characters a document may be spaced with, as a table: a document is
   spaced between every token it writes, so this is looked at more than any
   other byte of one. */
static const unsigned char json_space[256] = { [' '] = 1, ['\\t'] = 1, ['\\n'] = 1, ['\\r'] = 1 };

static void json_skip_ws(const char** p) {
  const unsigned char* at = (const unsigned char*)*p;
  while (json_space[*at]) at += 1;
  *p = (const char*)at;
}

/* The place a string of a document ends and whether anything in it is written
   as an escape.

   A string with no escape in it is a run of bytes a copy takes in one go, and
   that is what most strings of a document are: a key and a value are written
   as themselves rather than as \\u escapes. Finding the end first is what makes
   that one write of the length the text has, where reading a byte at a time
   grows a buffer and copies what is already in it on the way. */
static const char* json_string_end(const char* p, int* escaped) {
  int seen = 0;
  for (;;) {
    if (*p == '"') { *escaped = seen; return p; }
    if (*p == '\\0') return NULL;
    if (*p == '\\\\') {
      seen = 1;
      p += 1;
      if (*p == '\\0') return NULL;
    }
    p += 1;
  }
}

/* The value of a hex digit, or -1 where the character is not one. */
static int json_hex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

/* One code point as the bytes of UTF-8, and how many there are. */
static size_t json_utf8(char* out, unsigned int cp) {
  if (cp < 0x80) { out[0] = (char)cp; return 1; }
  if (cp < 0x800) { out[0] = (char)(0xC0 | (cp >> 6)); out[1] = (char)(0x80 | (cp & 0x3F)); return 2; }
  out[0] = (char)(0xE0 | (cp >> 12));
  out[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
  out[2] = (char)(0x80 | (cp & 0x3F));
  return 3;
}

/* A string of a document, as text the pool holds. NULL when the document is not
   one: a string that does not end, or an escape that is not one the grammar
   writes.

   The escaped form of a string is never longer than the bytes it was written
   with — six bytes of \\uXXXX are three bytes of UTF-8 at most, and every other
   escape is two bytes for one — so the room the quoted run takes is the room
   the text takes and no part of it is written twice. */
static char* json_parse_string(const char** p, size_t* length) {
  if (**p != '"') return NULL;
  const char* start = *p + 1;
  int escaped = 0;
  const char* end = json_string_end(start, &escaped);
  if (end == NULL) return NULL;
  const size_t room = (size_t)(end - start);
  char* out = (char*)blaze_rt_dyn_pool_take(room + 1, 1);
  size_t used = 0;
  if (!escaped) {
    /* A short string is copied a byte at a time rather than through the C
       library's copy, which is chosen for runs long enough to have a shape. */
    if (room < 16) { for (size_t i = 0; i < room; i += 1) out[i] = start[i]; }
    else memcpy(out, start, room);
    used = room;
  } else {
    const char* at = start;
    while (at < end) {
      if (*at != '\\\\') { out[used++] = *at; at += 1; continue; }
      at += 1;
      switch (*at) {
        case '"': out[used++] = '"'; at += 1; break;
        case '\\\\': out[used++] = '\\\\'; at += 1; break;
        case '/': out[used++] = '/'; at += 1; break;
        case 'b': out[used++] = '\\b'; at += 1; break;
        case 'f': out[used++] = '\\f'; at += 1; break;
        case 'n': out[used++] = '\\n'; at += 1; break;
        case 'r': out[used++] = '\\r'; at += 1; break;
        case 't': out[used++] = '\\t'; at += 1; break;
        case 'u': {
          at += 1;
          unsigned int cp = 0;
          for (int digit = 0; digit < 4; digit += 1) {
            const int value = json_hex(*at);
            if (value < 0) return NULL;
            cp = cp * 16 + (unsigned int)value;
            at += 1;
          }
          used += json_utf8(out + used, cp);
          break;
        }
        default: return NULL;
      }
    }
  }
  out[used] = '\\0';
  *p = end + 1;
  *length = used;
  return out;
}

/* The powers of ten a double holds exactly: 10^22 is 2^22 * 5^22, and 5^22 is
   under 2^53, so every one of these is a mantissa the hardware has. */
static const double json_pow10[23] = {
  1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
  1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
};

/* The number a token of a document stands for, and whether the token is one.

   A document's numbers are mostly whole and short, and the C library's strtod
   is asked to settle everything any C program may write: a hexadecimal form, a
   leading space, a locale whose point is not a point, an exponent past the
   range of a double. The grammar of a document writes none of those; what it
   writes is a mantissa of digits and a decimal point some places along them. A
   mantissa of sixteen digits is an integer a double holds exactly, a power of
   ten up to 10^22 is a double exactly, and one multiply or one divide by it is
   one rounding — so the answer is the double the decimal names, reached in an
   integer loop rather than in a call that reads a locale and builds a bignum.

   What falls outside that — more digits than a double holds, a point more than
   twenty two places away, an exponent past the range — is the host's to
   settle, and the host settles it. */
static int json_parse_number(const char** p, double* out) {
  const char* start = *p;
  const char* at = start;
  const int negative = *at == '-';
  if (negative) at += 1;
  unsigned long long mantissa = 0;
  int digits = 0;
  int exponent = 0;
  int overlong = 0;
  /* JSON has no leading plus and no leading zeroes. A single zero is the whole
     integer part; anything after it must be a point or an exponent. */
  if (*at == '0') {
    at += 1;
    digits = 1;
    if (*at >= '0' && *at <= '9') return 0;
  } else {
    if (*at < '1' || *at > '9') return 0;
    while (*at >= '0' && *at <= '9') {
      if (digits == 19) { overlong = 1; break; }
      mantissa = mantissa * 10ULL + (unsigned long long)(*at - '0');
      digits += 1;
      at += 1;
    }
  }
  if (*at == '.') {
    at += 1;
    if (*at < '0' || *at > '9') return 0;
    while (*at >= '0' && *at <= '9') {
      if (digits == 19) { overlong = 1; break; }
      mantissa = mantissa * 10ULL + (unsigned long long)(*at - '0');
      digits += 1;
      exponent -= 1;
      at += 1;
    }
  }
  if (digits == 0) return 0;
  int written = 0;
  if (*at == 'e' || *at == 'E') {
    at += 1;
    int sign = 1;
    if (*at == '+' || *at == '-') { if (*at == '-') sign = -1; at += 1; }
    if (*at < '0' || *at > '9') return 0;
    while (*at >= '0' && *at <= '9') {
      if (written > 999) overlong = 1;
      else written = written * 10 + (*at - '0');
      at += 1;
    }
    exponent += sign * written;
  }
  if (overlong || (unsigned long long)mantissa > 9007199254740992ULL || exponent < -22 || exponent > 22) {
    char* end = NULL;
    const double value = strtod(start, &end);
    if (end == start) return 0;
    *p = end;
    *out = value;
    return 1;
  }
  double value;
  if (mantissa == 0) value = 0.0;
  else if (exponent == 0) value = (double)mantissa;
  else if (exponent > 0) value = (double)mantissa * json_pow10[exponent];
  else value = (double)mantissa / json_pow10[-exponent];
  *p = at;
  *out = negative ? -value : value;
  return 1;
}

static int json_parse_value(const char** p, double* out);

static void json_push(blaze_dyn* array, double value) {
  if (array->count == array->capacity) {
    array->capacity = array->capacity ? array->capacity * 2 : 8;
    array->items = realloc(array->items, array->capacity * sizeof(double));
  }
  ((double*)array->items)[array->count] = value;
  array->count += 1;
}

static int json_parse_array(const char** p, double* out) {
  if (**p != '[') return 0;
  (*p)++;
  json_skip_ws(p);
  blaze_dyn* array = blaze_dyn_new(BLAZE_DYN_ARRAY);
  const double handle = blaze_dyn_register(array);
  if (**p == ']') { (*p)++; *out = handle; return 1; }
  for (;;) {
    double value;
    if (!json_parse_value(p, &value)) return 0;
    json_push(array, value);
    json_skip_ws(p);
    if (**p == ',') { (*p)++; json_skip_ws(p); continue; }
    if (**p == ']') { (*p)++; break; }
    return 0;
  }
  *out = handle;
  return 1;
}

static int json_parse_object(const char** p, double* out) {
  if (**p != '{') return 0;
  (*p)++;
  json_skip_ws(p);
  blaze_dyn* od = blaze_dyn_new(BLAZE_DYN_OBJECT);
  double oh = blaze_dyn_register(od);
  if (**p == '}') { (*p)++; *out = oh; return 1; }
  for (;;) {
    size_t key_length = 0;
    char* key = json_parse_string(p, &key_length);
    if (!key) return 0;
    json_skip_ws(p);
    if (**p != ':') return 0;
    (*p)++;
    json_skip_ws(p);
    double val;
    if (!json_parse_value(p, &val)) return 0;
    /* JSON.parse keeps the first position of a repeated name and the last
       value written there. Compare the parsed bytes, including any NUL. */
    const int existing = blaze_rt_dynamic_field_n(od, key, key_length);
    if (existing >= 0) {
      ((double*)od->items)[existing * 2 + 1] = val;
    } else {
      if (od->count == od->capacity) {
        od->capacity = od->capacity ? od->capacity * 2 : 8;
        od->items = realloc(od->items, od->capacity * 2 * sizeof(double));
      }
      ((double*)od->items)[od->count*2] = blaze_dyn_text_handle(key, key_length);
      ((double*)od->items)[od->count*2+1] = val;
      od->count++;
    }
    json_skip_ws(p);
    if (**p == ',') { (*p)++; json_skip_ws(p); continue; }
    if (**p == '}') { (*p)++; break; }
    return 0;
  }
  *out = oh;
  return 1;
}

static int json_parse_value(const char** p, double* out) {
  json_skip_ws(p);
  const char c = **p;
  if (c == '"') {
    size_t length = 0;
    char* text = json_parse_string(p, &length);
    if (!text) return 0;
    *out = blaze_dyn_text_handle(text, length);
    return 1;
  }
  if (c == '[') return json_parse_array(p, out);
  if (c == '{') return json_parse_object(p, out);
  /* A word is read a character at a time rather than compared four bytes at a
     time, so a document that ends inside one is not read past its end. */
  if (c == 't') {
    if ((*p)[1] != 'r' || (*p)[2] != 'u' || (*p)[3] != 'e') return 0;
    *p += 4;
    blaze_dyn* held = blaze_dyn_new(BLAZE_DYN_BOOL);
    held->number = 1.0;
    *out = blaze_dyn_register(held);
    return 1;
  }
  if (c == 'f') {
    if ((*p)[1] != 'a' || (*p)[2] != 'l' || (*p)[3] != 's' || (*p)[4] != 'e') return 0;
    *p += 5;
    blaze_dyn* held = blaze_dyn_new(BLAZE_DYN_BOOL);
    held->number = 0.0;
    *out = blaze_dyn_register(held);
    return 1;
  }
  if (c == 'n') {
    if ((*p)[1] != 'u' || (*p)[2] != 'l' || (*p)[3] != 'l') return 0;
    *p += 4;
    *out = blaze_rt_box_null();
    return 1;
  }
  if (c == '-' || (c >= '0' && c <= '9')) {
    double value;
    if (!json_parse_number(p, &value)) return 0;
    *out = blaze_rt_box_number(value);
    return 1;
  }
  return 0;
}

/* The bytes a tagged value holds as text. A string the runtime allocated is
   registered by its pointer; a boxed string is registered by the dynamic value
   that holds it. No numeric magnitude is taken for a pointer. */
static const char* blaze_text_of_value(const BlazeValue* value, const char* operation) {
  if (value->tag == BLAZE_VALUE_NULL) return "null";
  if (value->tag != BLAZE_VALUE_HANDLE || value->kind != BLAZE_HANDLE_STRING) return NULL;
  blaze_rt_entry* entry = blaze_registry_get(value, BLAZE_HANDLE_STRING, operation);
  if (entry == NULL || entry->pointer == NULL) return NULL;
  // A string a program boxed is a dynamic value behind a handle, while one the
  // runtime allocated is registered by its pointer. Ownership alone does not
  // tell them apart: a boxed value is external too.
  const double payload = blaze_dyn_untagged(*value);
  blaze_dyn* boxed = blaze_dyn_lookup(payload);
  if (boxed != NULL && boxed->kind == BLAZE_DYN_TEXT) return boxed->text != NULL ? boxed->text : "";
  if (entry->ownership == BLAZE_ENTRY_EXTERNAL || blaze_pointer_find(entry->pointer) != 0) return (const char*)entry->pointer;
  return NULL;
}

BlazeValue blaze_rt_json_parse(BlazeValue text) {
  const char* t = blaze_text_of_value(&text, "blaze_rt_json_parse");
  if (!t) { blaze_rt_raise("invalid JSON"); return blaze_dyn_tagged(blaze_rt_box_null()); }
  const char* p = t;
  double out;
  if (!json_parse_value(&p, &out)) { blaze_rt_raise("invalid JSON"); return blaze_dyn_tagged(blaze_rt_box_null()); }
  json_skip_ws(&p);
  if (*p != '\\0') { blaze_rt_raise("trailing JSON"); return blaze_dyn_tagged(blaze_rt_box_null()); }
  return blaze_value_from_dynamic(out);
}

/* The text a walk of a value is building.

   A document is written front to back and its text is not known until the walk
   has been, so the buffer grows as it goes, by half again each time, and every
   part is copied into it once. Where the walk this replaces built each value's
   text in a buffer of its own, measured that text with strlen, copied it into
   its parent and freed it, a number in an array is now formatted into a word
   of the stack and copied once. */
typedef struct blaze_build_s {
  char* text;
  size_t length;
  size_t capacity;
} blaze_build;

static void blaze_build_room(blaze_build* build, size_t extra) {
  if (build->length + extra <= build->capacity) return;
  size_t capacity = build->capacity ? build->capacity : 64;
  while (capacity < build->length + extra) capacity = capacity + capacity / 2 + 64;
  char* grown = (char*)realloc(build->text, capacity);
  if (grown == NULL) blaze_rt_raise("out of memory");
  build->text = grown;
  build->capacity = capacity;
}

static void blaze_build_bytes(blaze_build* build, const char* text, size_t length) {
  blaze_build_room(build, length + 1);
  if (length > 0) memcpy(build->text + build->length, text, length);
  build->length += length;
  build->text[build->length] = '\\0';
}

static void blaze_build_char(blaze_build* build, char c) {
  blaze_build_room(build, 2);
  build->text[build->length] = c;
  build->length += 1;
  build->text[build->length] = '\\0';
}

/* Which bytes a JSON string writes as an escape: the quote, the backslash and
   every character below a space. A text is mostly none of those, so this is
   what a walk of one reads a byte at a time. */
static const unsigned char json_escaped[256] = {
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0,
};

/* Text as the bytes of the JSON of a string, with the quotes left to the
   caller: the characters the grammar reserves are written as the escapes it
   reserves for them, and the rest are copied as they are.

   A text is written as itself and not as the JSON of itself only where a name
   is not a JSON string at all, which is nowhere in a document: both a name and
   a value are quoted, so both are escaped. This is the one place a document's
   writer has to know the grammar rather than the shape of a value. */
static void blaze_build_json_text(blaze_build* build, const char* text, size_t length) {
  size_t at = 0;
  while (at < length) {
    size_t run = at;
    while (run < length && !json_escaped[(unsigned char)text[run]]) run += 1;
    if (run > at) {
      blaze_build_bytes(build, text + at, run - at);
      at = run;
    }
    if (at == length) return;
    {
      const unsigned char c = (unsigned char)text[at];
      at += 1;
      switch (c) {
        case '"': blaze_build_bytes(build, "\\\\\\"", 2); break;
        case '\\\\': blaze_build_bytes(build, "\\\\\\\\", 2); break;
        case '\\b': blaze_build_bytes(build, "\\\\b", 2); break;
        case '\\f': blaze_build_bytes(build, "\\\\f", 2); break;
        case '\\n': blaze_build_bytes(build, "\\\\n", 2); break;
        case '\\r': blaze_build_bytes(build, "\\\\r", 2); break;
        case '\\t': blaze_build_bytes(build, "\\\\t", 2); break;
        default: {
          /* Every other character below a space is written as its own code,
             four hexadecimal digits wide, which is the only form the grammar
             has for it. */
          static const char nibbles[] = "0123456789abcdef";
          char escape[6] = { '\\\\', 'u', '0', '0', '0', '0' };
          escape[4] = nibbles[(c >> 4) & 15];
          escape[5] = nibbles[c & 15];
          blaze_build_bytes(build, escape, 6);
          break;
        }
      }
    }
  }
}

typedef struct blaze_rt_layout_field {
  const char* name;
  size_t offset;
  const char* type;
} blaze_rt_layout_field;

static int blaze_rt_layout_next(const char** cursor, blaze_rt_layout_field* field);

/* A JSON walk keeps the objects on the current path, not every object it has
   seen. A shared child is written once for each field that holds it, while an
   object reached again through its own fields is a cycle and has no JSON text.
   The bound also keeps a deeply nested acyclic value from exhausting the C
   stack before the walk can report it. */
#define BLAZE_RT_JSON_MAX_DEPTH 1024u

typedef struct {
  blaze_build build;
  double indent;
  const void* active[BLAZE_RT_JSON_MAX_DEPTH];
  size_t depth;
} blaze_rt_json_writer;

static void blaze_rt_json_value_at(blaze_rt_json_writer* writer, const unsigned char* at, const char* type, size_t level);

static void blaze_json_enter(blaze_rt_json_writer* writer, const void* object) {
  if (writer->depth >= BLAZE_RT_JSON_MAX_DEPTH) blaze_rt_raise("JSON value is nested too deeply");
  for (size_t at = 0; at < writer->depth; at += 1) {
    if (writer->active[at] == object) blaze_rt_raise("cyclic value cannot be written as JSON");
  }
  writer->active[writer->depth++] = object;
}

static void blaze_json_leave(blaze_rt_json_writer* writer) {
  writer->depth -= 1;
}

static double blaze_json_indent(double indent) {
  if (!isfinite(indent)) return indent > 0.0 ? 10.0 : 0.0;
  if (indent <= 0.0) return 0.0;
  if (indent >= 10.0) return 10.0;
  /* The indent is positive and finite here, so a cast is a floor without
     pulling libm into every program that links the runtime. */
  return (double)(size_t)indent;
}

static void blaze_json_break(blaze_rt_json_writer* writer, size_t level) {
  if (writer->indent <= 0.0) return;
  blaze_build_char(&writer->build, '\\n');
  const size_t count = (size_t)(writer->indent * (double)level);
  for (size_t at = 0; at < count; at += 1) blaze_build_char(&writer->build, ' ');
}

static void blaze_json_number(blaze_rt_json_writer* writer, double value) {
  if (!isfinite(value)) { blaze_build_bytes(&writer->build, "null", 4); return; }
  char number[64];
  const size_t written = blaze_rt_format_number(value, (unsigned char*)number, sizeof number);
  blaze_build_bytes(&writer->build, number, written);
}

static void blaze_json_string(blaze_rt_json_writer* writer, const char* text, size_t length) {
  blaze_build_char(&writer->build, '"');
  if (text != NULL) blaze_build_json_text(&writer->build, text, length);
  blaze_build_char(&writer->build, '"');
}

static void blaze_json_value(blaze_rt_json_writer* writer, BlazeValue value, size_t level);
static void blaze_json_dynamic(blaze_rt_json_writer* writer, double value, size_t level);

/* What an object writes between the quotes of a name: a name is text, and text
   is written as it is rather than as the JSON of itself. */
static void blaze_json_name(blaze_rt_json_writer* writer, double value) {
  blaze_dyn* d = blaze_dyn_lookup(value);
  if (d != NULL && d->kind == BLAZE_DYN_TEXT) {
    if (d->text != NULL) blaze_build_json_text(&writer->build, d->text, d->count);
    return;
  }
  blaze_json_dynamic(writer, value, 0);
}

static void blaze_json_value(blaze_rt_json_writer* writer, BlazeValue value, size_t level) {
  if (value.tag == BLAZE_VALUE_NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
  if (value.tag == BLAZE_VALUE_BOOLEAN) {
    blaze_build_bytes(&writer->build, value.payload ? "true" : "false", value.payload ? 4 : 5);
    return;
  }
  if (value.tag == BLAZE_VALUE_NUMBER) { blaze_json_number(writer, blaze_value_number_of(&value)); return; }
  if (value.tag != BLAZE_VALUE_HANDLE) { blaze_build_bytes(&writer->build, "null", 4); return; }

  if (value.kind == BLAZE_HANDLE_DICTIONARY) {
    blaze_rt_dict* dict = blaze_rt_dict_known(blaze_dyn_untagged(value));
    if (dict == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
    blaze_json_enter(writer, dict);
    if (dict->count == 0) { blaze_json_leave(writer); blaze_build_bytes(&writer->build, "{}", 2); return; }
    blaze_build_char(&writer->build, '{');
    for (size_t index = 0; index < dict->count; index += 1) {
      if (index > 0) blaze_build_char(&writer->build, ',');
      blaze_json_break(writer, level + 1);
      blaze_json_string(writer, dict->entries[index].key, strlen(dict->entries[index].key));
      blaze_build_char(&writer->build, ':');
      if (writer->indent > 0.0) blaze_build_char(&writer->build, ' ');
      blaze_json_dynamic(writer, dict->entries[index].value, level + 1);
    }
    blaze_json_break(writer, level);
    blaze_build_char(&writer->build, '}');
    blaze_json_leave(writer);
    return;
  }

  if (value.kind == BLAZE_HANDLE_RECORD) {
    const void* object = blaze_pointer_of_value(&value, BLAZE_HANDLE_RECORD, "blaze_rt_json_stringify_value");
    const char* layout = object == NULL ? NULL : blaze_pointer_descriptor(object);
    if (layout == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
    blaze_rt_layout_field field;
    if (!blaze_rt_layout_next(&layout, &field)) { blaze_build_bytes(&writer->build, "{}", 2); return; }
    blaze_json_enter(writer, object);
    blaze_build_char(&writer->build, '{');
    int first = 1;
    do {
      if (!first) blaze_build_char(&writer->build, ',');
      first = 0;
      blaze_json_break(writer, level + 1);
      blaze_json_string(writer, field.name, strlen(field.name));
      blaze_build_char(&writer->build, ':');
      if (writer->indent > 0.0) blaze_build_char(&writer->build, ' ');
      blaze_rt_json_value_at(writer, (const unsigned char*)object + field.offset, field.type, level + 1);
    } while (blaze_rt_layout_next(&layout, &field));
    blaze_json_break(writer, level);
    blaze_build_char(&writer->build, '}');
    blaze_json_leave(writer);
    return;
  }

  if (value.kind == BLAZE_HANDLE_STRING) {
    blaze_rt_entry* held = blaze_registry_get(&value, BLAZE_HANDLE_STRING, "blaze_rt_json_stringify_value");
    if (held == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
    if (held->dynamic) {
      blaze_dyn* text = (blaze_dyn*)held->pointer;
      blaze_json_string(writer, text == NULL ? NULL : text->text, text == NULL ? 0 : text->count);
    } else {
      const size_t length = held->length == 0 ? 0 : (size_t)held->length - 1;
      blaze_json_string(writer, (const char*)held->pointer, length);
    }
    return;
  }

  blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(value));
  if (d == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
  switch (d->kind) {
    case BLAZE_DYN_BOOL:
      blaze_build_bytes(&writer->build, d->number != 0.0 ? "true" : "false", d->number != 0.0 ? 4 : 5);
      return;
    case BLAZE_DYN_NUMBER:
      blaze_json_number(writer, d->number);
      return;
    case BLAZE_DYN_TEXT:
      blaze_json_string(writer, d->text, d->count);
      return;
    case BLAZE_DYN_ARRAY:
      blaze_json_enter(writer, d);
      if (d->count == 0) {
        blaze_json_leave(writer);
        blaze_build_bytes(&writer->build, "[]", 2);
        return;
      }
      blaze_build_char(&writer->build, '[');
      for (size_t index = 0; index < d->count; index += 1) {
        if (index > 0) blaze_build_char(&writer->build, ',');
        blaze_json_break(writer, level + 1);
        blaze_json_dynamic(writer, ((double*)d->items)[index], level + 1);
      }
      blaze_json_break(writer, level);
      blaze_build_char(&writer->build, ']');
      blaze_json_leave(writer);
      return;
    case BLAZE_DYN_OBJECT:
      blaze_json_enter(writer, d);
      if (d->count == 0) {
        blaze_json_leave(writer);
        blaze_build_bytes(&writer->build, "{}", 2);
        return;
      }
      blaze_build_char(&writer->build, '{');
      for (size_t index = 0; index < d->count; index += 1) {
        if (index > 0) blaze_build_char(&writer->build, ',');
        blaze_json_break(writer, level + 1);
        blaze_build_char(&writer->build, '"');
        blaze_json_name(writer, ((double*)d->items)[index * 2]);
        blaze_build_char(&writer->build, '"');
        blaze_build_char(&writer->build, ':');
        if (writer->indent > 0.0) blaze_build_char(&writer->build, ' ');
        blaze_json_dynamic(writer, ((double*)d->items)[index * 2 + 1], level + 1);
      }
      blaze_json_break(writer, level);
      blaze_build_char(&writer->build, '}');
      blaze_json_leave(writer);
      return;
    default:
      blaze_build_bytes(&writer->build, "null", 4);
      return;
  }
}

/* Values stored in a dynamic container are payloads. Zero is the null payload;
   boxed numbers, including zero, keep their own handle and remain numbers. */
static void blaze_json_dynamic(blaze_rt_json_writer* writer, double value, size_t level) {
  if (value == 0.0) { blaze_build_bytes(&writer->build, "null", 4); return; }
  blaze_json_value(writer, blaze_value_from_dynamic(value), level);
}

/* The JSON a dynamic value is written as.

   The text the walk built is handed over as it stands rather than copied into
   the value: it is the length of the document, and copying it is the one cost
   of writing it that a walk could avoid. */
BlazeValue blaze_rt_json_stringify_value(BlazeValue value) {
  blaze_rt_json_writer writer = {0};
  blaze_json_value(&writer, value, 0);
  if (writer.build.text == NULL) return blaze_dyn_tagged(blaze_rt_box_string(""));
  return blaze_dyn_tagged(blaze_dyn_text_handle(writer.build.text, writer.build.length));
}

double blaze_rt_json_stringify(double value) {
  return blaze_dyn_untagged(blaze_rt_json_stringify_value(blaze_value_from_dynamic(value)));
}

/* The JSON of a value a function cannot name.

   A record this compiler lays out is a block whose header carries the layout it
   was laid out with: each field's name, the offset it sits at and the type it
   holds. That is the whole of what writing the document needs, so
   "JSON.stringify(value, null, 2)" of a type parameter is a walk of the record
   rather than a shape the compiler has to know where the call is written. A
   value that carries no layout is not a record laid out here, and it is written
   as the dynamic value it already is. */

/* The next field of a layout, or 0 at the end of it. */
static int blaze_rt_layout_next(const char** cursor, blaze_rt_layout_field* field) {
  const char* at = *cursor;
  if (at == NULL || at[0] == '\\0') return 0;
  field->name = at;
  at += strlen(at) + 1;
  field->offset = (size_t)strtoul(at, NULL, 10);
  at += strlen(at) + 1;
  field->type = at;
  at += strlen(at) + 1;
  *cursor = at;
  return 1;
}

/* How many bytes a field of this type takes. Text, a reference and a list are
   one pointer; the numbers are the width their name states. */
static size_t blaze_rt_layout_size(const char* type) {
  if (strcmp(type, "f32") == 0 || strcmp(type, "i32") == 0 || strcmp(type, "u32") == 0) return 4;
  if (strcmp(type, "i16") == 0 || strcmp(type, "u16") == 0) return 2;
  if (strcmp(type, "i8") == 0 || strcmp(type, "u8") == 0 || strcmp(type, "bool") == 0) return 1;
  return sizeof(void*);
}

/* The number a field holds, read at the width its type states. */
static double blaze_rt_layout_number(const unsigned char* at, const char* type) {
  if (strcmp(type, "f64") == 0) { double value = 0; memcpy(&value, at, sizeof value); return value; }
  if (strcmp(type, "f32") == 0) { float value = 0; memcpy(&value, at, sizeof value); return (double)value; }
  if (strcmp(type, "bool") == 0) return at[0] != 0 ? 1.0 : 0.0;
  switch (blaze_rt_layout_size(type)) {
    case 1: {
      if (type[0] == 'u') { uint8_t value = 0; memcpy(&value, at, 1); return (double)value; }
      int8_t value = 0; memcpy(&value, at, 1); return (double)value;
    }
    case 2: {
      if (type[0] == 'u') { uint16_t value = 0; memcpy(&value, at, 2); return (double)value; }
      int16_t value = 0; memcpy(&value, at, 2); return (double)value;
    }
    case 4: {
      if (type[0] == 'u') { uint32_t value = 0; memcpy(&value, at, 4); return (double)value; }
      int32_t value = 0; memcpy(&value, at, 4); return (double)value;
    }
    default: {
      if (type[0] == 'u') { uint64_t value = 0; memcpy(&value, at, 8); return (double)value; }
      int64_t value = 0; memcpy(&value, at, 8); return (double)value;
    }
  }
}

/* A reference as an object: the block's layout says its fields, and a block
   with no layout is not one this compiler wrote, so it is nothing. */
static void blaze_rt_json_reference(blaze_rt_json_writer* writer, const void* object, size_t level) {
  if (object == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
  const char* layout = blaze_pointer_descriptor(object);
  if (layout == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
  blaze_rt_layout_field field;
  if (!blaze_rt_layout_next(&layout, &field)) { blaze_build_bytes(&writer->build, "{}", 2); return; }
  blaze_json_enter(writer, object);
  blaze_build_char(&writer->build, '{');
  int first = 1;
  do {
    if (!first) blaze_build_char(&writer->build, ',');
    first = 0;
    blaze_json_break(writer, level + 1);
    blaze_json_string(writer, field.name, strlen(field.name));
    blaze_build_char(&writer->build, ':');
    if (writer->indent > 0.0) blaze_build_char(&writer->build, ' ');
    blaze_rt_json_value_at(writer, (const unsigned char*)object + field.offset, field.type, level + 1);
  } while (blaze_rt_layout_next(&layout, &field));
  blaze_json_break(writer, level);
  blaze_build_char(&writer->build, '}');
  blaze_json_leave(writer);
}

/* The element type a slice<T> or ref<T> names, copied out of the type text. */
static void blaze_rt_layout_element(const char* type, char* out, size_t room) {
  const size_t length = strlen(type);
  size_t open = 0;
  while (open < length && type[open] != '<') open += 1;
  const size_t close = length > 0 && type[length - 1] == '>' ? length - 1 : length;
  size_t count = close > open + 1 ? close - open - 1 : 0;
  if (count >= room) count = room - 1;
  if (count > 0) memcpy(out, type + open + 1, count);
  out[count] = '\\0';
}

static void blaze_rt_json_value_at(blaze_rt_json_writer* writer, const unsigned char* at, const char* type, size_t level) {
  if (strcmp(type, "text") == 0) {
    const char* text = NULL;
    memcpy(&text, at, sizeof text);
    if (text == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
    blaze_json_string(writer, text, blaze_rt_text_length(text));
    return;
  }
  if (strncmp(type, "slice<", 6) == 0) {
    const unsigned char* block = NULL;
    memcpy(&block, at, sizeof block);
    char element[64];
    blaze_rt_layout_element(type, element, sizeof element);
    if (block == NULL) { blaze_build_bytes(&writer->build, "null", 4); return; }
    const BlazeValue heldBlock = blaze_pointer_value(block);
    const uint64_t bytes = blaze_value_is_handle(&heldBlock, BLAZE_HANDLE_ARRAY)
      ? blaze_registry_length(&heldBlock, BLAZE_HANDLE_ARRAY, "blaze_rt_json_value_at") : 0;
    const size_t size = blaze_rt_layout_size(element);
    const size_t count = size > 0 ? (size_t)(bytes / size) : 0;
    if (count == 0) { blaze_build_bytes(&writer->build, "[]", 2); return; }
    blaze_build_char(&writer->build, '[');
    for (size_t index = 0; index < count; index += 1) {
      if (index > 0) blaze_build_char(&writer->build, ',');
      blaze_json_break(writer, level + 1);
      blaze_rt_json_value_at(writer, block + index * size, element, level + 1);
    }
    blaze_json_break(writer, level);
    blaze_build_char(&writer->build, ']');
    return;
  }
  if (strncmp(type, "ref<", 4) == 0) {
    char inner[64];
    blaze_rt_layout_element(type, inner, sizeof inner);
    if (strcmp(inner, "any") == 0) {
      double held = 0;
      memcpy(&held, at, sizeof held);
      blaze_json_dynamic(writer, held, level);
      return;
    }
    const void* reference = NULL;
    memcpy(&reference, at, sizeof reference);
    blaze_rt_json_reference(writer, reference, level);
    return;
  }
  if (strcmp(type, "bool") == 0) {
    blaze_build_bytes(&writer->build, at[0] != 0 ? "true" : "false", at[0] != 0 ? 4 : 5);
    return;
  }
  blaze_json_number(writer, blaze_rt_layout_number(at, type));
}

const char* blaze_rt_json_object(double value, double indent) {
  blaze_rt_json_writer writer = {0};
  writer.indent = blaze_json_indent(indent);
  blaze_json_dynamic(&writer, value, 0);
  const char* written = blaze_rt_string_new((const unsigned char*)writer.build.text, writer.build.length);
  free(writer.build.text);
  return written;
}

/* A record copied, and a field of it written.

   A spread with a field written beside it is a record with one field replaced: the fields the value
   already holds are the block's payload, and the layout its header carries says
   where the one written field sits and what it holds. The copy keeps the
   layout, so the value reads through the same shape the base did. */

static int blaze_rt_layout_find(const char* layout, const char* field, size_t* offset, const char** type) {
  const char* at = layout;
  while (at != NULL && at[0] != '\\0') {
    const char* name = at;
    at += strlen(at) + 1;
    const size_t found = (size_t)strtoul(at, NULL, 10);
    at += strlen(at) + 1;
    const char* kind = at;
    at += strlen(at) + 1;
    if (strcmp(name, field) == 0) {
      *offset = found;
      *type = kind;
      return 1;
    }
  }
  return 0;
}

/* Whether a value is a pointer a block could be at: a handle of the dynamic
   registry is a small index, and no allocation is at an address below a page. */
static int blaze_rt_is_block(double value) {
  const BlazeValue held = blaze_pointer_value((const void*)(uintptr_t)value);
  return blaze_value_is_handle(&held, BLAZE_HANDLE_RECORD) ||
         blaze_value_is_handle(&held, BLAZE_HANDLE_ARRAY) ||
         blaze_value_is_handle(&held, BLAZE_HANDLE_STRING);
}

BlazeValue blaze_rt_object_copy(BlazeValue base) {
  if (base.tag == BLAZE_VALUE_NULL) return base;
  void* object = blaze_pointer_of_value(&base, BLAZE_HANDLE_RECORD, "blaze_rt_object_copy");
  if (object == NULL) {
    blaze_rt_raise("a spread of a value that is not a record");
    return base;
  }
  const blaze_rt_header* header = blaze_rt_header_of(object);
  void* copy = blaze_rt_object_new(header->length, header->alignment);
  memcpy(copy, object, header->length);
  const char* descriptor = header->descriptor;
  blaze_rt_header_of(copy)->descriptor = descriptor;
  BlazeValue handle = blaze_registry_register(BLAZE_HANDLE_RECORD, copy, header->length, BLAZE_ENTRY_OWNED);
  blaze_pointer_remember(copy, blaze_value_index(&handle));
  blaze_rt_registry[blaze_value_index(&handle) - 1].descriptor = descriptor;
  return handle;
}

/* The type a layout names inside a slice, a ref or a ptr. */
static void blaze_rt_clone_inner(const char* type, char* out, size_t room) {
  size_t length = strlen(type);
  size_t open = 0;
  while (open < length && type[open] != '<') open += 1;
  size_t close = length > 0 && type[length - 1] == '>' ? length - 1 : length;
  size_t count = close > open + 1 ? close - open - 1 : 0;
  if (count >= room) count = room - 1;
  if (count > 0) memcpy(out, type + open + 1, count);
  out[count] = '\\0';
}

void* blaze_rt_clone_block(void* block, const char* element);
BlazeValue blaze_rt_clone(BlazeValue value);
static void* blaze_rt_clone_object(void* object);

/* One field or element copied at the type its layout states. A number and a
   text are values the language never writes through, so they are the same
   value in the copy; a list is a block of its own, and a reference names a
   record copied its own fields deep. */
static void blaze_rt_clone_at(unsigned char* to, const unsigned char* from, const char* type) {
  if (type == NULL) return;
  if (strncmp(type, "slice<", 6) == 0) {
    void* block = NULL;
    memcpy(&block, from, sizeof block);
    char element[64];
    blaze_rt_clone_inner(type, element, sizeof element);
    void* copy = block == NULL ? NULL : blaze_rt_clone_block(block, element);
    memcpy(to, &copy, sizeof copy);
    return;
  }
  if (strncmp(type, "ref<", 4) == 0) {
    char inner[64];
    blaze_rt_clone_inner(type, inner, sizeof inner);
    if (strcmp(inner, "any") == 0) {
      double held = 0;
      memcpy(&held, from, sizeof held);
      double copy = blaze_dynamic_from_value(blaze_rt_clone(blaze_value_from_dynamic(held)));
      memcpy(to, &copy, sizeof copy);
      return;
    }
    void* reference = NULL;
    memcpy(&reference, from, sizeof reference);
    void* copy = reference == NULL ? NULL : blaze_rt_clone_object(reference);
    memcpy(to, &copy, sizeof copy);
    return;
  }
  memcpy(to, from, blaze_rt_layout_size(type));
}

/* A block of elements copied: each one is read at the type the caller names,
   so a list of records copies the records and a list of numbers copies the
   numbers. */
void* blaze_rt_clone_block(void* block, const char* element) {
  if (block == NULL) return NULL;
  const blaze_rt_header* header = blaze_rt_header_of(block);
  const size_t size = blaze_rt_layout_size(element);
  if (size == 0) return NULL;
  const size_t count = (size_t)(header->length / size);
  void* copy = blaze_rt_allocate(count * size);
  // The copy is a list in its own right: a later dynamic read of it asks the
  // registry which entry the address names, and an address no entry names is
  // a number rather than the block the read wanted.
  blaze_pointer_array(copy, (uint64_t)count * (uint64_t)size, BLAZE_ENTRY_OWNED);
  for (size_t index = 0; index < count; index += 1) {
    blaze_rt_clone_at((unsigned char*)copy + index * size, (const unsigned char*)block + index * size, element);
  }
  return copy;
}

/* A record copied field by field, at the layout in its header. */
static void* blaze_rt_clone_object(void* object) {
  if (object == NULL) return NULL;
  const blaze_rt_header* header = blaze_rt_header_of(object);
  if (header->magic != BLAZE_RT_MAGIC) return object;
  if (header->descriptor == NULL) return object;
  BlazeValue copyValue = blaze_rt_object_copy(blaze_pointer_value(object));
  void* copy = blaze_pointer_of_value(&copyValue, BLAZE_HANDLE_RECORD, "blaze_rt_clone");
  const char* cursor = header->descriptor;
  blaze_rt_layout_field field;
  while (blaze_rt_layout_next(&cursor, &field)) {
    blaze_rt_clone_at((unsigned char*)copy + field.offset, (const unsigned char*)object + field.offset, field.type);
  }
  return copy;
}

/* A dynamic value copied: an array copies its elements, an object copies its
   values, and a number, a text or nothing is the value it already is. */
static double blaze_rt_clone_dynamic(double value) {
  blaze_dyn* held = blaze_dyn_lookup(value);
  if (held == NULL) return value;
  if (held->kind == BLAZE_DYN_ARRAY) {
    BlazeValue copy = blaze_rt_dyn_array_new();
    if (held->items != NULL) {
      for (size_t index = 0; index < held->count; index += 1) {
        copy = blaze_rt_array_push(copy, blaze_rt_clone(blaze_value_from_dynamic(((double*)held->items)[index])));
      }
    }
    return blaze_dynamic_from_value(copy);
  }
  if (held->kind == BLAZE_DYN_OBJECT) {
    blaze_dyn* made = blaze_dyn_new(BLAZE_DYN_OBJECT);
    if (made == NULL) return value;
    double copy = blaze_dyn_register(made);
    made->items = NULL;
    made->count = 0;
    made->capacity = 0;
    if (held->items != NULL) {
      made->items = malloc(held->count * 2 * sizeof(double));
      if (made->items == NULL) return value;
      made->capacity = held->count;
      made->count = held->count;
      for (size_t index = 0; index < held->count; index += 1) {
        ((double*)made->items)[index * 2] = ((double*)held->items)[index * 2];
        ((double*)made->items)[index * 2 + 1] = blaze_dynamic_from_value(blaze_rt_clone(blaze_value_from_dynamic(((double*)held->items)[index * 2 + 1])));
      }
    }
    return copy;
  }
  return value;
}

/* structuredClone(value): a record or a dynamic value copied deep. A number,
   a text and nothing are copied by being themselves, which is what the
   language's own deep copy answers for them. */
BlazeValue blaze_rt_clone(BlazeValue value) {
  // Only a record or a list names storage there is more than one of; a number,
  // a truth, a text and nothing are the value itself. A record field typed
  // ref<any> holds a boxed text the source put there, and asking for it as a
  // record refused a text a part held.
  if (value.tag != BLAZE_VALUE_HANDLE) return value;
  if (value.kind == BLAZE_HANDLE_ARRAY) {
    return blaze_value_from_dynamic(blaze_rt_clone_dynamic(blaze_dyn_untagged(value)));
  }
  if (value.kind != BLAZE_HANDLE_RECORD) return value;
  void* object = blaze_pointer_of_value(&value, BLAZE_HANDLE_RECORD, "blaze_rt_clone");
  if (object != NULL) return blaze_pointer_value(blaze_rt_clone_object(object));
  return value;
}

/* The address of a field, refused where the record was not laid out with it:
   a record is a fixed shape, and a write to a field it does not hold would add
   one no read could find. */
static unsigned char* blaze_rt_object_field(void* object, const char* field, const char** type) {
  BlazeValue heldObject = blaze_pointer_value(object);
  if (!blaze_value_is_handle(&heldObject, BLAZE_HANDLE_RECORD)) {
    blaze_rt_raise("a field written into a value that is not a record");
    return NULL;
  }
  const blaze_rt_header* header = blaze_rt_header_of(object);
  size_t offset = 0;
  if (header->descriptor == NULL || !blaze_rt_layout_find(header->descriptor, field, &offset, type)) {
    blaze_rt_raise("a field the record was not laid out with");
    return NULL;
  }
  return (unsigned char*)object + offset;
}

BlazeValue blaze_rt_object_set_text(BlazeValue target, const char* field, const char* value) {
  void* object = blaze_pointer_of_value(&target, BLAZE_HANDLE_RECORD, "blaze_rt_object_set_text");
  if (object == NULL) return target;
  const char* type = NULL;
  unsigned char* at = blaze_rt_object_field(object, field, &type);
  if (at == NULL) return target;
  if (strcmp(type, "text") != 0) {
    blaze_rt_raise("a text written into a field that does not hold one");
    return target;
  }
  memcpy(at, &value, sizeof value);
  return target;
}

BlazeValue blaze_rt_object_set_ref(BlazeValue target, const char* field, BlazeValue value) {
  void* object = blaze_pointer_of_value(&target, BLAZE_HANDLE_RECORD, "blaze_rt_object_set_ref");
  if (object == NULL) return target;
  const char* type = NULL;
  unsigned char* at = blaze_rt_object_field(object, field, &type);
  if (at == NULL) return target;
  if (strcmp(type, "text") == 0) {
    blaze_rt_raise("a reference written into a field that holds a text");
    return target;
  }
  void* pointer = blaze_pointer_of_value(&value, BLAZE_HANDLE_RECORD, "blaze_rt_object_set_ref");
  if (pointer == NULL) pointer = blaze_pointer_of_value(&value, BLAZE_HANDLE_ARRAY, "blaze_rt_object_set_ref");
  memcpy(at, &pointer, sizeof pointer);
  return target;
}

BlazeValue blaze_rt_object_set_list(BlazeValue target, const char* field, const void* value) {
  void* object = blaze_pointer_of_value(&target, BLAZE_HANDLE_RECORD, "blaze_rt_object_set_list");
  if (object == NULL) return target;
  const char* type = NULL;
  unsigned char* at = blaze_rt_object_field(object, field, &type);
  if (at == NULL) return target;
  if (strncmp(type, "slice<", 6) != 0) {
    blaze_rt_raise("a list written into a field that does not hold one");
    return target;
  }
  memcpy(at, &value, sizeof value);
  return target;
}

BlazeValue blaze_rt_object_set_number(BlazeValue target, const char* field, double value) {
  void* object = blaze_pointer_of_value(&target, BLAZE_HANDLE_RECORD, "blaze_rt_object_set_number");
  if (object == NULL) return target;
  const char* type = NULL;
  unsigned char* at = blaze_rt_object_field(object, field, &type);
  if (at == NULL) return target;
  switch (blaze_rt_layout_size(type)) {
    case 1: {
      if (strcmp(type, "bool") == 0) { const unsigned char written = value != 0.0 ? 1 : 0; memcpy(at, &written, 1); break; }
      if (type[0] == 'u') { const uint8_t written = (uint8_t)value; memcpy(at, &written, 1); break; }
      const int8_t signed_written = (int8_t)value; memcpy(at, &signed_written, 1);
      break;
    }
    case 2: {
      if (type[0] == 'u') { const uint16_t written = (uint16_t)value; memcpy(at, &written, 2); break; }
      const int16_t signed_written = (int16_t)value; memcpy(at, &signed_written, 2);
      break;
    }
    case 4: {
      if (strcmp(type, "f32") == 0) { const float written = (float)value; memcpy(at, &written, 4); break; }
      if (type[0] == 'u') { const uint32_t written = (uint32_t)value; memcpy(at, &written, 4); break; }
      const int32_t signed_written = (int32_t)value; memcpy(at, &signed_written, 4);
      break;
    }
    default: {
      if (type[0] == 'u') { const uint64_t written = (uint64_t)value; memcpy(at, &written, 8); break; }
      memcpy(at, &value, sizeof value);
      break;
    }
  }
  return target;
}

/* The fields of a dynamic object, read by position.

   The entries of a dynamic object are the fields it holds: the items are (key
   handle, value handle) pairs, so the key is the text one of them names and the
   value is the handle beside it. A value that is not an object has no fields,
   which is the empty list. */
const char* blaze_rt_json_field_key(double object, double index) {
  blaze_dyn* d = blaze_dyn_lookup(object);
  if (!d || d->kind != BLAZE_DYN_OBJECT || !d->items) return "";
  const size_t at = (size_t)index;
  if (at >= d->count) return "";
  blaze_dyn* key = blaze_dyn_lookup(((double*)d->items)[at * 2]);
  return key && key->kind == BLAZE_DYN_TEXT && key->text != NULL ? key->text : "";
}

double blaze_rt_json_field_value(double object, double index) {
  blaze_dyn* d = blaze_dyn_lookup(object);
  if (!d || d->kind != BLAZE_DYN_OBJECT || !d->items) return 0.0;
  const size_t at = (size_t)index;
  if (at >= d->count) return 0.0;
  return ((double*)d->items)[at * 2 + 1];
}

double blaze_rt_json_get(double obj, const char* field) {
  blaze_dyn* d = blaze_dyn_lookup(obj);
  if (!d || d->kind != BLAZE_DYN_OBJECT || !d->items) return 0.0;
  for (size_t i = 0; i < d->count; i++) {
    double keyHandle = ((double*)d->items)[i*2];
    blaze_dyn* kd = blaze_dyn_lookup(keyHandle);
    const char* key = kd && kd->kind == BLAZE_DYN_TEXT ? kd->text : NULL;
    if (key && strcmp(key, field) == 0) return ((double*)d->items)[i*2+1];
  }
  return 0.0;
}

/* MD5 implementation (RFC 1321). */
typedef struct { unsigned int state[4]; unsigned int count[2]; unsigned char buffer[64]; } blaze_md5_ctx;
static void blaze_md5_transform(unsigned int state[4], const unsigned char block[64]) {
  unsigned int a=state[0],b=state[1],c=state[2],d=state[3],x[16];
  for (int i=0;i<16;i++) x[i]=block[i*4]+(block[i*4+1]<<8)+(block[i*4+2]<<16)+(block[i*4+3]<<24);
  #define F(x,y,z) ((x&y)|(~x&z))
  #define G(x,y,z) ((x&z)|(y&~z))
  #define H(x,y,z) (x^y^z)
  #define I(x,y,z) (y^(x|~z))
  #define ROTATE_LEFT(x,n) ((x<<n)|(x>>(32-n)))
  #define FF(a,b,c,d,x,s,ac) { a+=F(b,c,d)+x+ac; a=ROTATE_LEFT(a,s); a+=b; }
  #define GG(a,b,c,d,x,s,ac) { a+=G(b,c,d)+x+ac; a=ROTATE_LEFT(a,s); a+=b; }
  #define HH(a,b,c,d,x,s,ac) { a+=H(b,c,d)+x+ac; a=ROTATE_LEFT(a,s); a+=b; }
  #define II(a,b,c,d,x,s,ac) { a+=I(b,c,d)+x+ac; a=ROTATE_LEFT(a,s); a+=b; }
  /* Round 1 */
  FF(a,b,c,d,x[0],7,0xd76aa478); FF(d,a,b,c,x[1],12,0xe8c7b756); FF(c,d,a,b,x[2],17,0x242070db); FF(b,c,d,a,x[3],22,0xc1bdceee);
  FF(a,b,c,d,x[4],7,0xf57c0faf); FF(d,a,b,c,x[5],12,0x4787c62a); FF(c,d,a,b,x[6],17,0xa8304613); FF(b,c,d,a,x[7],22,0xfd469501);
  FF(a,b,c,d,x[8],7,0x698098d8); FF(d,a,b,c,x[9],12,0x8b44f7af); FF(c,d,a,b,x[10],17,0xffff5bb1); FF(b,c,d,a,x[11],22,0x895cd7be);
  FF(a,b,c,d,x[12],7,0x6b901122); FF(d,a,b,c,x[13],12,0xfd987193); FF(c,d,a,b,x[14],17,0xa679438e); FF(b,c,d,a,x[15],22,0x49b40821);
  /* Round 2 */
  GG(a,b,c,d,x[1],5,0xf61e2562); GG(d,a,b,c,x[6],9,0xc040b340); GG(c,d,a,b,x[11],14,0x265e5a51); GG(b,c,d,a,x[0],20,0xe9b6c7aa);
  GG(a,b,c,d,x[5],5,0xd62f105d); GG(d,a,b,c,x[10],9,0x02441453); GG(c,d,a,b,x[15],14,0xd8a1e681); GG(b,c,d,a,x[4],20,0xe7d3fbc8);
  GG(a,b,c,d,x[9],5,0x21e1cde6); GG(d,a,b,c,x[14],9,0xc33707d6); GG(c,d,a,b,x[3],14,0xf4d50d87); GG(b,c,d,a,x[8],20,0x455a14ed);
  GG(a,b,c,d,x[13],5,0xa9e3e905); GG(d,a,b,c,x[2],9,0xfcefa3f8); GG(c,d,a,b,x[7],14,0x676f02d9); GG(b,c,d,a,x[12],20,0x8d2a4c8a);
  /* Round 3 */
  HH(a,b,c,d,x[5],4,0xfffa3942); HH(d,a,b,c,x[8],11,0x8771f681); HH(c,d,a,b,x[11],16,0x6d9d6122); HH(b,c,d,a,x[14],23,0xfde5380c);
  HH(a,b,c,d,x[1],4,0xa4beea44); HH(d,a,b,c,x[4],11,0x4bdecfa9); HH(c,d,a,b,x[7],16,0xf6bb4b60); HH(b,c,d,a,x[10],23,0xbebfbc70);
  HH(a,b,c,d,x[13],4,0x289b7ec6); HH(d,a,b,c,x[0],11,0xeaa127fa); HH(c,d,a,b,x[3],16,0xd4ef3085); HH(b,c,d,a,x[6],23,0x04881d05);
  HH(a,b,c,d,x[9],4,0xd9d4d039); HH(d,a,b,c,x[12],11,0xe6db99e5); HH(c,d,a,b,x[15],16,0x1fa27cf8); HH(b,c,d,a,x[2],23,0xc4ac5665);
  /* Round 4 */
  II(a,b,c,d,x[0],6,0xf4292244); II(d,a,b,c,x[7],10,0x432aff97); II(c,d,a,b,x[14],15,0xab9423a7); II(b,c,d,a,x[5],21,0xfc93a039);
  II(a,b,c,d,x[12],6,0x655b59c3); II(d,a,b,c,x[3],10,0x8f0ccc92); II(c,d,a,b,x[10],15,0xffeff47d); II(b,c,d,a,x[1],21,0x85845dd1);
  II(a,b,c,d,x[8],6,0x6fa87e4f); II(d,a,b,c,x[15],10,0xfe2ce6e0); II(c,d,a,b,x[6],15,0xa3014314); II(b,c,d,a,x[13],21,0x4e0811a1);
  II(a,b,c,d,x[4],6,0xf7537e82); II(d,a,b,c,x[11],10,0xbd3af235); II(c,d,a,b,x[2],15,0x2ad7d2bb); II(b,c,d,a,x[9],21,0xeb86d391);
  state[0]+=a; state[1]+=b; state[2]+=c; state[3]+=d;
  #undef F
  #undef G
  #undef H
  #undef I
  #undef ROTATE_LEFT
  #undef FF
  #undef GG
  #undef HH
  #undef II
}
static void blaze_md5_init(blaze_md5_ctx* ctx) {
  ctx->count[0]=ctx->count[1]=0;
  ctx->state[0]=0x67452301; ctx->state[1]=0xefcdab89; ctx->state[2]=0x98badcfe; ctx->state[3]=0x10325476;
}
static void blaze_md5_update(blaze_md5_ctx* ctx, const unsigned char* input, unsigned int len) {
  unsigned int i, index, partLen;
  index = (ctx->count[0] >> 3) & 0x3F;
  if ((ctx->count[0] += (len << 3)) < (len << 3)) ctx->count[1]++;
  ctx->count[1] += (len >> 29);
  partLen = 64 - index;
  if (len >= partLen) {
    memcpy(&ctx->buffer[index], input, partLen);
    blaze_md5_transform(ctx->state, ctx->buffer);
    for (i = partLen; i + 63 < len; i += 64) blaze_md5_transform(ctx->state, &input[i]);
    index = 0;
  } else i = 0;
  memcpy(&ctx->buffer[index], &input[i], len - i);
}
static void blaze_md5_final(unsigned char digest[16], blaze_md5_ctx* ctx) {
  unsigned char bits[8];
  unsigned int index, padLen;
  for (int i=0;i<8;i++) bits[i]=(unsigned char)((ctx->count[i>>2]>>(i&3)*8)&0xFF);
  index=(ctx->count[0]>>3)&0x3F;
  padLen = (index < 56) ? (56 - index) : (120 - index);
  static unsigned char PADDING[64]={0x80};
  blaze_md5_update(ctx, PADDING, padLen);
  blaze_md5_update(ctx, bits, 8);
  for (int i=0;i<16;i++) digest[i]=(unsigned char)((ctx->state[i>>2]>>(i&3)*8)&0xFF);
}
BlazeValue blaze_rt_md5_create(void) {
  blaze_md5_ctx* ctx = calloc(1, sizeof(blaze_md5_ctx));
  blaze_md5_init(ctx);
  return blaze_external_value(BLAZE_EXTERNAL_MD5, ctx);
}
BlazeValue blaze_rt_md5_update(BlazeValue hasher, const char* text) {
  blaze_md5_ctx* ctx = (blaze_md5_ctx*)blaze_external_pointer(&hasher, BLAZE_EXTERNAL_MD5, "blaze_rt_md5_update");
  if (ctx == NULL || text == NULL) return hasher;
  blaze_md5_update(ctx, (const unsigned char*)text, (unsigned int)strlen(text));
  return hasher;
}
BlazeValue blaze_rt_md5_digest(BlazeValue hasher) {
  blaze_md5_ctx* ctx = (blaze_md5_ctx*)blaze_external_pointer(&hasher, BLAZE_EXTERNAL_MD5, "blaze_rt_md5_digest");
  if (ctx == NULL) return blaze_dyn_tagged(blaze_rt_box_string(""));
  unsigned char digest[16];
  blaze_md5_final(digest, ctx);
  /* The digest is written from a table rather than by sixteen calls to
     sprintf: the formatter is general, and what this needs is one nibble of a
     byte at a time. */
  static const char nibbles[] = "0123456789abcdef";
  char* hex = (char*)blaze_rt_dyn_pool_take(33, 1);
  for (int i=0;i<16;i++) { hex[i*2] = nibbles[digest[i] >> 4]; hex[i*2+1] = nibbles[digest[i] & 15]; }
  hex[32]=0;
  return blaze_dyn_tagged(blaze_dyn_text_handle(hex, 32));
}

/* SHA-256 implementation (FIPS 180-4). */
typedef struct { unsigned int state[8]; unsigned long long count; unsigned char buffer[64]; } blaze_sha256_ctx;
static const unsigned int blaze_sha256_k[64] = {
  0x428a2f98u,0x71374491u,0xb5c0fbcfu,0xe9b5dba5u,0x3956c25bu,0x59f111f1u,0x923f82a4u,0xab1c5ed5u,
  0xd807aa98u,0x12835b01u,0x243185beu,0x550c7dc3u,0x72be5d74u,0x80deb1feu,0x9bdc06a7u,0xc19bf174u,
  0xe49b69c1u,0xefbe4786u,0x0fc19dc6u,0x240ca1ccu,0x2de92c6fu,0x4a7484aau,0x5cb0a9dcu,0x76f988dau,
  0x983e5152u,0xa831c66du,0xb00327c8u,0xbf597fc7u,0xc6e00bf3u,0xd5a79147u,0x06ca6351u,0x14292967u,
  0x27b70a85u,0x2e1b2138u,0x4d2c6dfcu,0x53380d13u,0x650a7354u,0x766a0abbu,0x81c2c92eu,0x92722c85u,
  0xa2bfe8a1u,0xa81a664bu,0xc24b8b70u,0xc76c51a3u,0xd192e819u,0xd6990624u,0xf40e3585u,0x106aa070u,
  0x19a4c116u,0x1e376c08u,0x2748774cu,0x34b0bcb5u,0x391c0cb3u,0x4ed8aa4au,0x5b9cca4fu,0x682e6ff3u,
  0x748f82eeu,0x78a5636fu,0x84c87814u,0x8cc70208u,0x90befffau,0xa4506cebu,0xbef9a3f7u,0xc67178f2u
};
#define BLAZE_ROR(x,n) (((x)>>(n))|((x)<<(32-(n))))
static void blaze_sha256_transform(unsigned int state[8], const unsigned char block[64]) {
  unsigned int w[64];
  for (int i=0;i<16;i++) w[i] = ((unsigned int)block[i*4]<<24)|((unsigned int)block[i*4+1]<<16)|((unsigned int)block[i*4+2]<<8)|(unsigned int)block[i*4+3];
  for (int i=16;i<64;i++) {
    unsigned int s0 = BLAZE_ROR(w[i-15],7) ^ BLAZE_ROR(w[i-15],18) ^ (w[i-15]>>3);
    unsigned int s1 = BLAZE_ROR(w[i-2],17) ^ BLAZE_ROR(w[i-2],19) ^ (w[i-2]>>10);
    w[i] = w[i-16] + s0 + w[i-7] + s1;
  }
  unsigned int a=state[0],b=state[1],c=state[2],d=state[3],e=state[4],f=state[5],g=state[6],h=state[7];
  for (int i=0;i<64;i++) {
    unsigned int S1 = BLAZE_ROR(e,6) ^ BLAZE_ROR(e,11) ^ BLAZE_ROR(e,25);
    unsigned int ch = (e&f) ^ (~e&g);
    unsigned int t1 = h + S1 + ch + blaze_sha256_k[i] + w[i];
    unsigned int S0 = BLAZE_ROR(a,2) ^ BLAZE_ROR(a,13) ^ BLAZE_ROR(a,22);
    unsigned int maj = (a&b) ^ (a&c) ^ (b&c);
    unsigned int t2 = S0 + maj;
    h=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
  }
  state[0]+=a; state[1]+=b; state[2]+=c; state[3]+=d; state[4]+=e; state[5]+=f; state[6]+=g; state[7]+=h;
}
static void blaze_sha256_init(blaze_sha256_ctx* ctx) {
  ctx->count = 0;
  ctx->state[0]=0x6a09e667u; ctx->state[1]=0xbb67ae85u; ctx->state[2]=0x3c6ef372u; ctx->state[3]=0xa54ff53au;
  ctx->state[4]=0x510e527fu; ctx->state[5]=0x9b05688cu; ctx->state[6]=0x1f83d9abu; ctx->state[7]=0x5be0cd19u;
}
static void blaze_sha256_update(blaze_sha256_ctx* ctx, const unsigned char* input, size_t len) {
  size_t index = (size_t)(ctx->count & 63);
  ctx->count += (unsigned long long)len;
  size_t i = 0;
  if (index > 0) {
    size_t part = 64 - index;
    if (len < part) { memcpy(&ctx->buffer[index], input, len); return; }
    memcpy(&ctx->buffer[index], input, part);
    blaze_sha256_transform(ctx->state, ctx->buffer);
    i = part;
  }
  for (; i + 63 < len; i += 64) blaze_sha256_transform(ctx->state, &input[i]);
  if (i < len) memcpy(ctx->buffer, &input[i], len - i);
}
static void blaze_sha256_final(unsigned char digest[32], blaze_sha256_ctx* ctx) {
  unsigned long long bits = ctx->count * 8;
  unsigned char pad[72];
  size_t index = (size_t)(ctx->count & 63);
  size_t padLen = index < 56 ? 56 - index : 120 - index;
  memset(pad, 0, sizeof pad);
  pad[0] = 0x80;
  blaze_sha256_update(ctx, pad, padLen);
  unsigned char length[8];
  for (int i=0;i<8;i++) length[i] = (unsigned char)(bits >> (56 - i*8));
  blaze_sha256_update(ctx, length, 8);
  for (int i=0;i<8;i++) {
    digest[i*4] = (unsigned char)(ctx->state[i] >> 24);
    digest[i*4+1] = (unsigned char)(ctx->state[i] >> 16);
    digest[i*4+2] = (unsigned char)(ctx->state[i] >> 8);
    digest[i*4+3] = (unsigned char)(ctx->state[i]);
  }
}
BlazeValue blaze_rt_sha256_create(void) {
  blaze_sha256_ctx* ctx = calloc(1, sizeof(blaze_sha256_ctx));
  blaze_sha256_init(ctx);
  return blaze_external_value(BLAZE_EXTERNAL_SHA256, ctx);
}
BlazeValue blaze_rt_sha256_update(BlazeValue hasher, const char* text) {
  blaze_sha256_ctx* ctx = (blaze_sha256_ctx*)blaze_external_pointer(&hasher, BLAZE_EXTERNAL_SHA256, "blaze_rt_sha256_update");
  if (ctx == NULL || text == NULL) return hasher;
  blaze_sha256_update(ctx, (const unsigned char*)text, strlen(text));
  return hasher;
}
BlazeValue blaze_rt_sha256_digest(BlazeValue hasher) {
  blaze_sha256_ctx* ctx = (blaze_sha256_ctx*)blaze_external_pointer(&hasher, BLAZE_EXTERNAL_SHA256, "blaze_rt_sha256_digest");
  if (ctx == NULL) return blaze_dyn_tagged(blaze_rt_box_string(""));
  unsigned char digest[32];
  blaze_sha256_final(digest, ctx);
  static const char nibbles[] = "0123456789abcdef";
  char* hex = (char*)blaze_rt_dyn_pool_take(65, 1);
  for (int i=0;i<32;i++) { hex[i*2] = nibbles[digest[i] >> 4]; hex[i*2+1] = nibbles[digest[i] & 15]; }
  hex[64]=0;
  return blaze_dyn_tagged(blaze_dyn_text_handle(hex, 64));
}

/*
 * Date.parse: an ISO-8601 date text read as the milliseconds since the epoch
 * it names, NaN where the text names no date. The calendar is the proleptic
 * Gregorian one over the whole text and the arithmetic is Howard Hinnant's
 * days-from-civil, so no timezone is asked of the host: the zone the text
 * ends in is what its UTC answer hangs from.
 */
static long long blaze_days_from_civil(long long y, int m, int d) {
  y -= m <= 2;
  long long era = (y >= 0 ? y : y - 399) / 400;
  int yoe = (int)(y - era * 400);
  int doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  int doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + doe - 719468;
}

static int blaze_digit(const char* text, int at) {
  if (text[at] < '0' || text[at] > '9') return -1;
  return text[at] - '0';
}

double blaze_rt_date_parse(const char* text) {
  if (text == NULL) return 0.0 / 0.0;
  int year = 0, month = 0, day = 0;
  for (int i = 0; i < 4; i++) {
    int d = blaze_digit(text, i);
    if (d < 0) return 0.0 / 0.0;
    year = year * 10 + d;
  }
  if (text[4] != '-') return 0.0 / 0.0;
  for (int i = 0; i < 2; i++) {
    int d = blaze_digit(text, 5 + i);
    if (d < 0) return 0.0 / 0.0;
    month = month * 10 + d;
  }
  if (text[7] != '-') return 0.0 / 0.0;
  for (int i = 0; i < 2; i++) {
    int d = blaze_digit(text, 8 + i);
    if (d < 0) return 0.0 / 0.0;
    day = day * 10 + d;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return 0.0 / 0.0;
  long long millis = 0;
  int at = 10;
  if (text[at] == 'T' || text[at] == ' ') {
    at += 1;
    int hour = 0, minute = 0, second = 0;
    for (int i = 0; i < 2; i++) {
      int d = blaze_digit(text, at + i);
      if (d < 0) return 0.0 / 0.0;
      hour = hour * 10 + d;
    }
    if (text[at + 2] != ':') return 0.0 / 0.0;
    for (int i = 0; i < 2; i++) {
      int d = blaze_digit(text, at + 3 + i);
      if (d < 0) return 0.0 / 0.0;
      minute = minute * 10 + d;
    }
    if (hour > 23 || minute > 59) return 0.0 / 0.0;
    at += 5;
    if (text[at] == ':') {
      for (int i = 0; i < 2; i++) {
        int d = blaze_digit(text, at + 1 + i);
        if (d < 0) return 0.0 / 0.0;
        second = second * 10 + d;
      }
      if (second > 60) return 0.0 / 0.0;
      at += 3;
    }
    if (text[at] == '.') {
      at += 1;
      long long frac = 0;
      int digits = 0;
      while (blaze_digit(text, at) >= 0 && digits < 3) {
        frac = frac * 10 + blaze_digit(text, at);
        at += 1;
        digits += 1;
      }
      while (blaze_digit(text, at) >= 0) at += 1;
      if (digits == 0) return 0.0 / 0.0;
      for (int i = digits; i < 3; i++) frac *= 10;
      millis += frac;
    }
    long long offset = 0;
    if (text[at] == '+' || text[at] == '-') {
      int sign = text[at] == '+' ? 1 : -1;
      int offHour = 0, offMinute = 0;
      for (int i = 0; i < 2; i++) {
        int d = blaze_digit(text, at + 1 + i);
        if (d < 0) return 0.0 / 0.0;
        offHour = offHour * 10 + d;
      }
      if (text[at + 3] == ':') {
        for (int i = 0; i < 2; i++) {
          int d = blaze_digit(text, at + 4 + i);
          if (d < 0) return 0.0 / 0.0;
          offMinute = offMinute * 10 + d;
        }
        at += 6;
      } else {
        for (int i = 0; i < 2; i++) {
          int d = blaze_digit(text, at + 3 + i);
          if (d < 0) return 0.0 / 0.0;
          offMinute = offMinute * 10 + d;
        }
        at += 5;
      }
      offset = sign * (offHour * 60 + offMinute) * 60000LL;
    } else if (text[at] == 'Z' || text[at] == 'z') {
      at += 1;
    } else if (text[at] != 0) {
      return 0.0 / 0.0;
    }
    millis += (long long)((hour * 60 + minute) * 60 + second) * 1000LL - offset;
  }
  if (text[at] != 0) return 0.0 / 0.0;
  return (double)(blaze_days_from_civil(year, month, day) * 86400000LL + millis);
}

void blaze_error_clear(void);
void blaze_error_set(const char* message);
double blaze_had_error(void);
const char* blaze_last_error(void);

/* Promises.

   A promise is the value an async function answers and what await reads. A
   compiled program runs a function's body when the function is called, so a
   promise made here is settled by the time the call returns: what is left for
   the runtime is to carry the value it was settled with, which is a number, a
   string, nothing, or a dynamic value the program holds, and to carry the
   message when it was rejected.

   The payload is tagged rather than boxed, because a number is what most
   promises carry and boxing one would allocate for every async call. A value
   read dynamically is the box the runtime already holds it in. */
typedef enum { BLAZE_PROMISE_NUMBER, BLAZE_PROMISE_TEXT, BLAZE_PROMISE_NULL, BLAZE_PROMISE_VALUE } blaze_promise_kind;
typedef struct {
  int settled;
  int failed;
  blaze_promise_kind kind;
  double value;
  const char* text;
  const char* message;
} blaze_promise;
/* Every promise crossing a boundary is a tagged external handle. The pointer
   is kept in the registry entry, and the one lookup here validates its type
   and generation before anything reads the promise it names. */
static blaze_promise* blaze_promise_of(BlazeValue handle, const char* operation) {
  return (blaze_promise*)blaze_external_pointer(&handle, BLAZE_EXTERNAL_PROMISE, operation);
}

BlazeValue blaze_promise_new(void) {
  blaze_promise* p = malloc(sizeof(blaze_promise));
  if (p == NULL) {
    fprintf(stderr, "blaze: out of memory making a promise\\n");
    exit(2);
  }
  p->settled = 0;
  p->failed = 0;
  p->kind = BLAZE_PROMISE_NULL;
  p->value = 0.0;
  p->text = NULL;
  p->message = NULL;
  return blaze_external_value(BLAZE_EXTERNAL_PROMISE, p);
}
void blaze_promise_resolve(BlazeValue handle, double value) { blaze_promise* p = blaze_promise_of(handle, "blaze_promise_resolve"); if (!p) return; p->settled = 1; p->failed = 0; p->kind = BLAZE_PROMISE_NUMBER; p->value = value; p->text = NULL; p->message = NULL; }
void blaze_promise_resolve_text(BlazeValue handle, const char* value) { blaze_promise* p = blaze_promise_of(handle, "blaze_promise_resolve_text"); if (!p) return; p->settled = 1; p->failed = 0; p->kind = BLAZE_PROMISE_TEXT; p->value = 0.0; p->text = value; p->message = NULL; }
void blaze_promise_resolve_null(BlazeValue handle) { blaze_promise* p = blaze_promise_of(handle, "blaze_promise_resolve_null"); if (!p) return; p->settled = 1; p->failed = 0; p->kind = BLAZE_PROMISE_NULL; p->value = 0.0; p->text = NULL; p->message = NULL; }
void blaze_promise_resolve_value(BlazeValue handle, double value) {
  blaze_promise* p = blaze_promise_of(handle, "blaze_promise_resolve_value");
  if (!p) return;
  /* Resolving a promise with another promise adopts it: the source language
     settles a promise with the state of the promise it was given, so a caller
     that awaits this one reads the value the inner one carries. */
  const BlazeValue carried = blaze_value_from_dynamic(value);
  if (carried.tag == BLAZE_VALUE_EXTERNAL && carried.kind == BLAZE_EXTERNAL_PROMISE) {
    blaze_promise* inner = blaze_promise_of(carried, "blaze_promise_resolve_value");
    if (inner != NULL && inner != p) {
      p->settled = inner->settled;
      p->failed = inner->failed;
      p->kind = inner->kind;
      p->value = inner->value;
      p->text = inner->text;
      p->message = inner->message;
      if (p->failed) blaze_error_set(p->message);
      return;
    }
  }
  p->settled = 1;
  p->failed = 0;
  p->kind = BLAZE_PROMISE_VALUE;
  p->value = value;
  p->text = NULL;
  p->message = NULL;
}
void blaze_promise_reject(BlazeValue handle, const char* message) { blaze_promise* p = blaze_promise_of(handle, "blaze_promise_reject"); if (!p) return; p->settled = 1; p->failed = 1; p->kind = BLAZE_PROMISE_NULL; p->value = 0.0/0.0; p->text = NULL; p->message = message; blaze_error_set(message); }
double blaze_promise_await(BlazeValue promise) {
  /* A value that is not a promise is awaited as itself: an async function that
     already returned a settled number is not awaited a second time. A promise
     that carries another promise is awaited through it, because a promise
     resolved with a promise settles with the value the inner one carries. */
  for (;;) {
    if (promise.tag != BLAZE_VALUE_EXTERNAL || promise.kind != BLAZE_EXTERNAL_PROMISE) return blaze_value_number_of(&promise);
    blaze_promise* p = blaze_promise_of(promise, "blaze_promise_await");
    if (!p) return 0.0;
    if (p->failed) { blaze_error_set(p->message); return 0.0; }
    if (p->kind == BLAZE_PROMISE_VALUE) {
      const BlazeValue carried = blaze_value_from_dynamic(p->value);
      if (carried.tag == BLAZE_VALUE_EXTERNAL && carried.kind == BLAZE_EXTERNAL_PROMISE) { promise = carried; continue; }
      return blaze_rt_to_number(blaze_dynamic_from_value(carried));
    }
    if (p->kind == BLAZE_PROMISE_TEXT) return blaze_rt_to_number(blaze_rt_box_string(p->text));
    return p->value;
  }
}
const char* blaze_promise_await_text(BlazeValue promise) {
  for (;;) {
    if (promise.tag != BLAZE_VALUE_EXTERNAL || promise.kind != BLAZE_EXTERNAL_PROMISE) return blaze_rt_to_text(promise);
    blaze_promise* p = blaze_promise_of(promise, "blaze_promise_await_text");
    if (!p) return "";
    if (p->failed) { blaze_error_set(p->message); return ""; }
    if (p->kind == BLAZE_PROMISE_TEXT) return p->text ? p->text : "";
    if (p->kind == BLAZE_PROMISE_VALUE) {
      const BlazeValue carried = blaze_value_from_dynamic(p->value);
      if (carried.tag == BLAZE_VALUE_EXTERNAL && carried.kind == BLAZE_EXTERNAL_PROMISE) { promise = carried; continue; }
      return blaze_rt_to_text(carried);
    }
    if (p->kind == BLAZE_PROMISE_NUMBER) return blaze_rt_to_text(blaze_value_number(p->value));
    return "";
  }
}
BlazeValue blaze_promise_await_value(BlazeValue promise) {
  for (;;) {
    if (promise.tag != BLAZE_VALUE_EXTERNAL || promise.kind != BLAZE_EXTERNAL_PROMISE) return promise;
    blaze_promise* p = blaze_promise_of(promise, "blaze_promise_await_value");
    if (!p) return blaze_dyn_tagged(blaze_rt_box_null());
    if (p->failed) { blaze_error_set(p->message); return blaze_dyn_tagged(blaze_rt_box_null()); }
    if (p->kind == BLAZE_PROMISE_VALUE) {
      const BlazeValue carried = blaze_value_from_dynamic(p->value);
      if (carried.tag == BLAZE_VALUE_EXTERNAL && carried.kind == BLAZE_EXTERNAL_PROMISE) { promise = carried; continue; }
      return carried;
    }
    if (p->kind == BLAZE_PROMISE_TEXT) return blaze_dyn_tagged(blaze_rt_box_string(p->text));
    if (p->kind == BLAZE_PROMISE_NUMBER) return blaze_value_number(p->value);
    return blaze_dyn_tagged(blaze_rt_box_null());
  }
}
void blaze_promise_await_nothing(BlazeValue promise) {
  for (;;) {
    if (promise.tag != BLAZE_VALUE_EXTERNAL || promise.kind != BLAZE_EXTERNAL_PROMISE) return;
    blaze_promise* p = blaze_promise_of(promise, "blaze_promise_await_nothing");
    if (!p) return;
    if (p->failed) { blaze_error_set(p->message); return; }
    if (p->kind != BLAZE_PROMISE_VALUE) return;
    const BlazeValue carried = blaze_value_from_dynamic(p->value);
    if (carried.tag != BLAZE_VALUE_EXTERNAL || carried.kind != BLAZE_EXTERNAL_PROMISE) return;
    promise = carried;
  }
}
BlazeValue blaze_promise_resolved_number(double value) { BlazeValue p = blaze_promise_new(); blaze_promise_resolve(p, value); return p; }
BlazeValue blaze_promise_resolved_text(const char* value) { BlazeValue p = blaze_promise_new(); blaze_promise_resolve_text(p, value); return p; }
BlazeValue blaze_promise_resolved_null(void) { BlazeValue p = blaze_promise_new(); blaze_promise_resolve_null(p); return p; }
BlazeValue blaze_promise_resolved_value(double value) {
  const BlazeValue carried = blaze_value_from_dynamic(value);
  if (carried.tag == BLAZE_VALUE_EXTERNAL && carried.kind == BLAZE_EXTERNAL_PROMISE) return carried;
  BlazeValue p = blaze_promise_new();
  blaze_promise_resolve_value(p, value);
  return p;
}
BlazeValue blaze_promise_rejected(const char* message) { BlazeValue p = blaze_promise_new(); blaze_promise_reject(p, message); return p; }
/* A promise a body settles on its way out: a failure left pending rejects it. */
static BlazeValue blaze_promise_failed_with(const char* message) {
  BlazeValue p = blaze_promise_new();
  blaze_promise* held = blaze_promise_of(p, "blaze_promise_failed_with");
  held->settled = 1;
  held->failed = 1;
  held->kind = BLAZE_PROMISE_NULL;
  held->value = 0.0/0.0;
  held->message = message;
  return p;
}
BlazeValue blaze_promise_settled_number(double value) { if (blaze_had_error()) return blaze_promise_failed_with(blaze_last_error()); return blaze_promise_resolved_number(value); }
BlazeValue blaze_promise_settled_text(const char* value) { if (blaze_had_error()) return blaze_promise_failed_with(blaze_last_error()); return blaze_promise_resolved_text(value); }
BlazeValue blaze_promise_settled_null(void) { if (blaze_had_error()) return blaze_promise_failed_with(blaze_last_error()); return blaze_promise_resolved_null(); }
BlazeValue blaze_promise_settled_value(double value) { if (blaze_had_error()) return blaze_promise_failed_with(blaze_last_error()); return blaze_promise_resolved_value(value); }
int blaze_promise_failed(BlazeValue handle) { blaze_promise* p = blaze_promise_of(handle, "blaze_promise_failed"); return p ? p->failed : 0; }
const char* blaze_promise_message(BlazeValue handle) { blaze_promise* p = blaze_promise_of(handle, "blaze_promise_message"); return p ? p->message : NULL; }
void blaze_promise_set_current(BlazeValue promise) { blaze_current_promise = promise; }
void blaze_promise_clear_current(void) { blaze_current_promise = blaze_value_null(); }
void blaze_promise_resolve_current(double value) { if ((blaze_current_promise.tag == BLAZE_VALUE_EXTERNAL && blaze_current_promise.kind == BLAZE_EXTERNAL_PROMISE)) blaze_promise_resolve(blaze_current_promise, value); }
void blaze_promise_resolve_current_text(const char* value) { if ((blaze_current_promise.tag == BLAZE_VALUE_EXTERNAL && blaze_current_promise.kind == BLAZE_EXTERNAL_PROMISE)) blaze_promise_resolve_text(blaze_current_promise, value); }
void blaze_promise_resolve_current_null(void) { if ((blaze_current_promise.tag == BLAZE_VALUE_EXTERNAL && blaze_current_promise.kind == BLAZE_EXTERNAL_PROMISE)) blaze_promise_resolve_null(blaze_current_promise); }
void blaze_promise_resolve_current_value(double value) { if ((blaze_current_promise.tag == BLAZE_VALUE_EXTERNAL && blaze_current_promise.kind == BLAZE_EXTERNAL_PROMISE)) blaze_promise_resolve_value(blaze_current_promise, value); }
void blaze_promise_reject_current(const char* message) { if ((blaze_current_promise.tag == BLAZE_VALUE_EXTERNAL && blaze_current_promise.kind == BLAZE_EXTERNAL_PROMISE)) blaze_promise_reject(blaze_current_promise, message); }
BlazeValue blaze_current_promise = { 0, 0, 0 };
static int blaze_error_flag = 0;
static const char* blaze_error_message = NULL;
void blaze_error_clear(void) { blaze_error_flag = 0; blaze_error_message = NULL; }
void blaze_error_set(const char* message) { blaze_error_flag = 1; blaze_error_message = message; }
double blaze_had_error(void) { return blaze_error_flag ? 1.0 : 0.0; }
const char* blaze_last_error(void) { return blaze_error_message; }

${U256_KERNEL}
${I256_KERNEL}

typedef struct {
  char* data;
  size_t length;
  size_t capacity;
} blaze_run_buffer;
static int blaze_exit_status = 0;
static int blaze_dir_name_compare(const void* left, const void* right) {
  return strcmp(*(const char* const*)left, *(const char* const*)right);
}
static size_t blaze_json_escape(char* out, const char* data, size_t length) {
  size_t at = 0;
  for (size_t index = 0; index < length; index += 1) {
    const unsigned char byte = (unsigned char)data[index];
    if (byte == '"' || byte == '\\\\') {
      out[at++] = '\\\\';
      out[at++] = (char)byte;
    } else if (byte < 0x20) {
      at += (size_t)sprintf(out + at, "\\\\u%04x", (unsigned int)byte);
    } else {
      out[at++] = (char)byte;
    }
  }
  return at;
}
static int blaze_run_buffer_init(blaze_run_buffer* buffer) {
  buffer->capacity = 4096;
  buffer->length = 0;
  buffer->data = (char*)malloc(buffer->capacity);
  if (buffer->data == NULL) return 0;
  buffer->data[0] = 0;
  return 1;
}
static int blaze_run_buffer_add(blaze_run_buffer* buffer, const char* data, size_t length) {
  if (buffer->data == NULL) return 0;
  if (buffer->length + length + 1 > buffer->capacity) {
    size_t capacity = buffer->capacity;
    while (capacity < buffer->length + length + 1) capacity *= 2;
    char* grown = (char*)realloc(buffer->data, capacity);
    if (grown == NULL) return 0;
    buffer->data = grown;
    buffer->capacity = capacity;
  }
  memcpy(buffer->data + buffer->length, data, length);
  buffer->length += length;
  buffer->data[buffer->length] = 0;
  return 1;
}
static double blaze_monotonic_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (double)now.tv_sec * 1000.0 + (double)now.tv_nsec / 1000000.0;
}
static int blaze_remove_tree(const char* path) {
  struct stat info;
  if (lstat(path, &info) != 0) return 1;
  if (!S_ISDIR(info.st_mode)) return remove(path) == 0;
  DIR* dir = opendir(path);
  if (dir == NULL) return 0;
  struct dirent* entry;
  int done = 1;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    char full[4096];
    snprintf(full, sizeof full, "%s/%s", path, entry->d_name);
    if (!blaze_remove_tree(full)) done = 0;
  }
  closedir(dir);
  if (done) done = rmdir(path) == 0;
  return done;
}
const char* blaze_rt_cwd(void) {
  char buffer[4096];
  if (getcwd(buffer, sizeof buffer) == NULL) return blaze_rt_string_new((const unsigned char*)".", 1);
  return blaze_rt_string_new((const unsigned char*)buffer, strlen(buffer));
}
const char* blaze_rt_date_iso(double milliseconds) {
  if (isnan(milliseconds)) return blaze_rt_string_new((const unsigned char*)"Invalid Date", 12);
  /* The second and the millisecond are the integer division and its rest, so
     the runtime carries no dependency on the maths library for a stamp. A
     negative rest is moved into the second before it, which is the date the
     same number names. */
  long long whole = (long long)milliseconds;
  long long seconds = whole / 1000;
  long long millis = whole % 1000;
  if (millis < 0) {
    millis += 1000;
    seconds -= 1;
  }
  time_t at = (time_t)seconds;
  struct tm parts;
  gmtime_r(&at, &parts);
  char text[48];
  size_t written = strftime(text, sizeof text, "%Y-%m-%dT%H:%M:%S", &parts);
  written += snprintf(text + written, sizeof text - written, ".%03lldZ", millis);
  return blaze_rt_string_new((const unsigned char*)text, written);
}
const char* blaze_rt_dir_list(const char* path) {
  static const char* empty = "[]";
  if (path == NULL) return blaze_rt_string_new((const unsigned char*)empty, 2);
  DIR* dir = opendir(path);
  if (dir == NULL) return blaze_rt_string_new((const unsigned char*)empty, 2);
  size_t count = 0, capacity = 16;
  char** names = (char**)malloc(capacity * sizeof(char*));
  if (names == NULL) { closedir(dir); return blaze_rt_string_new((const unsigned char*)empty, 2); }
  struct dirent* entry;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    if (count == capacity) {
      capacity *= 2;
      char** grown = (char**)realloc(names, capacity * sizeof(char*));
      if (grown == NULL) break;
      names = grown;
    }
    const size_t length = strlen(entry->d_name);
    names[count] = (char*)malloc(length + 1);
    if (names[count] == NULL) break;
    memcpy(names[count], entry->d_name, length + 1);
    count += 1;
  }
  closedir(dir);
  qsort(names, count, sizeof(char*), blaze_dir_name_compare);
  size_t total = 3;
  for (size_t at = 0; at < count; at += 1) total += strlen(names[at]) * 6 + 48;
  char* out = (char*)malloc(total);
  if (out == NULL) {
    for (size_t at = 0; at < count; at += 1) free(names[at]);
    free(names);
    return blaze_rt_string_new((const unsigned char*)empty, 2);
  }
  size_t written = 0;
  out[written++] = '[';
  for (size_t at = 0; at < count; at += 1) {
    if (at > 0) out[written++] = ',';
    memcpy(out + written, "{\\"name\\":\\"", 9);
    written += 9;
    const char* name = names[at];
    for (size_t c = 0; name[c] != 0; c += 1) {
      const unsigned char byte = (unsigned char)name[c];
      if (byte == '"' || byte == '\\\\') {
        out[written++] = '\\\\';
        out[written++] = (char)byte;
      } else if (byte < 0x20) {
        written += (size_t)sprintf(out + written, "\\\\u%04x", (unsigned int)byte);
      } else {
        out[written++] = (char)byte;
      }
    }
    memcpy(out + written, "\\",\\"kind\\":", 9);
    written += 9;
    char full[4096];
    snprintf(full, sizeof full, "%s/%s", path, name);
    struct stat info;
    int kind = 0;
    if (stat(full, &info) == 0) kind = S_ISDIR(info.st_mode) ? 2 : (S_ISREG(info.st_mode) ? 1 : 3);
    written += (size_t)sprintf(out + written, "%d}", kind);
    free(names[at]);
  }
  free(names);
  out[written++] = ']';
  char* answer = blaze_rt_string_new((const unsigned char*)out, written);
  free(out);
  return answer;
}
double blaze_rt_exit_code(void) {
  return (double)blaze_exit_status;
}
double blaze_rt_file_append(const char* path, const char* text) {
  if (path == NULL) return 0.0;
  FILE* f = fopen(path, "a");
  if (!f) return 0.0;
  const size_t length = text == NULL ? 0 : blaze_rt_text_length(text);
  const size_t written = length == 0 ? 0 : fwrite(text, 1, length, f);
  fclose(f);
  return (double)written;
}
const char* blaze_rt_file_read_text(const char* path, const char* mode) {
  /* A read that cannot open is the empty text and raises nothing, which is
     what the service promises; the host adapter decides whether absence is a
     refusal. The bytes keep their count, zero bytes included. */
  if (path == NULL) return blaze_rt_string_new((const unsigned char*)"", 0);
  FILE* f = fopen(path, "rb");
  if (!f) return blaze_rt_string_new((const unsigned char*)"", 0);
  size_t cap = 4096, len = 0;
  char* buf = (char*)malloc(cap);
  if (!buf) { fclose(f); blaze_rt_raise("out of memory"); return blaze_rt_string_new((const unsigned char*)"", 0); }
  for (;;) {
    if (len == cap) {
      size_t grown_cap = cap * 2;
      char* grown = (char*)realloc(buf, grown_cap);
      if (!grown) { free(buf); fclose(f); blaze_rt_raise("out of memory"); return blaze_rt_string_new((const unsigned char*)"", 0); }
      buf = grown;
      cap = grown_cap;
    }
    size_t got = fread(buf + len, 1, cap - len, f);
    len += got;
    if (got == 0) break;
    if (feof(f)) break;
  }
  fclose(f);
  const char* answer = blaze_rt_string_new((const unsigned char*)buf, len);
  free(buf);
  return answer;
}
const char* blaze_rt_host_architecture(void) {
#if defined(__x86_64__) || defined(_M_X64)
  static const char* name = "x64";
#elif defined(__aarch64__) || defined(_M_ARM64)
  static const char* name = "arm64";
#elif defined(__i386__)
  static const char* name = "ia32";
#else
  static const char* name = "unknown";
#endif
  return blaze_rt_string_new((const unsigned char*)name, strlen(name));
}
double blaze_rt_length(BlazeValue value) {
  // How long a value is, whichever of the runtime's shapes it has: a dynamic
  // array or object counts its items, a dictionary or record counts its
  // fields, and a text counts its code points. A value that is none of them
  // is as long as nothing.
  if (value.tag == BLAZE_VALUE_HANDLE && value.kind == BLAZE_HANDLE_STRING) {
    // A boxed text's entry holds the byte count itself; a managed string's
    // entry holds the count beside the terminator it owns.
    blaze_dyn* boxed = blaze_dyn_lookup(blaze_dyn_untagged(value));
    if (boxed != NULL && boxed->kind == BLAZE_DYN_TEXT) return (double)boxed->count;
    return (double)blaze_registry_length(&value, BLAZE_HANDLE_STRING, "blaze_rt_length") - 1;
  }
  if (value.tag != BLAZE_VALUE_HANDLE) return 0.0;
  if (value.kind == BLAZE_HANDLE_ARRAY || value.kind == BLAZE_HANDLE_OBJECT) {
    blaze_dyn* d = blaze_dyn_lookup(blaze_dyn_untagged(value));
    return d == NULL ? 0.0 : (double)d->count;
  }
  if (value.kind == BLAZE_HANDLE_DICTIONARY) return blaze_rt_dict_len(value);
  return 0.0;
}
double blaze_rt_path_exists(const char* path) {
  if (path == NULL) return 0.0;
  return access(path, F_OK) == 0 ? 1.0 : 0.0;
}
double blaze_rt_path_kind(const char* path) {
  struct stat info;
  if (path == NULL || stat(path, &info) != 0) return 0.0;
  if (S_ISDIR(info.st_mode)) return 2.0;
  if (S_ISREG(info.st_mode)) return 1.0;
  return 3.0;
}
double blaze_rt_path_remove(const char* path, double recursive) {
  if (path == NULL) return 0.0;
  if (recursive != 0.0) return blaze_remove_tree(path) ? 1.0 : 0.0;
  if (lstat(path, &(struct stat){0}) != 0) return 1.0;
  return remove(path) == 0 ? 1.0 : 0.0;
}
double blaze_rt_path_rename(const char* from, const char* to) {
  if (from == NULL || to == NULL) return 0.0;
  return rename(from, to) == 0 ? 1.0 : 0.0;
}
const char* blaze_rt_process_run(const char* command, const char* input, double timeout_ms, const char* cwd) {
  static const char* empty = "{\\"code\\":-1,\\"signal\\":0,\\"timedOut\\":0,\\"overflow\\":0,\\"stdout\\":\\"\\",\\"stderr\\":\\"\\"}";
  // A child that exits before it reads all of its input closes the pipe, and
  // the write that follows would end this process too unless the signal is
  // ignored for the run and restored afterwards.
  void (*previous_pipe)(int) = signal(SIGPIPE, SIG_IGN);
  blaze_run_buffer out, err;
  if (!blaze_run_buffer_init(&out) || !blaze_run_buffer_init(&err)) {
    if (out.data != NULL) free(out.data);
    if (err.data != NULL) free(err.data);
    signal(SIGPIPE, previous_pipe);
    return blaze_rt_string_new((const unsigned char*)empty, strlen(empty));
  }
  int out_pipe[2] = {-1, -1}, err_pipe[2] = {-1, -1}, in_pipe[2] = {-1, -1};
  int spawn_failed = command == NULL || pipe(out_pipe) != 0 || pipe(err_pipe) != 0 || pipe(in_pipe) != 0;
  const double deadline = timeout_ms > 0.0 ? blaze_monotonic_ms() + timeout_ms : 0.0;
  pid_t pid = -1;
  if (!spawn_failed) {
    pid = fork();
    if (pid == 0) {
      signal(SIGPIPE, SIG_DFL);
      dup2(in_pipe[0], STDIN_FILENO);
      dup2(out_pipe[1], STDOUT_FILENO);
      dup2(err_pipe[1], STDERR_FILENO);
      close(in_pipe[0]); close(in_pipe[1]);
      close(out_pipe[0]); close(out_pipe[1]);
      close(err_pipe[0]); close(err_pipe[1]);
      if (cwd != NULL && cwd[0] != 0) chdir(cwd);
      execl("/bin/sh", "sh", "-c", command, (char*)NULL);
      _exit(127);
    }
    if (pid < 0) spawn_failed = 1;
  }
  if (spawn_failed) {
    if (out_pipe[0] >= 0) close(out_pipe[0]);
    if (out_pipe[1] >= 0) close(out_pipe[1]);
    if (err_pipe[0] >= 0) close(err_pipe[0]);
    if (err_pipe[1] >= 0) close(err_pipe[1]);
    if (in_pipe[0] >= 0) close(in_pipe[0]);
    if (in_pipe[1] >= 0) close(in_pipe[1]);
  } else {
    close(in_pipe[0]); in_pipe[0] = -1;
    close(out_pipe[1]); out_pipe[1] = -1;
    close(err_pipe[1]); err_pipe[1] = -1;
    fcntl(out_pipe[0], F_SETFL, O_NONBLOCK);
    fcntl(err_pipe[0], F_SETFL, O_NONBLOCK);
    fcntl(in_pipe[1], F_SETFL, O_NONBLOCK);
    const char* text = input != NULL ? input : "";
    const size_t text_length = input != NULL ? blaze_rt_text_length(input) : 0;
    size_t written = 0;
    int out_open = 1, err_open = 1, in_open = text_length > 0;
    if (!in_open) { close(in_pipe[1]); in_pipe[1] = -1; }
    int timed_out = 0, overflow = 0;
    while (out_open || err_open || in_open) {
      struct pollfd fds[3];
      int count = 0, out_at = -1, err_at = -1, in_at = -1;
      if (out_open) { fds[count].fd = out_pipe[0]; fds[count].events = POLLIN; fds[count].revents = 0; out_at = count; count += 1; }
      if (err_open) { fds[count].fd = err_pipe[0]; fds[count].events = POLLIN; fds[count].revents = 0; err_at = count; count += 1; }
      if (in_open) { fds[count].fd = in_pipe[1]; fds[count].events = POLLOUT; fds[count].revents = 0; in_at = count; count += 1; }
      int wait = -1;
      if (timeout_ms > 0.0) {
        const double remaining = deadline - blaze_monotonic_ms();
        if (remaining <= 0.0) { timed_out = 1; break; }
        wait = (int)remaining;
        if (wait < 1) wait = 1;
      }
      const int ready = poll(fds, (nfds_t)count, wait);
      if (ready < 0) {
        if (errno == EINTR) continue;
        break;
      }
      if (ready == 0 && timeout_ms > 0.0) { timed_out = 1; break; }
      if (out_at >= 0 && (fds[out_at].revents & (POLLIN | POLLHUP | POLLERR))) {
        char chunk[65536];
        const ssize_t got = read(out_pipe[0], chunk, sizeof chunk);
        if (got > 0) {
          if (!blaze_run_buffer_add(&out, chunk, (size_t)got)) overflow = 1;
        } else if (got == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
          close(out_pipe[0]); out_pipe[0] = -1; out_open = 0;
        }
      }
      if (err_at >= 0 && (fds[err_at].revents & (POLLIN | POLLHUP | POLLERR))) {
        char chunk[65536];
        const ssize_t got = read(err_pipe[0], chunk, sizeof chunk);
        if (got > 0) {
          if (!blaze_run_buffer_add(&err, chunk, (size_t)got)) overflow = 1;
        } else if (got == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
          close(err_pipe[0]); err_pipe[0] = -1; err_open = 0;
        }
      }
      if (in_at >= 0 && (fds[in_at].revents & (POLLERR | POLLHUP | POLLNVAL))) {
        close(in_pipe[1]); in_pipe[1] = -1; in_open = 0;
      } else if (in_at >= 0 && (fds[in_at].revents & POLLOUT)) {
        const size_t remaining = text_length - written;
        const size_t chunk = remaining > 16384 ? 16384 : remaining;
        const ssize_t put = write(in_pipe[1], text + written, chunk);
        if (put > 0) written += (size_t)put;
        if (written >= text_length) {
          close(in_pipe[1]); in_pipe[1] = -1; in_open = 0;
        } else if (put < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
          close(in_pipe[1]); in_pipe[1] = -1; in_open = 0;
        }
      }
      if (overflow) break;
    }
    if (out_pipe[0] >= 0) close(out_pipe[0]);
    if (err_pipe[0] >= 0) close(err_pipe[0]);
    if (in_pipe[1] >= 0) close(in_pipe[1]);
    if (timed_out || overflow) kill(pid, SIGKILL);
    int status = 0;
    waitpid(pid, &status, 0);
    const int code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    const int signal_number = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
    const size_t capacity = 6 * (out.length + err.length) + 512;
    char* json = (char*)malloc(capacity);
    if (json == NULL) {
      free(out.data); free(err.data);
      signal(SIGPIPE, previous_pipe);
      return blaze_rt_string_new((const unsigned char*)empty, strlen(empty));
    }
    size_t at = 0;
    at += (size_t)sprintf(
      json + at,
      "{\\"code\\":%d,\\"signal\\":%d,\\"timedOut\\":%d,\\"overflow\\":%d,\\"stdout\\":\\"",
      code, signal_number, timed_out, overflow);
    at += blaze_json_escape(json + at, out.data != NULL ? out.data : "", out.length);
    memcpy(json + at, "\\",\\"stderr\\":\\"", 12);
    at += 12;
    at += blaze_json_escape(json + at, err.data != NULL ? err.data : "", err.length);
    memcpy(json + at, "\\"}", 2);
    at += 2;
    const char* answer = blaze_rt_string_new((const unsigned char*)json, at);
    free(json); free(out.data); free(err.data);
    signal(SIGPIPE, previous_pipe);
    return answer;
  }
  free(out.data);
  free(err.data);
  signal(SIGPIPE, previous_pipe);
  return blaze_rt_string_new((const unsigned char*)empty, strlen(empty));
}
const char* blaze_rt_read_line(void) {
  char buffer[4096];
  if (fgets(buffer, sizeof buffer, stdin) == NULL) return blaze_rt_string_new((const unsigned char*)"", 0);
  size_t length = strlen(buffer);
  while (length > 0 && (buffer[length - 1] == '\\n' || buffer[length - 1] == '\\r')) length -= 1;
  return blaze_rt_string_new((const unsigned char*)buffer, length);
}
double blaze_rt_set_exit_code(double code) {
  blaze_exit_status = (int)code;
  return code;
}
double blaze_rt_stream_is_tty(double stream) {
  const int descriptor = stream == 2.0 ? STDERR_FILENO : STDOUT_FILENO;
  return isatty(descriptor) ? 1.0 : 0.0;
}
/* Handle-taking forms for callers that carry a value as the bits of a double. */
BlazeValue blaze_rt_json_parse_from_handle(double handle) {
  return blaze_rt_json_parse(blaze_value_from_dynamic(handle));
}
double blaze_rt_json_parse_handle(double text) {
  return blaze_dynamic_from_value(blaze_rt_json_parse(blaze_value_from_dynamic(text)));
}
BlazeValue blaze_rt_object_copy_from_handle(double handle) {
  return blaze_rt_object_copy(blaze_value_from_dynamic(handle));
}
BlazeValue blaze_rt_clone_from_handle(double handle) {
  return blaze_rt_clone(blaze_value_from_dynamic(handle));
}
BlazeValue blaze_rt_object_set_text_from_handle(double handle, const char* field, const char* value) {
  return blaze_rt_object_set_text(blaze_value_from_dynamic(handle), field, value);
}
BlazeValue blaze_rt_object_set_ref_from_handle(double handle, const char* field, BlazeValue value) {
  return blaze_rt_object_set_ref(blaze_value_from_dynamic(handle), field, value);
}
BlazeValue blaze_rt_object_set_ref_from_handles(double handle, const char* field, double value) {
  return blaze_rt_object_set_ref(blaze_value_from_dynamic(handle), field, blaze_value_from_dynamic(value));
}
BlazeValue blaze_rt_object_set_list_from_handle(double handle, const char* field, const void* value) {
  return blaze_rt_object_set_list(blaze_value_from_dynamic(handle), field, value);
}
BlazeValue blaze_rt_object_set_number_from_handle(double handle, const char* field, double value) {
  return blaze_rt_object_set_number(blaze_value_from_dynamic(handle), field, value);
}
BlazeValue blaze_rt_json_stringify_value_from_handle(double handle) {
  return blaze_rt_json_stringify_value(blaze_value_from_dynamic(handle));
}
BlazeValue blaze_rt_array_push_from_handle(double handle, BlazeValue value) {
  return blaze_rt_array_push(blaze_value_from_dynamic(handle), value);
}
BlazeValue blaze_rt_array_get_from_handle(double handle, double index) {
  return blaze_rt_array_get(blaze_value_from_dynamic(handle), index);
}
double blaze_rt_array_length_from_handle(double handle) {
  return blaze_rt_array_length(blaze_value_from_dynamic(handle));
}
void blaze_rt_array_set_from_handle(double handle, double index, BlazeValue value) {
  return blaze_rt_array_set(blaze_value_from_dynamic(handle), index, value);
}
double blaze_rt_is_array_from_handle(double handle) {
  return blaze_rt_is_array(blaze_value_from_dynamic(handle));
}
double blaze_rt_dict_get_from_handle(double handle, const char* key) {
  return blaze_rt_dict_get(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_set_from_handle(double handle, const char* key, double value) {
  return blaze_rt_dict_set(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_get_ref_from_handle(double handle, const char* key) {
  return blaze_rt_dict_get_ref(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_set_ref_from_handle(double handle, const char* key, double value) {
  return blaze_rt_dict_set_ref(blaze_value_from_dynamic(handle), key, value);
}
const char* blaze_rt_dict_get_text_from_handle(double handle, const char* key) {
  return blaze_rt_dict_get_text(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_set_text_from_handle(double handle, const char* key, const char* value) {
  return blaze_rt_dict_set_text(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_has_from_handle(double handle, const char* key) {
  return blaze_rt_dict_has(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_len_from_handle(double handle) {
  return blaze_rt_dict_len(blaze_value_from_dynamic(handle));
}
double* blaze_rt_dict_values_from_handle(double handle) {
  return blaze_rt_dict_values(blaze_value_from_dynamic(handle));
}
const char* blaze_rt_dict_key_at_from_handle(double handle, double index) {
  return blaze_rt_dict_key_at(blaze_value_from_dynamic(handle), index);
}
double blaze_rt_dict_value_at_from_handle(double handle, double index) {
  return blaze_rt_dict_value_at(blaze_value_from_dynamic(handle), index);
}
double blaze_rt_dict_value_at_ref_from_handle(double handle, double index) {
  return blaze_rt_dict_value_at_ref(blaze_value_from_dynamic(handle), index);
}
const char* blaze_rt_dict_value_at_text_from_handle(double handle, double index) {
  return blaze_rt_dict_value_at_text(blaze_value_from_dynamic(handle), index);
}
double blaze_rt_dict_set_refkey_from_handle(double handle, double key, double value) {
  return blaze_rt_dict_set_refkey(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_get_refkey_from_handle(double handle, double key) {
  return blaze_rt_dict_get_refkey(blaze_value_from_dynamic(handle), key);
}
const char* blaze_rt_dict_get_refkey_text_from_handle(double handle, double key) {
  return blaze_rt_dict_get_refkey_text(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_get_refkey_ref_from_handle(double handle, double key) {
  return blaze_rt_dict_get_refkey_ref(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_set_refkey_text_from_handle(double handle, double key, const char* value) {
  return blaze_rt_dict_set_refkey_text(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_set_refkey_ref_from_handle(double handle, double key, double value) {
  return blaze_rt_dict_set_refkey_ref(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_has_refkey_from_handle(double handle, double key) {
  return blaze_rt_dict_has_refkey(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_delete_refkey_from_handle(double handle, double key) {
  return blaze_rt_dict_delete_refkey(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_key_ref_at_from_handle(double handle, double index) {
  return blaze_rt_dict_key_ref_at(blaze_value_from_dynamic(handle), index);
}
double blaze_rt_dict_set_numkey_from_handle(double handle, double key, double value) {
  return blaze_rt_dict_set_numkey(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_get_numkey_from_handle(double handle, double key) {
  return blaze_rt_dict_get_numkey(blaze_value_from_dynamic(handle), key);
}
const char* blaze_rt_dict_get_numkey_text_from_handle(double handle, double key) {
  return blaze_rt_dict_get_numkey_text(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_get_numkey_ref_from_handle(double handle, double key) {
  return blaze_rt_dict_get_numkey_ref(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_set_numkey_text_from_handle(double handle, double key, const char* value) {
  return blaze_rt_dict_set_numkey_text(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_set_numkey_ref_from_handle(double handle, double key, double value) {
  return blaze_rt_dict_set_numkey_ref(blaze_value_from_dynamic(handle), key, value);
}
double blaze_rt_dict_has_numkey_from_handle(double handle, double key) {
  return blaze_rt_dict_has_numkey(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_delete_numkey_from_handle(double handle, double key) {
  return blaze_rt_dict_delete_numkey(blaze_value_from_dynamic(handle), key);
}
double blaze_rt_dict_key_num_at_from_handle(double handle, double index) {
  return blaze_rt_dict_key_num_at(blaze_value_from_dynamic(handle), index);
}
double blaze_rt_dict_delete_from_handle(double handle, const char* key) {
  return blaze_rt_dict_delete(blaze_value_from_dynamic(handle), key);
}
const char* blaze_rt_to_text_from_handle(double handle) {
  return blaze_rt_to_text(blaze_value_from_dynamic(handle));
}
/* A wide number as a boxed text, so a module cell can hold it the way it holds
   every other value: the decimal the kernel writes is the text the state cell
   keeps, and reading it back parses the same digits into the four limbs. */
double blaze_rt_box_u256_text(const blaze_u256* value) {
  unsigned char text[80];
  size_t written = blaze_rt_u256_format(value, 10u, text, sizeof text - 1u);
  text[written] = '\\0';
  return blaze_rt_box_string((const char*)text);
}
double blaze_rt_box_i256_text(const blaze_i256* value) {
  unsigned char text[80];
  size_t written = blaze_rt_i256_format(value, 10u, text, sizeof text - 1u);
  text[written] = '\\0';
  return blaze_rt_box_string((const char*)text);
}
/* A wide whole number as the dynamic value a union arm holds. It is registered
   under the bigint kind with the decimal the limbs write, so typeof answers
   "bigint" and a read back as four limbs parses the same digits. */
double blaze_rt_box_u256(const blaze_u256* value) {
  unsigned char text[80];
  size_t written = blaze_rt_u256_format(value, 10u, text, sizeof text - 1u);
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_BIGINT);
  d->text = blaze_dyn_text((const char*)text, written);
  d->count = written;
  return blaze_dyn_register(d);
}
double blaze_rt_box_i256(const blaze_i256* value) {
  unsigned char text[80];
  size_t written = blaze_rt_i256_format(value, 10u, text, sizeof text - 1u);
  blaze_dyn* d = blaze_dyn_new(BLAZE_DYN_BIGINT);
  d->text = blaze_dyn_text((const char*)text, written);
  d->count = written;
  return blaze_dyn_register(d);
}
void blaze_rt_unbox_u256_text(double handle, blaze_u256* out) {
  /* An absent handle is the absence of the number, which is the zero of the
     four limbs. Leaving out unwritten answered whatever the caller's frame
     held there, which is not a number the source ever had. */
  *out = blaze_u256_zero();
  const char* text = blaze_rt_to_text_from_handle(handle);
  if (text != NULL) blaze_rt_u256_parse(out, text, strlen(text));
}
void blaze_rt_unbox_i256_text(double handle, blaze_i256* out) {
  *out = blaze_i256_zero();
  const char* text = blaze_rt_to_text_from_handle(handle);
  if (text != NULL) blaze_rt_i256_parse(out, text, strlen(text));
}
const char* blaze_rt_type_of_from_handle(double handle) {
  return blaze_rt_type_of(blaze_value_from_dynamic(handle));
}
double blaze_rt_object_has_field_from_handle(double handle, const char* field) {
  return blaze_rt_object_has_field(blaze_pointer_of_handle(handle), field);
}

/* A field read where the program cannot name the layout: the record carries its
   descriptor, so the field is found by name and read at the type it holds. A
   reference and a text are returned as the handles the runtime keeps for them,
   which is what a compiled value holds when it crosses this boundary. */
double blaze_rt_number_of_ref(BlazeValue ref) {
  return blaze_dynamic_from_value(ref);
}

/* Whether a dynamic value is the absence the language answers for undefined
   and null: the empty word, or the boxed null handle. A backend that carries
   a handle in a register asks this rather than testing the handle's bits, which
   are a live registry slot rather than zero. */
double blaze_rt_dynamic_is_null(double handle) {
  if (handle == 0.0) return 1.0;
  return blaze_value_from_dynamic(handle).kind == BLAZE_HANDLE_NIL ? 1.0 : 0.0;
}

double blaze_rt_object_set_from_handle(double handle, const char* field, double value) {
  BlazeValue owner = blaze_value_from_dynamic(handle);
  void* object = blaze_pointer_of_value(&owner, BLAZE_HANDLE_RECORD, "blaze_rt_object_set");
  if (object == NULL) return handle;
  const char* kind = NULL;
  unsigned char* at = blaze_rt_object_field(object, field, &kind);
  if (at == NULL) return handle;
  if (strcmp(kind, "f64") == 0) {
    memcpy(at, &value, sizeof value);
    return handle;
  }
  if (strcmp(kind, "f32") == 0) {
    float small = (float)value;
    memcpy(at, &small, sizeof small);
    return handle;
  }
  if (strcmp(kind, "bool") == 0) {
    at[0] = value != 0.0 ? 1 : 0;
    return handle;
  }
  const void* pointer = (const void*)(uintptr_t)value;
  memcpy(at, &pointer, sizeof pointer);
  return handle;
}

/* A field written through a handle with a value the compiler cannot name. The
   value is the dynamic handle it holds, and the field the record names decides
   how the handle is read: a number is the number it carries, a text is the
   bytes it says, and every other field is the address the handle names. Writing
   the handle's bits as an address instead stored the registry index, which
   reads back as no value at all (or as the wrong memory). */
double blaze_rt_object_set_dynamic_from_handle(double handle, const char* field, double value) {
  BlazeValue owner = blaze_value_from_dynamic(handle);
  void* object = blaze_pointer_of_value(&owner, BLAZE_HANDLE_RECORD, "blaze_rt_object_set_dynamic");
  if (object == NULL) return handle;
  const char* kind = NULL;
  unsigned char* at = blaze_rt_object_field(object, field, &kind);
  if (at == NULL) return handle;
  if (strcmp(kind, "f64") == 0) {
    const double number = blaze_rt_to_number(value);
    memcpy(at, &number, sizeof number);
    return handle;
  }
  if (strcmp(kind, "f32") == 0) {
    const float small = (float)blaze_rt_to_number(value);
    memcpy(at, &small, sizeof small);
    return handle;
  }
  if (strcmp(kind, "bool") == 0) {
    at[0] = blaze_rt_to_number(value) != 0.0 ? 1 : 0;
    return handle;
  }
  const void* pointer = NULL;
  const BlazeValue held = blaze_value_from_dynamic(value);
  if (strcmp(kind, "text") == 0) {
    pointer = blaze_rt_to_text(held);
  } else if (blaze_rt_field_lays_pointers(kind) && held.tag == BLAZE_VALUE_HANDLE &&
             held.kind == BLAZE_HANDLE_ARRAY && blaze_dyn_lookup(value) != NULL) {
    pointer = blaze_rt_dict_values_pointers(value);
  } else if (blaze_rt_field_lays_texts(kind) && held.tag == BLAZE_VALUE_HANDLE &&
             held.kind == BLAZE_HANDLE_ARRAY && blaze_dyn_lookup(value) != NULL) {
    pointer = blaze_rt_dict_values_texts(value);
  } else {
    pointer = blaze_pointer_of_handle(value);
  }
  memcpy(at, &pointer, sizeof pointer);
  return handle;
}

/* The handle a pointer a cast carried was made from. A compiled record is in
   the pointer index; a document's dynamic object is not, and is registered
   again as the dynamic value its kind says it is. */
double blaze_rt_handle_of_pointer(void* pointer) {
  if (pointer == NULL) return 0.0;
  const uint32_t slot = blaze_pointer_find(pointer);
  if (slot != 0) {
    const blaze_rt_entry* entry = &blaze_rt_registry[slot - 1];
    const uint64_t payload = ((uint64_t)entry->generation << 32) | slot;
    double number = 0.0;
    memcpy(&number, &payload, sizeof number);
    return number;
  }
  /* A record the runtime allocated for a literal is described and live but not
     indexed until a dynamic value names it. The header's magic says the pointer
     is a live block, and value_ref registers it as the record its descriptor
     states; without that a field read of the value found no layout and answered
     the zero word. */
  uint64_t magic = 0;
  memcpy(&magic, (char*)pointer - BLAZE_RT_HEADER_SIZE, sizeof magic);
  if (magic == BLAZE_RT_MAGIC) return blaze_value_ref(pointer);
  blaze_dyn* d = (blaze_dyn*)pointer;
  if (d->kind < BLAZE_DYN_NULL || d->kind > BLAZE_DYN_BIGINT) return 0.0;
  /* The kinds that do not use the number word keep the handle registered for
     them, so a field read in a loop does not fill the registry with aliases. */
  if (d->kind != BLAZE_DYN_NUMBER && d->kind != BLAZE_DYN_BOOL && d->kind != BLAZE_DYN_NULL && d->kind != BLAZE_DYN_HASHER) {
    if (d->number != 0.0) return d->number;
    const double handle = blaze_dyn_register(d);
    d->number = handle;
    return handle;
  }
  return blaze_dyn_register(d);
}

double blaze_rt_object_get_from_handle(double handle, const char* field) {
  BlazeValue owner = blaze_value_from_dynamic(handle);
  /* A document parsed at run time is a dynamic object rather than a compiled
     layout: its fields are the (key, value) pairs the parser kept. */
  if (owner.tag == BLAZE_VALUE_HANDLE && owner.kind == BLAZE_HANDLE_OBJECT) return blaze_rt_json_get(handle, field);
  if (owner.tag != BLAZE_VALUE_HANDLE || owner.kind != BLAZE_HANDLE_RECORD) return 0.0;
  void* object = blaze_pointer_of_value(&owner, BLAZE_HANDLE_RECORD, "blaze_rt_object_get");
  if (object == NULL) return 0.0;
  // A field the layout does not name is the absence the source reads, not a
  // fault: a cast to an optional field asks about a name the record may not
  // have, and the answer is nothing.
  const blaze_rt_header* header = blaze_rt_header_of(object);
  size_t offset = 0;
  const char* kind = NULL;
  if (header->descriptor == NULL || !blaze_rt_layout_find(header->descriptor, field, &offset, &kind)) return 0.0;
  unsigned char* at = (unsigned char*)object + offset;
  if (strcmp(kind, "f64") == 0) {
    double number = 0;
    memcpy(&number, at, sizeof number);
    // The crossing is a dynamic value, so the number is the boxed handle it
    // is carried as: its raw bits read back as the number and then as a text
    // pointer, which is the address the number names.
    return blaze_rt_box_number(number);
  }
  if (strcmp(kind, "f32") == 0) {
    float small = 0;
    memcpy(&small, at, sizeof small);
    return blaze_rt_box_number((double)small);
  }
  if (strcmp(kind, "bool") == 0) return blaze_rt_box_bool(at[0] != 0);
  /* An unshaped field holds a dynamic handle, which is already the double a
     value of it is. Reading its word as a pointer named nothing. */
  if (strcmp(kind, "ref<any>") == 0) {
    double held = 0;
    memcpy(&held, at, sizeof held);
    return held;
  }
  if (strcmp(kind, "text") == 0) {
    /* A text field is the pointer to the bytes it names. A literal written by
       the source was never registered, so the pointer names no entry: the
       value crossing this wall is the text it holds, boxed rather than looked
       up as a handle. */
    const char* text = NULL;
    memcpy(&text, at, sizeof text);
    return text == NULL ? 0.0 : blaze_rt_box_string(text);
  }
  // A sequence is the address its consumer reads through, not a handle to it.
  if (strncmp(kind, "slice<", 6) == 0 || strncmp(kind, "array<", 6) == 0 || strncmp(kind, "ptr<", 4) == 0) {
    double address = 0;
    memcpy(&address, at, sizeof address);
    return address;
  }
  const void* pointer = NULL;
  memcpy(&pointer, at, sizeof pointer);
  return blaze_dynamic_from_value(blaze_pointer_value(pointer));
}
double blaze_rt_state_get_handle(const char* key) {
  return blaze_dynamic_from_value(blaze_rt_state_get(key));
}
double blaze_rt_state_set_handle(const char* key, double value) {
  return blaze_dynamic_from_value(blaze_rt_state_set(key, blaze_value_from_dynamic(value)));
}
double blaze_rt_sha256_digest_handle(double hasher) {
  return blaze_dynamic_from_value(blaze_rt_sha256_digest(blaze_value_from_dynamic(hasher)));
}
const char* blaze_rt_sha256_digest_text(double hasher) {
  return blaze_rt_to_text(blaze_rt_sha256_digest(blaze_value_from_dynamic(hasher)));
}
double blaze_rt_sha256_create_handle(void) {
  return blaze_dynamic_from_value(blaze_rt_sha256_create());
}
double blaze_rt_sha256_update_handle(double hasher, const char* text) {
  return blaze_dynamic_from_value(blaze_rt_sha256_update(blaze_value_from_dynamic(hasher), text));
}
double blaze_rt_length_from_handle(double handle) {
  return blaze_rt_length(blaze_value_from_dynamic(handle));
}

`;
}

