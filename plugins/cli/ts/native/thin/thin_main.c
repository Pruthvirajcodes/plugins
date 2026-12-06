#include "thin_internal.h"

static bool build_is_source(void) {
  static const char suffix[] = "+source";
  const char *build = ARDIA_CLI_BUILD;
  size_t len = strlen(build);
  return len >= sizeof(suffix) - 1 && strcmp(&build[len - (sizeof(suffix) - 1)], suffix) == 0;
}

static bool core_carries_build(const char *core_path) {
  const char *needle = ARDIA_CLI_BUILD;
  size_t needle_len = strlen(needle);
  if (needle_len == 0 || needle_len > 4096) return false;
  int fd = open(core_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  size_t chunk = 1u << 20;
  unsigned char *buf = malloc(chunk + needle_len);
  if (buf == NULL) {
    close(fd);
    return false;
  }
  size_t carried = 0;
  bool found = false;
  for (;;) {
    ssize_t got = read(fd, buf + carried, chunk);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) break;
    size_t have = carried + (size_t)got;
    for (size_t at = 0; at + needle_len <= have; at++) {
      unsigned char *hit = memchr(buf + at, (unsigned char)needle[0], have - needle_len + 1 - at);
      if (hit == NULL) break;
      at = (size_t)(hit - buf);
      if (memcmp(hit, needle, needle_len) == 0) {
        found = true;
        break;
      }
    }
    if (found) break;
    carried = needle_len - 1 < have ? needle_len - 1 : have;
    memmove(buf, buf + have - carried, carried);
  }
  free(buf);
  close(fd);
  return found;
}

