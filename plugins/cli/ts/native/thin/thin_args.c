#include "thin_internal.h"

const char *alias_of(const char *cmd) {
  static const char *const MAP[][2] = {
    {"evaluate", "eval"}, {"exit", "close"}, {"geolocation", "geo"}, {"goto", "open"},
    {"js", "eval"}, {"key", "press"}, {"navigate", "open"}, {"quit", "close"},
    {"refresh", "reload"}, {"scrollinto", "scrollintoview"}, {"shot", "screenshot"},
    {"snap", "snapshot"}, {"visit", "open"},
  };
  for (size_t i = 0; i < sizeof(MAP) / sizeof(MAP[0]); i++) {
    if (strcmp(cmd, MAP[i][0]) == 0) return MAP[i][1];
  }
  return cmd;
}

bool is_mutating(const char *canon) {
  static const char *const READ_ONLY[] = {"get", "help", "is", "links", "query", "version"};
  if (canon == NULL) return true;
  return !str_in(alias_of(canon), READ_ONLY, sizeof(READ_ONLY) / sizeof(READ_ONLY[0]));
}

static bool opaque_slot(const char *cmd, const char **pos, size_t npos) {
  if (!cmd) return false;
  const char *first = npos > 0 ? pos[0] : "";
  const char *second = npos > 1 ? pos[1] : "";
  if (strcmp(cmd, "set") == 0) {
    return (strcmp(first, "credentials") == 0 || strcmp(first, "auth") == 0) && (npos == 1 || npos == 2);
  }
  if (strcmp(cmd, "fill") == 0 || strcmp(cmd, "type") == 0) return npos == 1;
  if (strcmp(cmd, "keyboard") == 0) {
    return (strcmp(first, "type") == 0 || strcmp(first, "inserttext") == 0) && npos == 1;
  }
  if (strcmp(cmd, "cookies") == 0) return strcmp(first, "set") == 0 && npos == 2;
  if (strcmp(cmd, "storage") == 0) return strcmp(second, "set") == 0 && npos == 3;
  return false;
}

static bool command_owns(const char *cmd, const char *name) {
  if (!cmd) return false;
  if (strcmp(cmd, "diff") == 0) return strcmp(name, "--full") == 0;
  if (strcmp(cmd, "screenshot") == 0) return strcmp(name, "--annotate") == 0 || strcmp(name, "--full") == 0;
  if (strcmp(cmd, "stream") == 0) return strcmp(name, "--port") == 0;
  return false;
}

static bool command_launch_name(const char *cmd, const char *name) {
  if (!cmd) return false;
  if (strcmp(cmd, "wait") == 0) return strcmp(name, "--state") == 0;
  if (strcmp(cmd, "fill-otp") == 0) return strcmp(name, "--profile") == 0;
  return false;
}

static bool is_launch_only_or_hint(const char *name) {
  static const char *const LIST[] = {
    "--action-policy", "--allow-file-access", "--allowed-domains", "--args", "--auto-connect",
    "--ca-cert", "--color-scheme", "--config", "--confirm-actions", "--confirm-interactive",
    "--download-path", "--engine", "--executable-path", "--extension", "--headed", "--headers",
    "--hide-scrollbars", "--ignore-https-errors", "--model", "--no-ca-cert", "--profile",
    "--provider", "--proxy", "--proxy-bypass", "--quiet", "--restore", "--restore-check-fn",
    "--restore-check-text", "--restore-check-url", "--restore-save", "--session-name",
    "--state", "--user-agent", "--verbose", "--webgpu", "-p", "-q", "-v",
  };
  return str_in(name, LIST, sizeof(LIST) / sizeof(LIST[0]));
}

static bool is_wait_value_flag(const char *token) {
  static const char *const LIST[] = {"--regex", "--flags", "--text", "-t", "--fn", "-f", "--url", "-u", "--load", "-l", "--state"};
  return str_in(token, LIST, sizeof(LIST) / sizeof(LIST[0]));
}

