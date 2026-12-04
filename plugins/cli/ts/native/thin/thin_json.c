#include "thin_internal.h"

void jp_ws(JsonP *p) {
  while (p->pos < p->len) {
    char c = p->s[p->pos];
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') p->pos++;
    else break;
  }
}

static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static bool jp_hex4(JsonP *p, uint32_t *out) {
  if (p->pos + 4 > p->len) return false;
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) {
    int h = hex_val(p->s[p->pos++]);
    if (h < 0) return false;
    v = (v << 4) | (uint32_t)h;
  }
  *out = v;
  return true;
}

static void emit_decoded_cp(Buf *out, uint32_t cp, StrMode mode, size_t *counted) {
  if (counted != NULL) *counted += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  if (!out) return;
  if (mode == STR_OUT_STRICT || mode == STR_OUT_SURROGATEESCAPE) {
    if (cp >= 0x7f && cp <= 0x9f) {
      buf_put_u_escape(out, cp);
      return;
    }
  } else if (mode == STR_ERR) {
    if ((cp <= 0x08) || (cp >= 0x0b && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f)) {
      buf_put_u_escape(out, cp);
      return;
    }
  }
  buf_put_utf8_cp(out, cp);
}

bool jp_string(JsonP *p, Buf *out, StrMode mode) {
  return jp_string_counted(p, out, mode, NULL);
}

bool jp_string_counted(JsonP *p, Buf *out, StrMode mode, size_t *counted) {
  if (p->pos >= p->len || p->s[p->pos] != '"') return false;
  p->pos++;
  while (p->pos < p->len) {
    unsigned char c = (unsigned char)p->s[p->pos++];
    if (c == '"') return out == NULL || !out->oom;
    if (c < 0x20) return false;
    if (c != '\\') {
      if (c < 0x80) {
        emit_decoded_cp(out, c, mode, counted);
        continue;
      }
      uint32_t cp = 0;
      size_t rem = p->len - p->pos;
      if (c >= 0xc2 && c <= 0xdf && rem >= 1 && ((unsigned char)p->s[p->pos] & 0xc0) == 0x80) {
        cp = ((uint32_t)(c & 0x1f) << 6) | ((unsigned char)p->s[p->pos] & 0x3f);
        p->pos += 1;
      } else if (c >= 0xe0 && c <= 0xef && rem >= 2) {
        unsigned char b1 = (unsigned char)p->s[p->pos];
        unsigned char b2 = (unsigned char)p->s[p->pos + 1];
        if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80) return false;
        if ((c == 0xe0 && b1 < 0xa0) || (c == 0xed && b1 >= 0xa0)) return false;
        cp = ((uint32_t)(c & 0x0f) << 12) | ((uint32_t)(b1 & 0x3f) << 6) | (b2 & 0x3f);
        p->pos += 2;
      } else if (c >= 0xf0 && c <= 0xf4 && rem >= 3) {
        unsigned char b1 = (unsigned char)p->s[p->pos];
        unsigned char b2 = (unsigned char)p->s[p->pos + 1];
        unsigned char b3 = (unsigned char)p->s[p->pos + 2];
        if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80 || (b3 & 0xc0) != 0x80) return false;
        if ((c == 0xf0 && b1 < 0x90) || (c == 0xf4 && b1 > 0x8f)) return false;
        cp = ((uint32_t)(c & 0x07) << 18) | ((uint32_t)(b1 & 0x3f) << 12) | ((uint32_t)(b2 & 0x3f) << 6) | (b3 & 0x3f);
        p->pos += 3;
      } else {
        return false;
      }
      emit_decoded_cp(out, cp, mode, counted);
      continue;
    }
    if (p->pos >= p->len) return false;
    char e = p->s[p->pos++];
    switch (e) {
      case '"': case '\\': case '/': emit_decoded_cp(out, (unsigned char)e, mode, counted); break;
      case 'b': emit_decoded_cp(out, '\b', mode, counted); break;
      case 'f': emit_decoded_cp(out, '\f', mode, counted); break;
      case 'n': emit_decoded_cp(out, '\n', mode, counted); break;
      case 'r': emit_decoded_cp(out, '\r', mode, counted); break;
      case 't': emit_decoded_cp(out, '\t', mode, counted); break;
      case 'u': {
        uint32_t u1 = 0;
        if (!jp_hex4(p, &u1)) return false;
        if (u1 >= 0xd800 && u1 <= 0xdbff) {
          if (p->pos + 6 <= p->len && p->s[p->pos] == '\\' && p->s[p->pos + 1] == 'u') {
            size_t saved = p->pos;
            p->pos += 2;
            uint32_t u2 = 0;
            if (jp_hex4(p, &u2) && u2 >= 0xdc00 && u2 <= 0xdfff) {
              uint32_t cp = 0x10000 + (((u1 - 0xd800) << 10) | (u2 - 0xdc00));
              emit_decoded_cp(out, cp, mode, counted);
              break;
            }
            p->pos = saved;
          }
          if (mode == STR_ERR) {
            if (out) buf_put_u_escape(out, u1);
            break;
          }
          if (mode == STR_RAW) break;
          return false;
        }
        if (u1 >= 0xdc00 && u1 <= 0xdfff) {
          if (mode == STR_OUT_SURROGATEESCAPE && u1 >= 0xdc80 && u1 <= 0xdcff) {
            if (out) buf_putc(out, (char)(u1 - 0xdc00));
            break;
          }
          if (mode == STR_ERR) {
            if (out) buf_put_u_escape(out, u1);
            break;
          }
          if (mode == STR_RAW) break;
          return false;
        }
        emit_decoded_cp(out, u1, mode, counted);
        break;
      }
      default: return false;
    }
  }
  return false;
}