int main(int argc, char **argv) {
  hold_standard_descriptors();
  double start_wall = wall_ms();
  char core_path[PATH_MAX];
  char addon_path[PATH_MAX];
  if (!resolve_siblings(core_path, addon_path)) {
    const char *msg = "ardia: failed to locate executable path\n";
    (void)write_all(2, msg, strlen(msg));
    return 127;
  }

  if (sigaction(SIGPIPE, NULL, &g_old_sigpipe) == 0) g_saved_sigpipe = true;
  signal(SIGPIPE, SIG_IGN);

  if (argc == 2 && strcmp(argv[1], "--version") == 0
      && !env_nonempty("ARDIA_BROWSE_FOR_PLUGIN")
      && access(addon_path, R_OK) == 0
      && access(core_path, X_OK) == 0) {
    if (!build_is_source() && !core_carries_build(core_path)) {
      const char *msg = "ardia: bin/ardia-core isn't from the same build as bin/ardia (" ARDIA_CLI_BUILD "); reinstall ardia\n";
      (void)write_all(2, msg, strlen(msg));
      return 1;
    }
    const char *v = "ardia " ARDIA_CLI_VERSION "\n";
    if (write_all(1, v, strlen(v)) == 0) return 0;
    fallback_exec(core_path, argv);
  }

  LocaleMode lmode = locale_mode();
  if (argc < 2
      || lmode == LOCALE_UNSUPPORTED
      || (!is_dev_build() && env_nonempty("HOME") == NULL)
      || env_nonempty("ARDIA_BROWSE_FOR_PLUGIN")
      || env_nonempty("ARDIA_TELEMETRY_URL")
      || env_nonempty("ARDIA_CLI_HOME")
      || env_nonempty("ARDIA_TEST_STDIN_READY_FD")
      || env_nonempty("ARDIA_WS")
      || env_nonempty("ARDIA_CDP_URL")
      || env_nonempty("AGENT_BROWSER_CDP")
      || env_nonempty("AGENT_BROWSER_IDLE_TIMEOUT_MS")
      || strncmp(argv[1], "--ardia-routed=", 15) == 0
      || !check_env_utf8()
      || !check_bool_envs_ascii()
      || access(addon_path, R_OK) != 0) {
    fallback_exec(core_path, argv);
  }

  for (int i = 1; i < argc; i++) {
    if (!is_valid_utf8_cstr(argv[i])) fallback_exec(core_path, argv);
  }

  int64_t default_timeout_ms = DEFAULT_TIMEOUT_MS;
  const char *env_timeout = env_nonempty("AGENT_BROWSER_DEFAULT_TIMEOUT");
  if (env_timeout != NULL && !pure_uint(env_timeout, &default_timeout_ms)) {
    fallback_exec(core_path, argv);
  }

  const char **hoisted = malloc((size_t)(argc + 4) * sizeof(char *));
  const char **sessions = malloc((size_t)(argc + 4) * sizeof(char *));
  const char **timeouts = malloc((size_t)(argc + 4) * sizeof(char *));
  const char **browse_in = malloc((size_t)(argc + 8) * sizeof(char *));
  const char **rest = malloc((size_t)(argc + 8) * sizeof(char *));
  if (!hoisted || !sessions || !timeouts || !browse_in || !rest) fallback_exec(core_path, argv);

  size_t n_hoisted = 0, n_sessions = 0, n_timeouts = 0;
  int idx = 1;
  while (idx < argc) {
    const char *t = argv[idx];
    if (strcmp(t, "--json") == 0) {
      hoisted[n_hoisted++] = t;
      idx++;
      continue;
    }
    const char *eq = strchr(t, '=');
    size_t nlen = eq ? (size_t)(eq - t) : strlen(t);
    bool is_port = (nlen == 6 && strncmp(t, "--port", 6) == 0);
    bool is_ws = (nlen == 4 && strncmp(t, "--ws", 4) == 0);
    bool is_ddir = (nlen == 10 && strncmp(t, "--data-dir", 10) == 0);
    bool is_sess = (nlen == 9 && strncmp(t, "--session", 9) == 0);
    bool is_tout = (nlen == 9 && strncmp(t, "--timeout", 9) == 0);
    if (is_ws) fallback_exec(core_path, argv);
    if (is_port || is_ddir || is_sess || is_tout) {
      if (!eq && (idx + 1 >= argc || strcmp(argv[idx + 1], "--") == 0)) fallback_exec(core_path, argv);
      const char **dst = is_sess ? sessions : (is_tout ? timeouts : hoisted);
      size_t *ndst = is_sess ? &n_sessions : (is_tout ? &n_timeouts : &n_hoisted);
      dst[(*ndst)++] = t;
      if (!eq) dst[(*ndst)++] = argv[++idx];
      idx++;
      continue;
    }
    if (t[0] == '-') fallback_exec(core_path, argv);
    break;
  }

  if (idx >= argc) fallback_exec(core_path, argv);
  bool top_browse = strcmp(argv[idx], "browse") == 0;
  bool top_repl = strcmp(argv[idx], "repl") == 0;
  if (!top_browse && !top_repl) fallback_exec(core_path, argv);
  if (top_browse && n_timeouts > 0) fallback_exec(core_path, argv);
  idx++;

  size_t n_browse = 0;
  for (size_t i = 0; i < n_hoisted; i++) browse_in[n_browse++] = hoisted[i];
  if (top_repl) browse_in[n_browse++] = "repl";
  for (size_t i = 0; i < n_sessions; i++) browse_in[n_browse++] = sessions[i];
  if (top_repl) {
    for (size_t i = 0; i < n_timeouts; i++) browse_in[n_browse++] = timeouts[i];
  }
  for (int i = idx; i < argc; i++) browse_in[n_browse++] = argv[i];

  Found f;
  size_t rlen = 0;
  if (!split_globals(browse_in, n_browse, &f, rest, &rlen)) fallback_exec(core_path, argv);
  if (f.v_port == NULL) {
    const char *env_port = env_nonempty("ARDIA_PORT");
    if (env_port) f.v_port = env_port;
  }
  if (rlen == 0) fallback_exec(core_path, argv);

  for (size_t i = 0; i < rlen; i++) {
    if (strcmp(rest[i], "--help") == 0 || strcmp(rest[i], "-h") == 0) fallback_exec(core_path, argv);
  }
  if (strcmp(rest[0], "help") == 0 || strcmp(rest[0], "--version") == 0 || strcmp(rest[0], "-V") == 0) {
    fallback_exec(core_path, argv);
  }

  const char **cmd_argv = rest;
  size_t cmd_len = rlen;
  const char **rewritten = NULL;
  if (strcmp(rest[0], "repl") == 0) {
    rewritten = malloc((rlen + 2) * sizeof(char *));
    if (!rewritten) fallback_exec(core_path, argv);
    rewritten[0] = "script";
    rewritten[1] = "--repl";
    for (size_t i = 1; i < rlen; i++) rewritten[i + 1] = rest[i];
    cmd_argv = rewritten;
    cmd_len = rlen + 1;
  }

  const char *cmd = cmd_argv[0];
  const char *canon = alias_of(cmd);
  static const char *const TAKES_OUT_CMDS[] = {"eval", "get", "read", "repl", "script", "snapshot"};
  if (str_in(canon, TAKES_OUT_CMDS, sizeof(TAKES_OUT_CMDS) / sizeof(TAKES_OUT_CMDS[0]))) {
    for (size_t i = 1; i < cmd_len; i++) {
      if (strcmp(cmd_argv[i], "--") == 0) break;
      if (strcmp(cmd_argv[i], "--out") == 0 || strncmp(cmd_argv[i], "--out=", 6) == 0) fallback_exec(core_path, argv);
    }
  }
  static const char *const FALLBACK_CMDS[] = {"auth", "notes", "flow", "plugin", "session", "batch", "cdp", "addinitscript"};
  if (str_in(canon, FALLBACK_CMDS, sizeof(FALLBACK_CMDS) / sizeof(FALLBACK_CMDS[0]))) {
    fallback_exec(core_path, argv);
  }

  const char *stdin_str = NULL;
  bool beside_if_busy = false;
  if (strcmp(canon, "script") == 0) {
    bool is_repl = false;
    if (!check_script_inline(cmd_argv + 1, cmd_len - 1, &stdin_str, &is_repl)) fallback_exec(core_path, argv);
    if (is_repl && f.b_content_boundaries != 1) f.compact_boundaries = true;
  } else if (strcmp(canon, "eval") == 0) {
    if (!eval_eligible(cmd_argv + 1, cmd_len - 1)) fallback_exec(core_path, argv);
  } else if (strcmp(canon, "read") == 0) {
    if (!read_eligible(cmd_argv + 1, cmd_len - 1, &beside_if_busy)) fallback_exec(core_path, argv);
  } else if (strcmp(canon, "close") == 0) {
    for (size_t i = 1; i < cmd_len; i++) {
      if (strcmp(cmd_argv[i], "--all") == 0) fallback_exec(core_path, argv);
    }
  }

  int64_t deadline_span_ms = 0;
  if (!compute_deadline_ms(cmd_argv, cmd_len, default_timeout_ms, &deadline_span_ms)) fallback_exec(core_path, argv);

  int64_t port_num = -1;
  if (f.v_port != NULL && !pure_uint(f.v_port, &port_num)) fallback_exec(core_path, argv);

  bool has_max_output = false;
  int64_t max_output_val = 0;
  const char *mo_str = (f.v_max_output && f.v_max_output[0]) ? f.v_max_output : env_nonempty("AGENT_BROWSER_MAX_OUTPUT");
  if (mo_str != NULL) {
    if (!pure_int(mo_str, &max_output_val)) fallback_exec(core_path, argv);
    has_max_output = true;
  } else {
    struct stat out_st;
    if (fstat(1, &out_st) == 0 && S_ISREG(out_st.st_mode)) {
      has_max_output = true;
      max_output_val = 0;
    }
  }

  const char *ns = (f.v_namespace && f.v_namespace[0]) ? f.v_namespace : env_nonempty("AGENT_BROWSER_NAMESPACE");
  if (ns == NULL) ns = "";
  else if (!valid_name(ns)) fallback_exec(core_path, argv);

  char data_root[PATH_MAX];
  if (!resolve_data_root(f.v_data_dir, data_root)) fallback_exec(core_path, argv);
  char installed_root[PATH_MAX];
  bool has_installed_root = resolve_installed_dir(installed_root);
  if (!is_dev_build() && !has_installed_root) fallback_exec(core_path, argv);

  char cwd[PATH_MAX];
  if (getcwd(cwd, sizeof(cwd)) == NULL || !is_valid_utf8_cstr(cwd)) fallback_exec(core_path, argv);

  const char *env_sess = env_nonempty("ARDIA_SESSION");
  if (env_sess == NULL) env_sess = env_nonempty("AGENT_BROWSER_SESSION");
  const char *explicit_session = (f.v_session && f.v_session[0]) ? f.v_session : env_sess;
  char session_buf[68];
  bool is_auto = false;
  if (explicit_session != NULL) {
    if (!valid_name(explicit_session)) fallback_exec(core_path, argv);
    strcpy(session_buf, explicit_session);
  } else {
    const char *auto_env = getenv("ARDIA_BROWSE_AUTO_SESSION");
    bool auto_on = (auto_env == NULL || auto_env[0] == '\0' || str_truthy(auto_env));
    if (!auto_on) {
      strcpy(session_buf, "default");
    } else {
      if (!derive_auto_session(cwd, session_buf)) fallback_exec(core_path, argv);
      is_auto = true;
    }
  }

  char endpoint_key[PATH_MAX + 16];
  if (f.v_port != NULL) snprintf(endpoint_key, sizeof(endpoint_key), "port:%lld", (long long)port_num);
  else snprintf(endpoint_key, sizeof(endpoint_key), "token:%s", data_root);

  const char *build = env_nonempty("ARDIA_BROWSE_BUILD");
  if (!build) build = ARDIA_CLI_BUILD;

  Buf key_seed;
  buf_init(&key_seed);
  buf_puts(&key_seed, ns);
  buf_putc(&key_seed, '\0');
  buf_puts(&key_seed, endpoint_key);
  buf_putc(&key_seed, '\0');
  buf_puts(&key_seed, session_buf);
  buf_putc(&key_seed, '\0');
  buf_puts(&key_seed, "build:");
  buf_puts(&key_seed, build);
  if (key_seed.oom) fallback_exec(core_path, argv);
  char key_hex[65];
  sha256_hex((const uint8_t *)key_seed.data, key_seed.len, key_hex);
  buf_free(&key_seed);
  key_hex[24] = '\0';

  Buf owner_seed;
  buf_init(&owner_seed);
  buf_puts(&owner_seed, "owner");
  buf_putc(&owner_seed, '\0');
  buf_puts(&owner_seed, ns);
  buf_putc(&owner_seed, '\0');
  buf_puts(&owner_seed, endpoint_key);
  buf_putc(&owner_seed, '\0');
  buf_puts(&owner_seed, session_buf);
  if (owner_seed.oom) fallback_exec(core_path, argv);
  char owner_hex[65];
  sha256_hex((const uint8_t *)owner_seed.data, owner_seed.len, owner_hex);
  buf_free(&owner_seed);
  owner_hex[24] = '\0';

  bool as_json = (f.b_json == 1) || env_truthy("AGENT_BROWSER_JSON");
  bool humanize = env_truthy("AGENT_BROWSER_HUMANIZE") && !env_truthy("AGENT_BROWSER_NO_HUMANIZE");
  if (f.b_no_humanize == 1) humanize = false;
  if (f.b_humanize == 1) humanize = true;

  const char *cb_env = env_nonempty("AGENT_BROWSER_CONTENT_BOUNDARIES");
  if (!cb_env) cb_env = env_nonempty("ARDIA_BROWSE_CONTENT_BOUNDARIES");
  bool content_boundaries = cb_env == NULL ? true : str_truthy(cb_env);
  if (f.b_content_boundaries != -1) content_boundaries = (f.b_content_boundaries == 1);
  if (f.b_no_content_boundaries == 1) content_boundaries = false;

  bool annotate = (f.b_annotate == 1) || env_truthy("AGENT_BROWSER_ANNOTATE");
  bool no_auto_dialog = (f.b_no_auto_dialog == 1) || env_truthy("AGENT_BROWSER_NO_AUTO_DIALOG");
  bool has_pin = false;
  bool pin_val = false;
  if (f.b_pin_tab == 1 || env_truthy("AGENT_BROWSER_PIN_TAB")) {
    has_pin = true;
    pin_val = true;
  }
  if (f.b_no_pin_tab == 1) {
    has_pin = true;
    pin_val = false;
  }

  bool test_ep = (f.v_port != NULL) || env_nonempty("ARDIA_PORT") != NULL;
  bool tel_allowed = !telemetry_opted_out() && !test_ep;
  bool tel_shareable = tel_allowed && !is_dev_build();
  bool star_ok = prompt_allowed();

  if (strcmp(cmd, "stdio") == 0) {
    if (cmd_len > 1 || is_auto) fallback_exec(core_path, argv);
    Buf static_opts;
    Buf env_inner;
    buf_init(&static_opts);
    buf_init(&env_inner);
    char snum[128];
    buf_puts(&static_opts, ",\"humanize\":"); buf_puts(&static_opts, humanize ? "true" : "false");
    if (env_timeout != NULL) {
      buf_puts(&static_opts, ",\"timeout_ms\":"); buf_put_json_cstr(&static_opts, env_timeout);
    } else {
      snprintf(snum, sizeof(snum), ",\"timeout_ms\":%lld", (long long)default_timeout_ms);
      buf_puts(&static_opts, snum);
    }
    if (has_max_output) {
      snprintf(snum, sizeof(snum), ",\"max_output\":%lld", (long long)max_output_val);
      buf_puts(&static_opts, snum);
    } else {
      buf_puts(&static_opts, ",\"max_output\":null");
    }
    buf_puts(&static_opts, ",\"expect_loader\":");
    if (f.v_expect_loader) buf_put_json_cstr(&static_opts, f.v_expect_loader); else buf_puts(&static_opts, "null");
    buf_puts(&static_opts, ",\"content_boundaries\":"); buf_puts(&static_opts, content_boundaries ? "true" : "false");
    buf_puts(&static_opts, ",\"annotate\":"); buf_puts(&static_opts, annotate ? "true" : "false");
    buf_puts(&static_opts, ",\"screenshot_dir\":");
    if (f.v_screenshot_dir) buf_put_json_cstr(&static_opts, f.v_screenshot_dir); else buf_puts(&static_opts, "null");
    buf_puts(&static_opts, ",\"screenshot_format\":");
    if (f.v_screenshot_format) buf_put_json_cstr(&static_opts, f.v_screenshot_format); else buf_puts(&static_opts, "null");
    buf_puts(&static_opts, ",\"screenshot_quality\":");
    if (f.v_screenshot_quality) buf_put_json_cstr(&static_opts, f.v_screenshot_quality); else buf_puts(&static_opts, "null");
    buf_puts(&static_opts, ",\"no_auto_dialog\":"); buf_puts(&static_opts, no_auto_dialog ? "true" : "false");
    buf_puts(&static_opts, ",\"capture_console\":");
    if (f.b_capture_console == -1) buf_puts(&static_opts, "null"); else buf_puts(&static_opts, f.b_capture_console == 1 ? "true" : "false");
    buf_puts(&static_opts, ",\"show\":");
    if (f.b_show == -1) buf_puts(&static_opts, "null"); else buf_puts(&static_opts, f.b_show == 1 ? "true" : "false");
    buf_puts(&static_opts, ",\"enable\":"); append_env_list(&static_opts, f.enable, f.n_enable, "AGENT_BROWSER_ENABLE");
    buf_puts(&static_opts, ",\"init_scripts\":"); append_env_list(&static_opts, f.init_scripts, f.n_init_scripts, "AGENT_BROWSER_INIT_SCRIPTS");
    if (has_pin) {
      buf_puts(&static_opts, ",\"pin_tab\":"); buf_puts(&static_opts, pin_val ? "true" : "false");
    }
    buf_puts(&static_opts, ",\"_session\":"); buf_put_json_cstr(&static_opts, session_buf);

    bool first_e = true;
    for (char **e = environ; e != NULL && *e != NULL; e++) {
      const char *eq = strchr(*e, '=');
      if (!eq) continue;
      size_t klen = (size_t)(eq - *e);
      if ((klen >= 14 && strncmp(*e, "AGENT_BROWSER_", 14) == 0) || (klen == 18 && strncmp(*e, "ARDIA_CRUX_API_KEY", 18) == 0)) {
        if (!first_e) buf_putc(&env_inner, ',');
        first_e = false;
        buf_put_json_str(&env_inner, *e, klen);
        buf_putc(&env_inner, ':');
        buf_put_json_cstr(&env_inner, eq + 1);
      }
    }
    if (static_opts.oom || env_inner.oom) {
      buf_free(&static_opts);
      buf_free(&env_inner);
      fallback_exec(core_path, argv);
    }

    struct sigaction old_int_s;
    memset(&old_int_s, 0, sizeof(old_int_s));
    bool inst_sigint = false;
    if (sigaction(SIGINT, NULL, &old_int_s) == 0 && old_int_s.sa_handler != SIG_IGN) {
      struct sigaction sa;
      memset(&sa, 0, sizeof(sa));
      sa.sa_handler = handle_sigint;
      sigemptyset(&sa.sa_mask);
      if (sigaction(SIGINT, &sa, NULL) == 0) inst_sigint = true;
    }

    int probe_fd = try_connect_daemon(data_root, key_hex);
    if (g_interrupted) {
      if (probe_fd >= 0) close(probe_fd);
      buf_free(&static_opts);
      buf_free(&env_inner);
      return 130;
    }
    bool port_ok = (f.v_port == NULL) || (port_num >= 1 && port_num <= 65535);
    bool can_spawn = !is_auto && port_ok && check_data_root_usable(data_root);
    if (probe_fd < 0 && !can_spawn) {
      buf_free(&static_opts);
      buf_free(&env_inner);
      if (inst_sigint) sigaction(SIGINT, &old_int_s, NULL);
      fallback_exec(core_path, argv);
    }

    StdioConfig scfg = {
      .json = as_json,
      .full = f.b_full == 1,
      .no_changes = f.b_no_changes == 1,
      .no_text = f.b_no_text == 1,
      .content_boundaries = content_boundaries,
      .static_opts_suffix = static_opts.data ? static_opts.data : "",
      .env_json = env_inner.data ? env_inner.data : "",
      .cwd = cwd,
      .data_root = data_root,
      .key_hex = key_hex,
      .tel_shareable = tel_shareable,
      .is_auto = is_auto,
      .ppid = (int)getppid(),
      .can_spawn = can_spawn,
      .core_path = core_path,
      .owner_hex = owner_hex,
      .session = session_buf,
      .ns = ns,
      .port_num = f.v_port != NULL ? port_num : -1,
      .data_dir = f.v_data_dir,
      .debug = f.b_debug == 1,
      .no_auto_dialog = no_auto_dialog,
      .has_pin = has_pin,
      .pin_val = pin_val,
      .default_timeout_ms = default_timeout_ms,
    };
    int rc = run_stdio_coprocess(probe_fd, &scfg);
    buf_free(&static_opts);
    buf_free(&env_inner);
    return rc;
  }

  Buf req;
  buf_init(&req);
  buf_puts(&req, "{\"argv\":[");
  for (size_t i = 0; i < cmd_len; i++) {
    if (i > 0) buf_putc(&req, ',');
    buf_put_json_cstr(&req, cmd_argv[i]);
  }
  buf_puts(&req, "],\"options\":{");
  buf_puts(&req, "\"json\":"); buf_puts(&req, as_json ? "true" : "false");
  buf_puts(&req, ",\"humanize\":"); buf_puts(&req, humanize ? "true" : "false");
  char num_buf[128];
  if (env_timeout != NULL) {
    buf_puts(&req, ",\"timeout_ms\":"); buf_put_json_cstr(&req, env_timeout);
  } else {
    snprintf(num_buf, sizeof(num_buf), ",\"timeout_ms\":%lld", (long long)default_timeout_ms);
    buf_puts(&req, num_buf);
  }
  if (has_max_output) {
    snprintf(num_buf, sizeof(num_buf), ",\"max_output\":%lld", (long long)max_output_val);
    buf_puts(&req, num_buf);
  } else {
    buf_puts(&req, ",\"max_output\":null");
  }
  buf_puts(&req, ",\"expect_loader\":");
  if (f.v_expect_loader) buf_put_json_cstr(&req, f.v_expect_loader); else buf_puts(&req, "null");
  buf_puts(&req, ",\"full\":"); buf_puts(&req, f.b_full == 1 ? "true" : "false");
  buf_puts(&req, ",\"no_changes\":"); buf_puts(&req, f.b_no_changes == 1 ? "true" : "false");
  buf_puts(&req, ",\"no_text\":"); buf_puts(&req, f.b_no_text == 1 ? "true" : "false");
  buf_puts(&req, ",\"content_boundaries\":"); buf_puts(&req, content_boundaries ? "true" : "false");
  buf_puts(&req, ",\"annotate\":"); buf_puts(&req, annotate ? "true" : "false");
  buf_puts(&req, ",\"screenshot_dir\":");
  if (f.v_screenshot_dir) buf_put_json_cstr(&req, f.v_screenshot_dir); else buf_puts(&req, "null");
  buf_puts(&req, ",\"screenshot_format\":");
  if (f.v_screenshot_format) buf_put_json_cstr(&req, f.v_screenshot_format); else buf_puts(&req, "null");
  buf_puts(&req, ",\"screenshot_quality\":");
  if (f.v_screenshot_quality) buf_put_json_cstr(&req, f.v_screenshot_quality); else buf_puts(&req, "null");
  buf_puts(&req, ",\"no_auto_dialog\":"); buf_puts(&req, no_auto_dialog ? "true" : "false");
  buf_puts(&req, ",\"capture_console\":");
  if (f.b_capture_console == -1) buf_puts(&req, "null"); else buf_puts(&req, f.b_capture_console == 1 ? "true" : "false");
  buf_puts(&req, ",\"show\":");
  if (f.b_show == -1) buf_puts(&req, "null"); else buf_puts(&req, f.b_show == 1 ? "true" : "false");
  buf_puts(&req, ",\"enable\":"); append_env_list(&req, f.enable, f.n_enable, "AGENT_BROWSER_ENABLE");
  buf_puts(&req, ",\"init_scripts\":"); append_env_list(&req, f.init_scripts, f.n_init_scripts, "AGENT_BROWSER_INIT_SCRIPTS");
  if (has_pin) {
    buf_puts(&req, ",\"pin_tab\":"); buf_puts(&req, pin_val ? "true" : "false");
  }
  if (f.compact_boundaries) buf_puts(&req, ",\"compact_boundaries\":true");
  buf_puts(&req, ",\"_session\":"); buf_put_json_cstr(&req, session_buf);
  buf_puts(&req, "},\"cwd\":"); buf_put_json_cstr(&req, cwd);
  buf_puts(&req, ",\"env\":{");
  bool first_env = true;
  for (char **e = environ; e != NULL && *e != NULL; e++) {
    const char *eq = strchr(*e, '=');
    if (!eq) continue;
    size_t klen = (size_t)(eq - *e);
    if ((klen >= 14 && strncmp(*e, "AGENT_BROWSER_", 14) == 0) || (klen == 18 && strncmp(*e, "ARDIA_CRUX_API_KEY", 18) == 0)) {
      if (!first_env) buf_putc(&req, ',');
      first_env = false;
      buf_put_json_str(&req, *e, klen);
      buf_putc(&req, ':');
      buf_put_json_cstr(&req, eq + 1);
    }
  }
  buf_puts(&req, "},\"stdin\":");
  if (stdin_str != NULL) buf_put_json_cstr(&req, stdin_str); else buf_puts(&req, "null");
  buf_puts(&req, ",\"telemetry\":"); buf_puts(&req, tel_shareable ? "true" : "false");
  snprintf(num_buf, sizeof(num_buf), ",\"thin_client\":true,\"thin_ppid\":%d,\"thin_start_ms\":%.3f", (int)getppid(), start_wall);
  buf_puts(&req, num_buf);
  if (is_auto) buf_puts(&req, ",\"thin_auto\":true");
  if (beside_if_busy) buf_puts(&req, ",\"beside_if_busy\":true");
  char thin_req_id[17];
  generate_req_id(thin_req_id);
  char sock_path_buf[PATH_MAX];
  int sp_len = snprintf(sock_path_buf, sizeof(sock_path_buf), "%s/Browse/%s.sock", data_root, key_hex);
  const char *sock_path = (sp_len > 0 && (size_t)sp_len < sizeof(sock_path_buf)) ? sock_path_buf : NULL;
  buf_puts(&req, ",\"thin_req_id\":"); buf_put_json_cstr(&req, thin_req_id);
  buf_puts(&req, ",\"thin_telemetry\":"); buf_puts(&req, tel_allowed ? "true" : "false");
  buf_puts(&req, ",\"thin_prompt\":"); buf_puts(&req, star_ok ? "true" : "false");
  buf_puts(&req, ",\"thin_test_endpoint\":"); buf_puts(&req, test_ep ? "true" : "false");
  buf_puts(&req, ",\"thin_data_root\":"); buf_put_json_cstr(&req, data_root);
  if (has_installed_root) {
    buf_puts(&req, ",\"thin_installed_root\":"); buf_put_json_cstr(&req, installed_root);
  }
  const char *home_env = env_nonempty("HOME");
  if (home_env != NULL) {
    buf_puts(&req, ",\"thin_home\":"); buf_put_json_cstr(&req, home_env);
  }
  const char *xdg_data = env_nonempty("XDG_DATA_HOME");
  if (xdg_data != NULL) {
    buf_puts(&req, ",\"thin_xdg_data_home\":"); buf_put_json_cstr(&req, xdg_data);
  }
  buf_puts(&req, ",\"thin_argv\":[");
  for (int i = 1; i < argc; i++) {
    if (i > 1) buf_putc(&req, ',');
    buf_put_json_cstr(&req, argv[i]);
  }
  buf_puts(&req, "]");

  if (req.oom || req.len > MAX_REQUEST_BYTES) {
    buf_free(&req);
    fallback_exec(core_path, argv);
  }

  struct sigaction old_int;
  memset(&old_int, 0, sizeof(old_int));
  bool installed_sigint = false;
  if (sigaction(SIGINT, NULL, &old_int) == 0 && old_int.sa_handler != SIG_IGN) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_sigint;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGINT, &sa, NULL) == 0) installed_sigint = true;
  }

  double startup_ms = wall_ms() - start_wall;
  if (startup_ms < 0.0) startup_ms = 0.0;

  int sock_fd = try_connect_daemon(data_root, key_hex);
  bool did_spawn = false;
  double spawn_ms = 0.0;
  SpawnStatus spawn_status = SPAWN_FALLBACK;
  if (sock_fd < 0 && !g_interrupted && !is_auto && strcmp(canon, "close") != 0 && strcmp(canon, "read") != 0) {
    double spawn_t0 = mono_ms();
    sock_fd = spawn_and_connect_daemon(
        core_path, data_root, key_hex, owner_hex, session_buf, ns,
        f.v_port != NULL ? port_num : -1, f.v_data_dir,
        f.b_debug == 1, no_auto_dialog, has_pin, pin_val, &did_spawn, &spawn_status);
    spawn_ms = mono_ms() - spawn_t0;
    if (spawn_ms < 0.0) spawn_ms = 0.0;
  }
  if (g_interrupted) {
    if (sock_fd >= 0) close(sock_fd);
    buf_free(&req);
    emit_interrupted(as_json);
    record_thin_failure(core_path, NULL, NULL, argc, argv, cmd, 130, NULL, NULL, NULL, false, is_auto, startup_ms, start_wall);
    return 130;
  }
  if (sock_fd < 0 && spawn_status == SPAWN_TIMED_OUT) {
    buf_free(&req);
    const char *msg = "the ardia browse daemon didn't start in 15 s";
    emit_error(as_json, msg, "daemon_unreachable");
    record_thin_failure(core_path, NULL, NULL, argc, argv, cmd, 2, NULL, "daemon_unreachable", msg, false, is_auto, startup_ms, start_wall);
    return 2;
  }
  if (sock_fd < 0) {
    buf_free(&req);
    if (installed_sigint) sigaction(SIGINT, &old_int, NULL);
    fallback_exec(core_path, argv);
  }
  if (did_spawn) {
    int nlen = snprintf(num_buf, sizeof(num_buf), ",\"thin_daemon_spawned\":true,\"thin_daemon_start_ms\":%.3f", spawn_ms);
    if (nlen > 0 && req.len + (size_t)nlen + 1 <= MAX_REQUEST_BYTES) buf_put(&req, num_buf, (size_t)nlen);
  }
  buf_puts(&req, "}\n");
  if (req.oom || req.len - 1 > MAX_REQUEST_BYTES) {
    close(sock_fd);
    buf_free(&req);
    if (installed_sigint) sigaction(SIGINT, &old_int, NULL);
    fallback_exec(core_path, argv);
  }

  int64_t deadline = now_ms() + deadline_span_ms;

  size_t sent = 0;
  while (sent < req.len) {
    if (g_interrupted) {
      close(sock_fd);
      emit_interrupted(as_json);
      record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 130, NULL, NULL, NULL, false, is_auto, startup_ms, start_wall);
      return 130;
    }
    int64_t left = deadline - now_ms();
    if (left <= 0) {
      close(sock_fd);
      char secs[32];
      char msg[256];
      format_g_seconds(deadline_span_ms, secs);
      snprintf(msg, sizeof(msg), "the ardia browse daemon didn't take the command in %s s (see the session log)", secs);
      emit_error(as_json, msg, "daemon_unreachable");
      record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 2, NULL, "daemon_unreachable", msg, false, is_auto, startup_ms, start_wall);
      return 2;
    }
    ssize_t w = write(sock_fd, req.data + sent, req.len - sent);
    if (w > 0) {
      sent += (size_t)w;
      continue;
    }
    if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      struct pollfd pfd = {.fd = sock_fd, .events = POLLOUT};
      int pr = poll(&pfd, 1, left > 100 ? 100 : (int)left);
      if (pr < 0 && errno != EINTR) {
        close(sock_fd);
        const char *msg = "the ardia browse daemon closed the connection before taking the command (see the session log)";
        emit_error(as_json, msg, "daemon_unreachable");
        record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 2, NULL, "daemon_unreachable", msg, false, is_auto, startup_ms, start_wall);
        return 2;
      }
      continue;
    }
    if (w < 0 && errno == EINTR) continue;
    close(sock_fd);
    const char *msg = "the ardia browse daemon closed the connection before taking the command (see the session log)";
    emit_error(as_json, msg, "daemon_unreachable");
    record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 2, NULL, "daemon_unreachable", msg, false, is_auto, startup_ms, start_wall);
    return 2;
  }
  buf_free(&req);

  Buf resp;
  buf_init(&resp);
  resp.max_cap = MAX_RESPONSE_BYTES + 1;
  buf_reserve(&resp, 65536);
  bool line_done = false;
  char chunk[65536];
  while (!line_done) {
    if (g_interrupted) {
      close(sock_fd);
      buf_free(&resp);
      emit_interrupted(as_json);
      record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 130, NULL, NULL, NULL, false, is_auto, startup_ms, start_wall);
      return 130;
    }
    int64_t left = deadline - now_ms();
    if (left <= 0) {
      close(sock_fd);
      buf_free(&resp);
      const char *ecode = NULL;
      const char *fcode = NULL;
      char emsg[256];
      int st = emit_stalled(as_json, canon, deadline_span_ms, &ecode, &fcode, emsg);
      record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, st, ecode, fcode, emsg, true, is_auto, startup_ms, start_wall);
      return st;
    }
    struct pollfd pfd = {.fd = sock_fd, .events = POLLIN};
    int pr = poll(&pfd, 1, left > 100 ? 100 : (int)left);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (pr == 0) continue;
    for (;;) {
      if (g_interrupted) {
        close(sock_fd);
        buf_free(&resp);
        emit_interrupted(as_json);
        record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 130, NULL, NULL, NULL, false, is_auto, startup_ms, start_wall);
        return 130;
      }
      if (now_ms() >= deadline) {
        close(sock_fd);
        buf_free(&resp);
        const char *ecode = NULL;
        const char *fcode = NULL;
        char emsg[256];
        int st = emit_stalled(as_json, canon, deadline_span_ms, &ecode, &fcode, emsg);
        record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, st, ecode, fcode, emsg, true, is_auto, startup_ms, start_wall);
        return st;
      }
      ssize_t r = read(sock_fd, chunk, sizeof(chunk));
      if (r > 0) {
        const char *nl = memchr(chunk, '\n', (size_t)r);
        size_t take = nl ? (size_t)(nl - chunk) + 1 : (size_t)r;
        if (resp.len + take > MAX_RESPONSE_BYTES) {
          close(sock_fd);
          buf_free(&resp);
          const char *msg = "The daemon's answer was too large";
          emit_error(as_json, msg, "answer_too_large");
          record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 1, NULL, "answer_too_large", msg, false, is_auto, startup_ms, start_wall);
          return 1;
        }
        buf_put(&resp, chunk, take);
        if (resp.oom) {
          close(sock_fd);
          buf_free(&resp);
          const char *msg = "out of memory reading daemon answer";
          emit_error(as_json, msg, "internal_error");
          record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 1, NULL, "internal_error", msg, false, is_auto, startup_ms, start_wall);
          return 1;
        }
        if (nl != NULL) {
          line_done = true;
          break;
        }
        continue;
      }
      if (r == 0) {
        line_done = true;
        break;
      }
      if (errno == EAGAIN || errno == EWOULDBLOCK) break;
      if (errno == EINTR) continue;
      line_done = true;
      break;
    }
  }
  close(sock_fd);

  if (resp.len == 0 || resp.data[resp.len - 1] != '\n') {
    buf_free(&resp);
    const char *ecode = NULL;
    const char *fcode = NULL;
    char emsg[256];
    int st = emit_gone(as_json, canon, &ecode, &fcode, emsg);
    record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, st, ecode, fcode, emsg, false, is_auto, startup_ms, start_wall);
    return st;
  }

  Answer ans;
  if (!parse_answer_json(resp.data, resp.len, lmode, &ans)) {
    buf_free(&resp);
    buf_free(&ans.out);
    buf_free(&ans.err);
    const char *msg = "the ardia browse daemon returned an unreadable answer";
    emit_error(as_json, msg, "internal_error");
    record_thin_failure(core_path, sock_path, thin_req_id, argc, argv, cmd, 1, NULL, "internal_error", msg, false, is_auto, startup_ms, start_wall);
    return 1;
  }
  buf_free(&resp);

  if (ans.busy_elsewhere) {
    buf_free(&ans.out);
    buf_free(&ans.err);
    if (installed_sigint) sigaction(SIGINT, &old_int, NULL);
    fallback_exec(core_path, argv);
  }

  if (ans.out.len > 0) {
    if (write_all(1, ans.out.data, ans.out.len) != 0) {
      int e = errno;
      if (g_interrupted) {
        buf_free(&ans.out);
        buf_free(&ans.err);
        emit_interrupted(as_json);
        return 130;
      }
      if (ans.err.len > 0) (void)write_all(2, ans.err.data, ans.err.len);
      buf_free(&ans.out);
      buf_free(&ans.err);
      return (e == EPIPE || e == ESHUTDOWN) ? 141 : 1;
    }
  }
  if (ans.err.len > 0) {
    if (write_all(2, ans.err.data, ans.err.len) != 0) {
      int e = errno;
      buf_free(&ans.out);
      buf_free(&ans.err);
      if (g_interrupted) return 130;
      return (e == EPIPE || e == ESHUTDOWN) ? 141 : 1;
    }
  }
  if (ans.star_prompt) (void)write_all(2, STAR_PROMPT, strlen(STAR_PROMPT));
  int status = ans.exit_status;
  if (status == 253) status = 1;
  buf_free(&ans.out);
  buf_free(&ans.err);
  return status;
}
