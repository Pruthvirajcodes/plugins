#include "thin_internal.h"

bool stdio_parse_id_token(JsonP *p, Buf *out, bool *too_long) {
  *too_long = false;
  jp_ws(p);
  if (p->pos >= p->len) return false;
  if (p->s[p->pos] == '"') {
    JsonP scan = *p;
    size_t decoded_bytes = 0;
    if (!jp_string_counted(&scan, NULL, STR_JSON_UTF8, &decoded_bytes)) return false;
    if (decoded_bytes > STDIO_MAX_ID_BYTES) {
      p->pos = scan.pos;
      *too_long = true;
      return true;
    }
    Buf decoded;
    buf_init(&decoded);
    if (!jp_string(p, &decoded, STR_JSON_UTF8) || decoded.oom) {
      buf_free(&decoded);
      return false;
    }
    buf_put_json_str(out, decoded.data ? decoded.data : "", decoded.len);
    buf_free(&decoded);
    return !out->oom;
  }
  size_t s0 = 0, s1 = 0;
  bool is_flt = false;
  if (!jp_number_span(p, &s0, &s1, &is_flt)) return false;
  size_t nlen = s1 - s0;
  if (nlen == 0 || nlen >= 64) return false;
  char tmp[64];
  memcpy(tmp, p->s + s0, nlen);
  tmp[nlen] = '\0';
  char *end = NULL;
  errno = 0;
  long long v = 0;
  if (!is_flt) {
    v = strtoll(tmp, &end, 10);
    if (errno != 0 || end != tmp + nlen) return false;
  } else {
    double d = strtod(tmp, &end);
    if (errno != 0 || end != tmp + nlen || !isfinite(d) || floor(d) != d) return false;
    if (d < -9007199254740991.0 || d > 9007199254740991.0) return false;
    v = (long long)d;
  }
  if (v < -9007199254740991LL || v > 9007199254740991LL) return false;
  char norm[32];
  snprintf(norm, sizeof(norm), "%lld", v);
  buf_puts(out, norm);
  return !out->oom;
}

void stdio_argv_free(StdioArgv *a) {
  if (!a) return;
  for (size_t i = 0; i < a->count; i++) free(a->data[i]);
  free(a->data);
  free(a->lens);
  a->data = NULL;
  a->lens = NULL;
  a->count = 0;
}

static bool stdio_argv_push(StdioArgv *a, size_t *cap, const char *s, size_t len) {
  if (a->count + 1 >= *cap) {
    size_t ncap = (*cap == 0) ? 16 : (*cap * 2);
    char **nd = realloc(a->data, ncap * sizeof(char *));
    if (!nd) return false;
    a->data = nd;
    size_t *nl = realloc(a->lens, ncap * sizeof(size_t));
    if (!nl) return false;
    a->lens = nl;
    *cap = ncap;
  }
  char *copy = malloc(len + 1);
  if (!copy) return false;
  if (len > 0) memcpy(copy, s, len);
  copy[len] = '\0';
  a->data[a->count] = copy;
  a->lens[a->count] = len;
  a->count++;
  return true;
}

bool stdio_parse_argv_array(JsonP *p, Buf *argv_json, StdioArgv *out_argv, bool *is_repl_script) {
  jp_ws(p);
  if (p->pos >= p->len || p->s[p->pos] != '[') return false;
  p->pos++;
  jp_ws(p);
  if (p->pos >= p->len || p->s[p->pos] == ']') return false;
  size_t cap = 0;
  bool first_is_script = false;
  *is_repl_script = false;
  buf_putc(argv_json, '[');
  for (;;) {
    jp_ws(p);
    Buf item;
    buf_init(&item);
    if (!jp_string(p, &item, STR_JSON_UTF8) || item.oom) {
      buf_free(&item);
      stdio_argv_free(out_argv);
      return false;
    }
    const char *s = item.data ? item.data : "";
    bool ok = true;
    if (out_argv->count == 0) {
      if (item.len == 4 && memcmp(s, "repl", 4) == 0) {
        first_is_script = true;
        *is_repl_script = true;
        buf_puts(argv_json, "\"script\",\"--repl\"");
        ok = stdio_argv_push(out_argv, &cap, "script", 6) && stdio_argv_push(out_argv, &cap, "--repl", 6);
      } else {
        if (item.len == 6 && memcmp(s, "script", 6) == 0) first_is_script = true;
        buf_put_json_str(argv_json, s, item.len);
        ok = stdio_argv_push(out_argv, &cap, s, item.len);
      }
    } else {
      buf_putc(argv_json, ',');
      buf_put_json_str(argv_json, s, item.len);
      if (first_is_script && ((item.len == 6 && memcmp(s, "--repl", 6) == 0) || (item.len == 9 && memcmp(s, "--persist", 9) == 0))) {
        *is_repl_script = true;
      }
      ok = stdio_argv_push(out_argv, &cap, s, item.len);
    }
    buf_free(&item);
    if (!ok || argv_json->oom) {
      stdio_argv_free(out_argv);
      return false;
    }
    jp_ws(p);
    if (p->pos >= p->len) {
      stdio_argv_free(out_argv);
      return false;
    }
    if (p->s[p->pos] == ']') {
      p->pos++;
      break;
    }
    if (p->s[p->pos] != ',') {
      stdio_argv_free(out_argv);
      return false;
    }
    p->pos++;
  }
  buf_putc(argv_json, ']');
  return !argv_json->oom && out_argv->count > 0;
}