bool split_globals(const char **in_argv, size_t in_len, Found *f, const char **rest, size_t *rest_len) {
  memset(f, 0, sizeof(*f));
  f->b_json = -1; f->b_full = -1; f->b_no_changes = -1; f->b_no_text = -1;
  f->b_humanize = -1; f->b_no_humanize = -1; f->b_content_boundaries = -1;
  f->b_no_content_boundaries = -1; f->b_annotate = -1; f->b_no_auto_dialog = -1;
  f->b_capture_console = -1; f->b_show = -1; f->b_pin_tab = -1; f->b_no_pin_tab = -1;
  f->b_debug = -1;

  const char **pos = malloc((in_len + 1) * sizeof(char *));
  if (!pos) return false;
  size_t npos = 0;
  size_t rlen = 0;
  const char *command = NULL;
  size_t idx = 0;

  while (idx < in_len) {
    const char *token = in_argv[idx++];
    if (strcmp(token, "--") == 0) {
      rest[rlen++] = token;
      while (idx < in_len) rest[rlen++] = in_argv[idx++];
      break;
    }
    if (command && strcmp(command, "fill") == 0 && npos == 0
        && (strcmp(token, "-s") == 0 || strcmp(token, "--selector") == 0 || strncmp(token, "--selector=", 11) == 0)) {
      const char *val = strncmp(token, "--selector=", 11) == 0 ? token + 11 : (idx < in_len ? in_argv[idx] : NULL);
      rest[rlen++] = token;
      if (strncmp(token, "--selector=", 11) != 0 && idx < in_len) rest[rlen++] = in_argv[idx++];
      if (val != NULL) pos[npos++] = val;
      continue;
    }
    if (command != NULL && opaque_slot(command, pos, npos)) {
      pos[npos++] = token;
      rest[rlen++] = token;
      continue;
    }
    if (command != NULL && strcmp(command, "wait") == 0 && idx < in_len && is_wait_value_flag(token)) {
      rest[rlen++] = token;
      rest[rlen++] = in_argv[idx++];
      continue;
    }
    char name_buf[64];
    const char *name = token;
    const char *inline_val = NULL;
    if (strncmp(token, "--", 2) == 0) {
      const char *eq = strchr(token, '=');
      if (eq != NULL) {
        size_t nlen = (size_t)(eq - token);
        if (nlen >= sizeof(name_buf)) {
          free(pos);
          return false;
        }
        memcpy(name_buf, token, nlen);
        name_buf[nlen] = '\0';
        name = name_buf;
        inline_val = eq + 1;
      }
    }
    bool owned = command_owns(command, name);
    static const char *const VAL_FLAGS[] = {
      "--cdp", "--data-dir", "--enable", "--expect-loader", "--idle-timeout", "--init-script",
      "--max-output", "--namespace", "--port", "--screenshot-dir", "--screenshot-format",
      "--screenshot-quality", "--session", "--ws",
    };
    if (!owned && str_in(name, VAL_FLAGS, sizeof(VAL_FLAGS) / sizeof(VAL_FLAGS[0]))) {
      const char *val = inline_val;
      if (val == NULL) {
        if (idx >= in_len) {
          free(pos);
          return false;
        }
        val = in_argv[idx++];
      }
      if (strcmp(name, "--cdp") == 0 || strcmp(name, "--ws") == 0 || strcmp(name, "--idle-timeout") == 0) {
        free(pos);
        return false;
      }
      if (strcmp(name, "--port") == 0) f->v_port = val;
      else if (strcmp(name, "--data-dir") == 0) f->v_data_dir = val;
      else if (strcmp(name, "--session") == 0) f->v_session = val;
      else if (strcmp(name, "--namespace") == 0) f->v_namespace = val;
      else if (strcmp(name, "--max-output") == 0) f->v_max_output = val;
      else if (strcmp(name, "--expect-loader") == 0) f->v_expect_loader = val;
      else if (strcmp(name, "--screenshot-dir") == 0) f->v_screenshot_dir = val;
      else if (strcmp(name, "--screenshot-format") == 0) f->v_screenshot_format = val;
      else if (strcmp(name, "--screenshot-quality") == 0) f->v_screenshot_quality = val;
      else if (strcmp(name, "--enable") == 0) {
        if (strchr(val, ',') != NULL) {
          free(pos);
          return false;
        }
        const char **grown = realloc(f->enable, (f->n_enable + 1) * sizeof(char *));
        if (!grown) {
          free(pos);
          return false;
        }
        f->enable = grown;
        f->enable[f->n_enable++] = val;
      } else if (strcmp(name, "--init-script") == 0) {
        const char **grown = realloc(f->init_scripts, (f->n_init_scripts + 1) * sizeof(char *));
        if (!grown) {
          free(pos);
          return false;
        }
        f->init_scripts = grown;
        f->init_scripts[f->n_init_scripts++] = val;
      }
      continue;
    }
    static const char *const B_FLAGS[] = {
      "--annotate", "--capture-console", "--content-boundaries", "--debug", "--full", "--humanize",
      "--json", "--no-auto-dialog", "--no-changes", "--no-content-boundaries", "--no-humanize",
      "--no-pin-tab", "--no-text", "--pin-tab", "--show",
    };
    if (!owned && str_in(name, B_FLAGS, sizeof(B_FLAGS) / sizeof(B_FLAGS[0]))) {
      if (inline_val != NULL && !is_ascii_only(inline_val)) {
        free(pos);
        return false;
      }
      int8_t bv = inline_val == NULL ? 1 : (str_truthy(inline_val) ? 1 : 0);
      if (strcmp(name, "--json") == 0) f->b_json = bv;
      else if (strcmp(name, "--full") == 0) f->b_full = bv;
      else if (strcmp(name, "--no-changes") == 0) f->b_no_changes = bv;
      else if (strcmp(name, "--no-text") == 0) f->b_no_text = bv;
      else if (strcmp(name, "--humanize") == 0) f->b_humanize = bv;
      else if (strcmp(name, "--no-humanize") == 0) f->b_no_humanize = bv;
      else if (strcmp(name, "--content-boundaries") == 0) f->b_content_boundaries = bv;
      else if (strcmp(name, "--no-content-boundaries") == 0) f->b_no_content_boundaries = bv;
      else if (strcmp(name, "--annotate") == 0) f->b_annotate = bv;
      else if (strcmp(name, "--no-auto-dialog") == 0) f->b_no_auto_dialog = bv;
      else if (strcmp(name, "--capture-console") == 0) f->b_capture_console = bv;
      else if (strcmp(name, "--show") == 0) f->b_show = bv;
      else if (strcmp(name, "--pin-tab") == 0) f->b_pin_tab = bv;
      else if (strcmp(name, "--no-pin-tab") == 0) f->b_no_pin_tab = bv;
      else if (strcmp(name, "--debug") == 0) f->b_debug = bv;
      continue;
    }
    if (command != NULL && command_launch_name(command, name)) {
      rest[rlen++] = token;
      continue;
    }
    if (is_launch_only_or_hint(name)) {
      free(pos);
      return false;
    }
    if (command == NULL && token[0] != '-') command = alias_of(token);
    else if (command != NULL && token[0] != '-') pos[npos++] = token;
    rest[rlen++] = token;
  }

  free(pos);
  *rest_len = rlen;
  return true;
}