bool jp_number_span(JsonP *p, size_t *start_out, size_t *end_out, bool *is_float_out) {
  size_t start = p->pos;
  bool is_float = false;
  if (p->pos < p->len && p->s[p->pos] == '-') p->pos++;
  if (p->pos >= p->len || !isdigit((unsigned char)p->s[p->pos])) return false;
  if (p->s[p->pos] == '0') {
    p->pos++;
    if (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) return false;
  } else {
    while (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) p->pos++;
  }
  if (p->pos < p->len && p->s[p->pos] == '.') {
    is_float = true;
    p->pos++;
    if (p->pos >= p->len || !isdigit((unsigned char)p->s[p->pos])) return false;
    while (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) p->pos++;
  }
  if (p->pos < p->len && (p->s[p->pos] == 'e' || p->s[p->pos] == 'E')) {
    is_float = true;
    p->pos++;
    if (p->pos < p->len && (p->s[p->pos] == '+' || p->s[p->pos] == '-')) p->pos++;
    if (p->pos >= p->len || !isdigit((unsigned char)p->s[p->pos])) return false;
    while (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) p->pos++;
  }
  if (start_out) *start_out = start;
  if (end_out) *end_out = p->pos;
  if (is_float_out) *is_float_out = is_float;
  return true;
}

bool jp_skip(JsonP *p, int depth) {
  if (depth > 2048) return false;
  jp_ws(p);
  if (p->pos >= p->len) return false;
  char c = p->s[p->pos];
  if (c == '"') return jp_string(p, NULL, STR_RAW);
  if (c == '{') {
    p->pos++;
    jp_ws(p);
    if (p->pos < p->len && p->s[p->pos] == '}') {
      p->pos++;
      return true;
    }
    for (;;) {
      jp_ws(p);
      if (!jp_string(p, NULL, STR_RAW)) return false;
      jp_ws(p);
      if (p->pos >= p->len || p->s[p->pos] != ':') return false;
      p->pos++;
      if (!jp_skip(p, depth + 1)) return false;
      jp_ws(p);
      if (p->pos >= p->len) return false;
      if (p->s[p->pos] == '}') {
        p->pos++;
        return true;
      }
      if (p->s[p->pos] != ',') return false;
      p->pos++;
    }
  }
  if (c == '[') {
    p->pos++;
    jp_ws(p);
    if (p->pos < p->len && p->s[p->pos] == ']') {
      p->pos++;
      return true;
    }
    for (;;) {
      if (!jp_skip(p, depth + 1)) return false;
      jp_ws(p);
      if (p->pos >= p->len) return false;
      if (p->s[p->pos] == ']') {
        p->pos++;
        return true;
      }
      if (p->s[p->pos] != ',') return false;
      p->pos++;
    }
  }
  if (p->pos + 4 <= p->len && memcmp(p->s + p->pos, "true", 4) == 0) { p->pos += 4; return true; }
  if (p->pos + 5 <= p->len && memcmp(p->s + p->pos, "false", 5) == 0) { p->pos += 5; return true; }
  if (p->pos + 4 <= p->len && memcmp(p->s + p->pos, "null", 4) == 0) { p->pos += 4; return true; }
  if (c == '-' || isdigit((unsigned char)c)) return jp_number_span(p, NULL, NULL, NULL);
  return false;
}