bool stdio_str_eq(const StdioArgv *a, size_t idx, const char *lit) {
  size_t n = strlen(lit);
  return a->lens[idx] == n && memcmp(a->data[idx], lit, n) == 0;
}

static bool stdio_str_starts(const StdioArgv *a, size_t idx, const char *prefix) {
  size_t n = strlen(prefix);
  return a->lens[idx] >= n && memcmp(a->data[idx], prefix, n) == 0;
}

static bool stdio_mem_eq(const char *s, size_t len, const char *lit) {
  size_t n = strlen(lit);
  return s != NULL && len == n && memcmp(s, lit, n) == 0;
}

static bool stdio_opaque_slot(
    const StdioArgv *a, size_t pos_count,
    const char *first_pos, size_t first_len,
    const char *second_pos, size_t second_len) {
  if (stdio_str_eq(a, 0, "fill") || stdio_str_eq(a, 0, "type")) return pos_count == 1;
  if (stdio_str_eq(a, 0, "set")) {
    return (stdio_mem_eq(first_pos, first_len, "credentials") || stdio_mem_eq(first_pos, first_len, "auth"))
        && (pos_count == 1 || pos_count == 2);
  }
  if (stdio_str_eq(a, 0, "keyboard")) {
    return (stdio_mem_eq(first_pos, first_len, "type") || stdio_mem_eq(first_pos, first_len, "inserttext"))
        && pos_count == 1;
  }
  if (stdio_str_eq(a, 0, "cookies")) return stdio_mem_eq(first_pos, first_len, "set") && pos_count == 2;
  if (stdio_str_eq(a, 0, "storage")) return stdio_mem_eq(second_pos, second_len, "set") && pos_count == 3;
  return false;
}

static bool stdio_is_value_flag(const StdioArgv *a, size_t idx) {
  static const char *const kValFlags[] = {
    "--cdp", "--data-dir", "--enable", "--expect-loader", "--idle-timeout", "--init-script",
    "--max-output", "--namespace", "--port", "--screenshot-dir", "--screenshot-format",
    "--screenshot-quality", "--session", "--tab", "--ws",
  };
  for (size_t i = 0; i < sizeof(kValFlags) / sizeof(kValFlags[0]); i++) {
    if (stdio_str_eq(a, idx, kValFlags[i])) return true;
  }
  return false;
}