static bool has_script_suffix(const char *s) {
  size_t len = strlen(s);
  if (len >= 3 && (strcmp(s + len - 3, ".js") == 0 || strcmp(s + len - 3, ".ts") == 0)) return true;
  if (len >= 4 && (strcmp(s + len - 4, ".mjs") == 0 || strcmp(s + len - 4, ".cjs") == 0)) return true;
  return false;
}

static bool is_regex_literal(const char *s) {
  if (s[0] != '/') return false;
  const char *p = s + 1;
  if (*p == '\0' || *p == '/' || *p == '\n') return false;
  while (*p && *p != '/' && *p != '\n') p++;
  if (*p != '/') return false;
  p++;
  while (*p) {
    if (strchr("dgimsuvy", *p) == NULL) return false;
    p++;
  }
  return true;
}

static bool is_number_div(const char *s) {
  const char *p = s;
  if (!isdigit((unsigned char)*p)) return false;
  while (isdigit((unsigned char)*p)) p++;
  if (*p == '.') {
    p++;
    if (!isdigit((unsigned char)*p)) return false;
    while (isdigit((unsigned char)*p)) p++;
  }
  if (*p != '/') return false;
  p++;
  if (!isdigit((unsigned char)*p)) return false;
  while (isdigit((unsigned char)*p)) p++;
  if (*p == '.') {
    p++;
    if (!isdigit((unsigned char)*p)) return false;
    while (isdigit((unsigned char)*p)) p++;
  }
  return *p == '\0';
}

static bool is_out_var(const char *s) {
  if (strncmp(s, "$out", 4) != 0 || !isdigit((unsigned char)s[4])) return false;
  for (const char *p = s + 4; *p; p++) {
    if (!isdigit((unsigned char)*p)) return false;
  }
  return true;
}

bool inline_code(const char *s, bool repl) {
  if (has_script_suffix(s)) return false;
  if (strpbrk(s, " ;(=+\n*{[`'\"") != NULL) return true;
  if (is_regex_literal(s) || is_number_div(s)) return true;
  if (repl && strchr(s, '/') == NULL && strchr(s, '$') == NULL) return true;
  return repl && is_out_var(s);
}