static bool jp_try_falsy(JsonP *p) {
  if (p->pos + 4 <= p->len && memcmp(p->s + p->pos, "null", 4) == 0) {
    p->pos += 4;
    return true;
  }
  if (p->pos + 5 <= p->len && memcmp(p->s + p->pos, "false", 5) == 0) {
    p->pos += 5;
    return true;
  }
  if (p->pos < p->len && p->s[p->pos] == '[') {
    size_t save = p->pos++;
    jp_ws(p);
    if (p->pos < p->len && p->s[p->pos] == ']') {
      p->pos++;
      return true;
    }
    p->pos = save;
    return false;
  }
  if (p->pos < p->len && p->s[p->pos] == '{') {
    size_t save = p->pos++;
    jp_ws(p);
    if (p->pos < p->len && p->s[p->pos] == '}') {
      p->pos++;
      return true;
    }
    p->pos = save;
    return false;
  }
  if (p->pos < p->len && (p->s[p->pos] == '-' || isdigit((unsigned char)p->s[p->pos]))) {
    size_t save = p->pos;
    size_t s0 = 0, s1 = 0;
    bool is_flt = false;
    if (!jp_number_span(p, &s0, &s1, &is_flt)) {
      p->pos = save;
      return false;
    }
    size_t nlen = s1 - s0;
    if (nlen < 64) {
      char num[64];
      memcpy(num, p->s + s0, nlen);
      num[nlen] = '\0';
      double dv = strtod(num, NULL);
      if (dv == 0.0) return true;
    }
    p->pos = save;
    return false;
  }
  return false;
}

static bool is_py_number_space_cp(uint32_t cp) {
  if (cp == 0x20 || (cp >= 0x09 && cp <= 0x0d)) return true;
  if (cp == 0x85 || cp == 0xa0 || cp == 0x1680 || cp == 0x2028 || cp == 0x2029 || cp == 0x202f || cp == 0x205f || cp == 0x3000) return true;
  return cp >= 0x2000 && cp <= 0x200a;
}

static int py_decimal_digit_cp(uint32_t cp) {
  if (cp >= '0' && cp <= '9') return (int)(cp - '0');
  static const uint32_t RANGES[][2] = {
    {0x0660, 0x0669}, {0x06F0, 0x06F9}, {0x07C0, 0x07C9}, {0x0966, 0x096F}, {0x09E6, 0x09EF},
    {0x0A66, 0x0A6F}, {0x0AE6, 0x0AEF}, {0x0B66, 0x0B6F}, {0x0BE6, 0x0BEF}, {0x0C66, 0x0C6F},
    {0x0CE6, 0x0CEF}, {0x0D66, 0x0D6F}, {0x0DE6, 0x0DEF}, {0x0E50, 0x0E59}, {0x0ED0, 0x0ED9},
    {0x0F20, 0x0F29}, {0x1040, 0x1049}, {0x1090, 0x1099}, {0x17E0, 0x17E9}, {0x1810, 0x1819},
    {0x1946, 0x194F}, {0x19D0, 0x19D9}, {0x1A80, 0x1A89}, {0x1A90, 0x1A99}, {0x1B50, 0x1B59},
    {0x1BB0, 0x1BB9}, {0x1C40, 0x1C49}, {0x1C50, 0x1C59}, {0xA620, 0xA629}, {0xA8D0, 0xA8D9},
    {0xA900, 0xA909}, {0xA9D0, 0xA9D9}, {0xA9F0, 0xA9F9}, {0xAA50, 0xAA59}, {0xABF0, 0xABF9},
    {0xFF10, 0xFF19}, {0x104A0, 0x104A9}, {0x10D30, 0x10D39}, {0x11066, 0x1106F}, {0x110F0, 0x110F9},
    {0x11136, 0x1113F}, {0x111D0, 0x111D9}, {0x112F0, 0x112F9}, {0x11450, 0x11459}, {0x114D0, 0x114D9},
    {0x11650, 0x11659}, {0x116C0, 0x116C9}, {0x11730, 0x11739}, {0x118E0, 0x118E9}, {0x11950, 0x11959},
    {0x11C50, 0x11C59}, {0x11D50, 0x11D59}, {0x11DA0, 0x11DA9}, {0x11F50, 0x11F59}, {0x16A60, 0x16A69},
    {0x16AC0, 0x16AC9}, {0x16B50, 0x16B59}, {0x1D7CE, 0x1D7FF}, {0x1E140, 0x1E149}, {0x1E2F0, 0x1E2F9},
    {0x1E4F0, 0x1E4F9}, {0x1E950, 0x1E959}, {0x1FBF0, 0x1FBF9},
  };
  for (size_t i = 0; i < sizeof(RANGES) / sizeof(RANGES[0]); i++) {
    if (cp >= RANGES[i][0] && cp <= RANGES[i][1]) return (int)((cp - RANGES[i][0]) % 10u);
  }
  return -1;
}