const char *stdio_unsupported_reason(const StdioArgv *a, bool has_stdin) {
  if (a->count == 0) return "argv must be a non-empty array of strings";
  static const char *const kBlocked[] = {
    "stdio", "mcp", "daemon", "batch", "install", "update",
    "cdp", "auth", "doctor", "env", "sessions", "session", "skill",
  };
  for (size_t i = 0; i < sizeof(kBlocked) / sizeof(kBlocked[0]); i++) {
    if (stdio_str_eq(a, 0, kBlocked[i])) return "command is not supported in stdio mode";
  }
  if (stdio_str_eq(a, 0, "close") || stdio_str_eq(a, 0, "quit") || stdio_str_eq(a, 0, "exit")) {
    for (size_t i = 1; i < a->count; i++) {
      if (stdio_str_eq(a, i, "--all")) return "close --all is not supported in stdio mode";
    }
  }
  size_t pos_count = 0;
  const char *first_pos = NULL;
  size_t first_len = 0;
  const char *second_pos = NULL;
  size_t second_len = 0;
  bool is_diff = stdio_str_eq(a, 0, "diff");
  bool is_fill = stdio_str_eq(a, 0, "fill");
  for (size_t i = 1; i < a->count; i++) {
    if (stdio_str_eq(a, i, "--")) break;
    if (is_fill && pos_count == 0
        && (stdio_str_eq(a, i, "-s") || stdio_str_eq(a, i, "--selector") || stdio_str_starts(a, i, "--selector="))) {
      if (stdio_str_starts(a, i, "--selector=")) {
        first_pos = a->data[i] + 11;
        first_len = a->lens[i] - 11;
        pos_count++;
      } else if (i + 1 < a->count) {
        i++;
        first_pos = a->data[i];
        first_len = a->lens[i];
        pos_count++;
      }
      continue;
    }
    if (stdio_opaque_slot(a, pos_count, first_pos, first_len, second_pos, second_len)) {
      if (pos_count == 0) { first_pos = a->data[i]; first_len = a->lens[i]; }
      else if (pos_count == 1) { second_pos = a->data[i]; second_len = a->lens[i]; }
      pos_count++;
      continue;
    }
    if (stdio_str_eq(a, i, "--out") || stdio_str_starts(a, i, "--out=") || (!is_diff && stdio_str_eq(a, i, "-o"))) {
      return "--out is not supported in stdio mode";
    }
    if (stdio_is_value_flag(a, i)) {
      if (i + 1 < a->count) i++;
      continue;
    }
    if (a->lens[i] == 0 || a->data[i][0] != '-' || stdio_str_eq(a, i, "-")) {
      if (pos_count == 0) { first_pos = a->data[i]; first_len = a->lens[i]; }
      else if (pos_count == 1) { second_pos = a->data[i]; second_len = a->lens[i]; }
      pos_count++;
    }
  }
  if (stdio_str_eq(a, 0, "notes") && !has_stdin) {
    for (size_t i = 1; i < a->count; i++) {
      if (stdio_str_eq(a, i, "-")) return "stdio mode requires a JSON \"stdin\" string for notes -";
    }
  }
  if (stdio_str_eq(a, 0, "read") && !has_stdin) {
    for (size_t i = 1; i < a->count; i++) {
      if (stdio_str_eq(a, i, "--stdin")) return "stdio mode requires a JSON \"stdin\" string for read --stdin";
    }
  }
  return NULL;
}