bool check_script_inline(const char **args, size_t nargs, const char **stdin_out, bool *is_repl_out) {
  bool is_repl = false;
  const char *eval_code = NULL;
  const char *first = NULL;
  size_t npos = 0;
  size_t i = 0;
  while (i < nargs) {
    const char *t = args[i++];
    if (strcmp(t, "--") == 0) return false;
    if (strcmp(t, "--repl") == 0 || strcmp(t, "--persist") == 0) {
      is_repl = true;
      continue;
    }
    if (strcmp(t, "--close") == 0 || strcmp(t, "--ephemeral") == 0 || strcmp(t, "--cleanup") == 0 || strcmp(t, "--reset") == 0) {
      continue;
    }
    if (strcmp(t, "--stdin") == 0 || strcmp(t, "--file") == 0 || strcmp(t, "-f") == 0
        || strncmp(t, "--file=", 7) == 0 || strncmp(t, "-f=", 3) == 0) {
      return false;
    }
    if (strcmp(t, "--timeout") == 0) {
      if (i >= nargs) return false;
      i++;
      continue;
    }
    if (strncmp(t, "--timeout=", 10) == 0) continue;
    if (strcmp(t, "--eval") == 0 || strcmp(t, "-e") == 0 || strcmp(t, "-c") == 0) {
      if (i >= nargs) return false;
      eval_code = args[i++];
      continue;
    }
    if (strncmp(t, "--eval=", 7) == 0) {
      eval_code = t + 7;
      continue;
    }
    if (t[0] == '-' && t[1] != '\0') return false;
    if (npos == 0) first = t;
    npos++;
  }
  if (npos > 1) return false;
  const char *src = NULL;
  if (eval_code != NULL) {
    src = eval_code;
  } else if (first != NULL && strcmp(first, "-") != 0) {
    if (first[0] == '~') return false;
    struct stat st;
    if (stat(first, &st) == 0) return false;
    int err = errno;
    if (err != ENOENT && err != ENAMETOOLONG && err != ENOTDIR) return false;
    if (!inline_code(first, is_repl)) return false;
    src = first;
  } else {
    return false;
  }
  if (utf8_codepoints(src, strlen(src)) > MAX_SCRIPT_BYTES) return false;
  *stdin_out = src;
  *is_repl_out = is_repl;
  return true;
}

bool eval_eligible(const char **args, size_t nargs) {
  bool code_given = false;
  for (size_t i = 0; i < nargs; i++) {
    const char *t = args[i];
    if (strcmp(t, "--stdin") == 0 || strncmp(t, "--stdin=", 8) == 0 || strcmp(t, "--out") == 0 || strncmp(t, "--out=", 6) == 0) return false;
    if (strcmp(t, "--timeout") == 0 || strcmp(t, "--max-output") == 0) {
      i++;
      continue;
    }
    if (t[0] != '-' || strcmp(t, "-") == 0) code_given = true;
  }
  return code_given;
}

static bool is_relative_url(const char *u) {
  if (strncmp(u, "//", 2) == 0) return false;
  return u[0] == '/' || u[0] == '?' || u[0] == '#' || strncmp(u, "./", 2) == 0 || strncmp(u, "../", 3) == 0;
}

bool read_eligible(const char **args, size_t nargs, bool *beside_if_busy) {
  static const char *const READ_BOOL[] = {"--outline", "--scroll", "--list", "--data", "--nav"};
  static const char *const READ_VAL[] = {
    "--filter", "--timeout", "--links", "--limit", "--selector", "-s", "--match", "--fields", "--where", "--block",
  };
  bool has_links = false, has_scroll = false, has_list = false, has_pos = false, has_rel = false;
  for (size_t i = 0; i < nargs; i++) {
    const char *t = args[i];
    if (strcmp(t, "--") == 0 || strcmp(t, "-") == 0) return false;
    if (t[0] == '-') {
      if (str_in(t, READ_BOOL, sizeof(READ_BOOL) / sizeof(READ_BOOL[0]))) {
        if (strcmp(t, "--scroll") == 0) has_scroll = true;
        else if (strcmp(t, "--list") == 0) has_list = true;
        continue;
      }
      if (str_in(t, READ_VAL, sizeof(READ_VAL) / sizeof(READ_VAL[0]))) {
        if (i + 1 >= nargs) return false;
        if (strcmp(t, "--links") == 0) has_links = true;
        i++;
        continue;
      }
      const char *eq = strchr(t, '=');
      if (eq != NULL && strncmp(t, "--", 2) == 0) {
        char nbuf[32];
        size_t nlen = (size_t)(eq - t);
        if (nlen < sizeof(nbuf)) {
          memcpy(nbuf, t, nlen);
          nbuf[nlen] = '\0';
          if (str_in(nbuf, READ_VAL, sizeof(READ_VAL) / sizeof(READ_VAL[0]))) {
            if (strcmp(nbuf, "--links") == 0) has_links = true;
            continue;
          }
        }
      }
      return false;
    }
    has_pos = true;
    if (is_relative_url(t)) has_rel = true;
  }
  *beside_if_busy = !has_links && !has_scroll && !has_list && has_pos && !has_rel;
  return true;
}