static bool parse_py_int_str(const char *s, size_t len, int *status_out) {
  if (len == 0) {
    *status_out = 0;
    return true;
  }
  size_t pos = 0;
  uint32_t cp = 0;
  while (pos < len) {
    size_t prev = pos;
    if (!decode_utf8_cp(s, len, &pos, &cp)) return false;
    if (!is_py_number_space_cp(cp)) {
      pos = prev;
      break;
    }
  }
  if (pos >= len) return false;
  bool neg = false;
  size_t after_sign = pos;
  if (!decode_utf8_cp(s, len, &after_sign, &cp)) return false;
  if (cp == '+' || cp == '-') {
    neg = (cp == '-');
    pos = after_sign;
  }
  char clean[64];
  size_t clen = 0;
  size_t total_digits = 0;
  bool overflow = false;
  bool prev_us = false;
  bool saw_digit = false;
  while (pos < len) {
    size_t prev = pos;
    if (!decode_utf8_cp(s, len, &pos, &cp)) return false;
    if (is_py_number_space_cp(cp)) {
      pos = prev;
      break;
    }
    if (cp == '_') {
      if (!saw_digit || prev_us) return false;
      prev_us = true;
      continue;
    }
    int d = py_decimal_digit_cp(cp);
    if (d < 0) return false;
    prev_us = false;
    saw_digit = true;
    total_digits++;
    if (total_digits > 4300) return false;
    if (clen == 0 && d == 0) continue;
    if (clen < sizeof(clean) - 2) clean[clen++] = (char)('0' + d);
    else overflow = true;
  }
  if (!saw_digit || prev_us) return false;
  while (pos < len) {
    if (!decode_utf8_cp(s, len, &pos, &cp) || !is_py_number_space_cp(cp)) return false;
  }
  if (clen == 0) {
    *status_out = 0;
    return true;
  }
  if (overflow || clen >= 20) {
    *status_out = 255;
    return true;
  }
  char num[64];
  size_t npos = 0;
  if (neg) num[npos++] = '-';
  memcpy(num + npos, clean, clen);
  num[npos + clen] = '\0';
  errno = 0;
  long long v = strtoll(num, NULL, 10);
  if (errno == ERANGE) *status_out = 255;
  else *status_out = (int)((uint64_t)v & 0xffu);
  return true;
}