static bool stdio_read_file_bounded(const char *raw_path, const char *req_cwd, Buf *out, int *err_out) {
  *err_out = 0;
  Buf path_buf;
  buf_init(&path_buf);
  if (raw_path[0] == '~' && (raw_path[1] == '/' || raw_path[1] == '\0')) {
    const char *home = env_nonempty("HOME");
    if (home) {
      buf_puts(&path_buf, home);
      buf_puts(&path_buf, raw_path + 1);
    } else {
      buf_puts(&path_buf, raw_path);
    }
  } else if (raw_path[0] == '/') {
    buf_puts(&path_buf, raw_path);
  } else {
    buf_puts(&path_buf, req_cwd);
    if (path_buf.len > 0 && path_buf.data[path_buf.len - 1] != '/') buf_putc(&path_buf, '/');
    buf_puts(&path_buf, raw_path);
  }
  if (path_buf.oom || path_buf.data == NULL) {
    buf_free(&path_buf);
    *err_out = ENOMEM;
    return false;
  }
  int fd = open(path_buf.data, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  buf_free(&path_buf);
  if (fd < 0) {
    *err_out = errno;
    return false;
  }
  struct stat st;
  if (fstat(fd, &st) != 0) {
    *err_out = errno;
    close(fd);
    return false;
  }
  if (!S_ISREG(st.st_mode)) {
    *err_out = S_ISDIR(st.st_mode) ? EISDIR : EINVAL;
    close(fd);
    return false;
  }
  size_t limit = MAX_SCRIPT_BYTES * 4 + 16;
  char chunk[16384];
  while (out->len < limit) {
    size_t want = limit - out->len;
    if (want > sizeof(chunk)) want = sizeof(chunk);
    ssize_t r = read(fd, chunk, want);
    if (r < 0) {
      if (errno == EINTR) continue;
      *err_out = errno;
      close(fd);
      return false;
    }
    if (r == 0) break;
    buf_put(out, chunk, (size_t)r);
    if (out->oom) {
      *err_out = ENOMEM;
      close(fd);
      return false;
    }
  }
  close(fd);
  return true;
}

bool stdio_prepare_script_stdin(
    const StdioArgv *a,
    const char *req_cwd,
    Buf *out_stdin,
    bool *is_repl_out,
    const char **err_msg) {
  bool is_repl = false;
  bool is_reset = false;
  bool is_help = false;
  bool want_stdin = false;
  bool has_eval = false;
  const char *eval_ptr = NULL;
  size_t eval_len = 0;
  const char *file_arg = NULL;
  size_t file_len = 0;
  const char *first_ptr = NULL;
  size_t first_len = 0;
  bool after_dash = false;
  for (size_t i = 1; i < a->count; i++) {
    if (!after_dash && stdio_str_eq(a, i, "--")) {
      after_dash = true;
      continue;
    }
    if (!after_dash) {
      if (stdio_str_eq(a, i, "--help") || stdio_str_eq(a, i, "-h")) {
        is_help = true;
        continue;
      }
      if (stdio_str_eq(a, i, "--repl") || stdio_str_eq(a, i, "--persist")) {
        is_repl = true;
        continue;
      }
      if (stdio_str_eq(a, i, "--reset")) {
        is_reset = true;
        continue;
      }
      if (stdio_str_eq(a, i, "--stdin")) {
        want_stdin = true;
        continue;
      }
      if (stdio_str_eq(a, i, "--close") || stdio_str_eq(a, i, "--ephemeral") || stdio_str_eq(a, i, "--cleanup")) continue;
      if (stdio_str_eq(a, i, "--timeout")) {
        if (i + 1 >= a->count) {
          *err_msg = "missing option value";
          return false;
        }
        i++;
        continue;
      }
      if (stdio_str_starts(a, i, "--timeout=")) continue;
      if (stdio_str_eq(a, i, "-e") || stdio_str_eq(a, i, "-c") || stdio_str_eq(a, i, "--eval")) {
        if (i + 1 >= a->count) {
          *err_msg = "missing -e/--eval value";
          return false;
        }
        i++;
        has_eval = true;
        eval_ptr = a->data[i];
        eval_len = a->lens[i];
        continue;
      }
      if (stdio_str_starts(a, i, "--eval=")) {
        has_eval = true;
        eval_ptr = a->data[i] + 7;
        eval_len = a->lens[i] - 7;
        continue;
      }
      if (stdio_str_eq(a, i, "-f") || stdio_str_eq(a, i, "--file")) {
        if (i + 1 >= a->count) {
          *err_msg = "missing -f/--file value";
          return false;
        }
        i++;
        file_arg = a->data[i];
        file_len = a->lens[i];
        continue;
      }
      if (stdio_str_starts(a, i, "--file=")) {
        file_arg = a->data[i] + 7;
        file_len = a->lens[i] - 7;
        continue;
      }
    }
    if (first_ptr == NULL) {
      first_ptr = a->data[i];
      first_len = a->lens[i];
    }
  }
  *is_repl_out = is_repl;
  if (is_help) return true;
  if (has_eval) {
    buf_put(out_stdin, eval_ptr, eval_len);
  } else if (file_arg != NULL) {
    if (memchr(file_arg, '\0', file_len) != NULL) {
      *err_msg = "invalid script file path";
      return false;
    }
    int ferr = 0;
    if (!stdio_read_file_bounded(file_arg, req_cwd, out_stdin, &ferr)) {
      *err_msg = "can't read script file";
      return false;
    }
  } else if (first_ptr != NULL && !(first_len == 1 && first_ptr[0] == '-')) {
    int ferr = 0;
    if (memchr(first_ptr, '\0', first_len) != NULL) {
      *err_msg = "invalid script file path";
      return false;
    }
    if (stdio_read_file_bounded(first_ptr, req_cwd, out_stdin, &ferr)) {
    } else if ((ferr == ENOENT || ferr == ENAMETOOLONG || ferr == ENOTDIR) && inline_code(first_ptr, is_repl)) {
      out_stdin->len = 0;
      buf_put(out_stdin, first_ptr, first_len);
    } else {
      *err_msg = "can't read script file";
      return false;
    }
  } else if ((first_ptr != NULL && first_len == 1 && first_ptr[0] == '-') || want_stdin) {
    *err_msg = "stdio mode requires a JSON \"stdin\" string for script stdin";
    return false;
  } else if (is_reset) {
    out_stdin->len = 0;
  } else {
    *err_msg = "ardia repl reads JavaScript from -e, -f, inline code, or a JSON \"stdin\" string in stdio mode";
    return false;
  }
  if (out_stdin->oom || !buf_utf8_replace_invalid(out_stdin)) {
    *err_msg = "out of memory";
    return false;
  }
  if (utf8_codepoints(out_stdin->data ? out_stdin->data : "", out_stdin->len) > MAX_SCRIPT_BYTES) {
    *err_msg = "The script is over 256 KB";
    return false;
  }
  return true;
}