static bool parse_seconds_ms_strict(const char *s, int64_t *out_ms) {
  if (!s || !s[0] || !is_ascii_only(s)) return false;
  while (*s == ' ' || *s == '\t') s++;
  size_t len = strlen(s);
  while (len > 0 && (s[len - 1] == ' ' || s[len - 1] == '\t')) len--;
  if (len == 0 || len > 24) return false;
  double mult = 1.0;
  if (len > 2 && s[len - 2] == 'm' && s[len - 1] == 's') {
    mult = 1.0;
    len -= 2;
  } else if (len > 1 && s[len - 1] == 's') {
    mult = 1000.0;
    len -= 1;
  } else if (len > 1 && s[len - 1] == 'm') {
    mult = 60000.0;
    len -= 1;
  }
  if (len == 0) return false;
  bool seen_dot = false;
  for (size_t i = 0; i < len; i++) {
    if (s[i] == '.') {
      if (seen_dot || i == 0 || i + 1 == len) return false;
      seen_dot = true;
    } else if (!isdigit((unsigned char)s[i])) {
      return false;
    }
  }
  char tmp[32];
  memcpy(tmp, s, len);
  tmp[len] = '\0';
  char *end = NULL;
  errno = 0;
  double v = strtod(tmp, &end);
  if (errno != 0 || end != tmp + len || !isfinite(v) || !(v >= 0.0 && v <= 86400000.0)) return false;
  double ms = v * mult;
  if (!isfinite(ms) || !(ms >= 0.0 && ms <= 86400000.0)) return false;
  *out_ms = (int64_t)ms;
  return true;
}

bool compute_deadline_ms(const char **rest, size_t rlen, int64_t default_timeout_ms, int64_t *out_ms) {
  const char *cmd = rlen > 0 ? rest[0] : "";
  int64_t given_ms = -1;
  for (size_t i = 1; i < rlen; i++) {
    if (strcmp(rest[i], "--") == 0) break;
    const char *raw = NULL;
    if (strcmp(rest[i], "--timeout") == 0 && i + 1 < rlen) raw = rest[++i];
    else if (strncmp(rest[i], "--timeout=", 10) == 0) raw = rest[i] + 10;
    if (raw != NULL) {
      int64_t parsed = 0;
      if (!parse_seconds_ms_strict(raw, &parsed)) return false;
      given_ms = parsed;
    }
  }
  int64_t cmd_limit = 120000;
  if (strcmp(cmd, "read") == 0 || strcmp(cmd, "record") == 0 || strcmp(cmd, "batch") == 0) cmd_limit = 600000;
  else if (strcmp(cmd, "script") == 0) cmd_limit = (given_ms > 0 ? given_ms : 90000) + 30000;
  else if (strcmp(cmd, "wait") == 0) {
    int64_t base = given_ms > 0 ? given_ms : default_timeout_ms;
    for (size_t i = 1; i < rlen && given_ms <= 0; i++) {
      if (isdigit((unsigned char)rest[i][0])) {
        int64_t plain = 0;
        if (!parse_seconds_ms_strict(rest[i], &plain)) return false;
        if (plain > 0) {
          base = plain;
          break;
        }
      }
    }
    if (base + 30000 > cmd_limit) cmd_limit = base + 30000;
  }
  if (given_ms > 0 && given_ms + 30000 > cmd_limit) cmd_limit = given_ms + 30000;
  int64_t queue_wait = strcmp(cmd, "script") == 0 && given_ms > 300000 ? given_ms : 300000;
  *out_ms = queue_wait + cmd_limit + 30000;
  return true;
}