bool parse_answer_json(const char *raw, size_t len, LocaleMode lmode, Answer *ans) {
  buf_init(&ans->out);
  buf_init(&ans->err);
  ans->out.max_cap = MAX_RESPONSE_BYTES + 1;
  ans->err.max_cap = MAX_RESPONSE_BYTES + 1;
  ans->exit_status = 0;
  ans->star_prompt = false;
  ans->busy_elsewhere = false;

  StrMode out_mode = lmode == LOCALE_SURROGATEESCAPE ? STR_OUT_SURROGATEESCAPE : STR_OUT_STRICT;
  JsonP p = {.s = raw, .len = len, .pos = 0};
  jp_ws(&p);
  if (p.pos >= p.len || p.s[p.pos] != '{') return false;
  p.pos++;
  jp_ws(&p);
  if (p.pos < p.len && p.s[p.pos] == '}') {
    p.pos++;
    jp_ws(&p);
    return p.pos == p.len;
  }
  for (;;) {
    jp_ws(&p);
    Buf key;
    buf_init(&key);
    if (!jp_string(&p, &key, STR_RAW)) {
      buf_free(&key);
      return false;
    }
    jp_ws(&p);
    if (p.pos >= p.len || p.s[p.pos] != ':') {
      buf_free(&key);
      return false;
    }
    p.pos++;
    jp_ws(&p);
    bool ok = true;
    if (key.len == 3 && memcmp(key.data, "out", 3) == 0) {
      ans->out.len = 0;
      if (p.pos < p.len && p.s[p.pos] == '"') {
        ok = jp_string(&p, &ans->out, out_mode);
      } else if (!jp_try_falsy(&p)) {
        ok = false;
      }
    } else if (key.len == 3 && memcmp(key.data, "err", 3) == 0) {
      ans->err.len = 0;
      if (p.pos < p.len && p.s[p.pos] == '"') {
        ok = jp_string(&p, &ans->err, STR_ERR);
      } else if (!jp_try_falsy(&p)) {
        ok = false;
      }
    } else if (key.len == 4 && memcmp(key.data, "exit", 4) == 0) {
      if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "true", 4) == 0) {
        p.pos += 4;
        ans->exit_status = 1;
      } else if (p.pos < p.len && p.s[p.pos] == '"') {
        Buf raw_exit;
        buf_init(&raw_exit);
        ok = jp_string(&p, &raw_exit, STR_RAW) && parse_py_int_str(raw_exit.data ? raw_exit.data : "", raw_exit.len, &ans->exit_status);
        buf_free(&raw_exit);
      } else if (jp_try_falsy(&p)) {
        ans->exit_status = 0;
      } else if (p.pos < p.len && (p.s[p.pos] == '-' || isdigit((unsigned char)p.s[p.pos]))) {
        size_t s0 = 0, s1 = 0;
        bool is_flt = false;
        if (!jp_number_span(&p, &s0, &s1, &is_flt)) {
          ok = false;
        } else if (!is_flt) {
          size_t nlen = s1 - s0;
          if (nlen >= 30) {
            ans->exit_status = 255;
          } else {
            char num[32];
            memcpy(num, p.s + s0, nlen);
            num[nlen] = '\0';
            errno = 0;
            long long v = strtoll(num, NULL, 10);
            if (errno == ERANGE) ans->exit_status = 255;
            else ans->exit_status = (int)((uint64_t)v & 0xffu);
          }
        } else {
          size_t nlen = s1 - s0;
          if (nlen >= 64) {
            ok = false;
          } else {
            char num[64];
            memcpy(num, p.s + s0, nlen);
            num[nlen] = '\0';
            errno = 0;
            double dv = strtod(num, NULL);
            if (!isfinite(dv)) {
              ok = false;
            } else {
              double tr = trunc(dv);
              if (tr < -9223372036854775808.0 || tr >= 9223372036854775808.0) ans->exit_status = 255;
              else ans->exit_status = (int)((uint64_t)(int64_t)tr & 0xffu);
            }
          }
        }
      } else {
        ok = false;
      }
    } else if (key.len == 11 && memcmp(key.data, "star_prompt", 11) == 0) {
      if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "true", 4) == 0) {
        ans->star_prompt = true;
        p.pos += 4;
      } else if (p.pos + 5 <= p.len && memcmp(p.s + p.pos, "false", 5) == 0) {
        ans->star_prompt = false;
        p.pos += 5;
      } else {
        ans->star_prompt = false;
        ok = jp_skip(&p, 0);
      }
    } else if (key.len == 14 && memcmp(key.data, "busy_elsewhere", 14) == 0) {
      if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "true", 4) == 0) {
        ans->busy_elsewhere = true;
        p.pos += 4;
      } else if (p.pos + 5 <= p.len && memcmp(p.s + p.pos, "false", 5) == 0) {
        ans->busy_elsewhere = false;
        p.pos += 5;
      } else {
        ans->busy_elsewhere = false;
        ok = jp_skip(&p, 0);
      }
    } else {
      ok = jp_skip(&p, 0);
    }
    buf_free(&key);
    if (!ok) return false;
    jp_ws(&p);
    if (p.pos >= p.len) return false;
    if (p.s[p.pos] == '}') {
      p.pos++;
      jp_ws(&p);
      return p.pos == p.len;
    }
    if (p.s[p.pos] != ',') return false;
    p.pos++;
  }
}
