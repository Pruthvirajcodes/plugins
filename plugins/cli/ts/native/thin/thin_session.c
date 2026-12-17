#include "thin_internal.h"

static const char *base_name_strip_dash(const char *name) {
  const char *slash = strrchr(name, '/');
  const char *tail = slash ? slash + 1 : name;
  return tail[0] == '-' ? tail + 1 : tail;
}

static bool is_wrapper_name(const char *name) {
  static const char *const WRAPPERS[] = {
    "sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh",
    "pwsh", "env", "timeout", "gtimeout", "nohup", "nice", "xargs", "time", "sudo", "doas",
    "login", "script", "caffeinate", "stdbuf", "unbuffer", "direnv", "mise", "asdf", "rtx",
    "rtk", "chronic", "flock", "python", "python3", "uv", "sandbox-exec",
  };
  const char *base = base_name_strip_dash(name);
  if (strncasecmp(base, "ardia", 5) == 0) return true;
  for (size_t i = 0; i < sizeof(WRAPPERS) / sizeof(WRAPPERS[0]); i++) {
    if (ascii_ieq(base, WRAPPERS[i])) return true;
  }
  return false;
}

static bool is_transient_launcher_name(const char *name) {
  static const char *const TRANSIENT[] = {
    "sshd", "sshd-session", "sshd-keygen-wrapper", "sshd-keygen-wrap", "sshd-keygen-wra",
    "dropbear", "mosh-server", "cron", "crond", "atd",
  };
  while (*name == ' ' || *name == '\t' || *name == '\n' || *name == '\r' || *name == '\v' || *name == '\f') name++;
  const char *scan = name;
  while (*scan && *scan != '/' && *scan != ':' && *scan != ' ' && *scan != '\t') scan++;
  const char *start = name;
  size_t len = 0;
  if (*scan == ':' || *scan == ' ' || *scan == '\t') {
    if (start[0] == '-') start++;
    len = (size_t)(scan - start);
  } else {
    start = base_name_strip_dash(name);
    len = strlen(start);
    while (len > 0 && (start[len - 1] == ' ' || start[len - 1] == '\t' || start[len - 1] == '\n' || start[len - 1] == '\r' || start[len - 1] == '\v' || start[len - 1] == '\f')) len--;
  }
  for (size_t i = 0; i < sizeof(TRANSIENT) / sizeof(TRANSIENT[0]); i++) {
    if (strlen(TRANSIENT[i]) == len && strncasecmp(start, TRANSIENT[i], len) == 0) return true;
  }
  return false;
}

typedef struct {
  int pid;
  int ppid;
  char started[64];
  char name[PATH_MAX];
} ProcRow;

static bool read_proc_row(int pid, ProcRow *row) {
  if (pid <= 1) return false;
#if defined(__APPLE__)
  struct kinfo_proc kp;
  size_t kp_size = sizeof(kp);
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  if (sysctl(mib, 4, &kp, &kp_size, NULL, 0) != 0 || kp_size != sizeof(kp)) return false;
  time_t sec = kp.kp_proc.p_starttime.tv_sec;
  struct tm tm_val;
  if (localtime_r(&sec, &tm_val) == NULL) return false;
  static const char *const DAYS[7] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
  static const char *const MONTHS[12] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
  int wday = (tm_val.tm_wday >= 0 && tm_val.tm_wday < 7) ? tm_val.tm_wday : 0;
  int mon = (tm_val.tm_mon >= 0 && tm_val.tm_mon < 12) ? tm_val.tm_mon : 0;
  int w = snprintf(row->started, sizeof(row->started), "%s %s %2d %02d:%02d:%02d %04d",
                   DAYS[wday], MONTHS[mon], tm_val.tm_mday, tm_val.tm_hour, tm_val.tm_min, tm_val.tm_sec, tm_val.tm_year + 1900);
  if (w <= 0 || (size_t)w >= sizeof(row->started)) return false;

  int argmax = 0;
  size_t argmax_size = sizeof(argmax);
  int max_mib[2] = {CTL_KERN, KERN_ARGMAX};
  size_t arg_cap = (sysctl(max_mib, 2, &argmax, &argmax_size, NULL, 0) == 0 && argmax > 0) ? (size_t)argmax : (1024u * 1024u);
  if (arg_cap > 4u * 1024u * 1024u) arg_cap = 4u * 1024u * 1024u;
  char *arg_buf = malloc(arg_cap);
  if (!arg_buf) return false;
  size_t arg_size = arg_cap;
  int arg_mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  const char *name = NULL;
  size_t name_len = 0;
  if (sysctl(arg_mib, 3, arg_buf, &arg_size, NULL, 0) == 0) {
    if (arg_size > sizeof(int) && arg_size < arg_cap) {
      size_t off = sizeof(int);
      while (off < arg_size && arg_buf[off] != '\0') off++;
      while (off < arg_size && arg_buf[off] == '\0') off++;
      if (off < arg_size) {
        size_t len = strnlen(arg_buf + off, arg_size - off);
        if (len > 0) {
          name = arg_buf + off;
          name_len = len;
        }
      }
    }
  } else if (errno == EPERM || errno == EACCES || errno == EINVAL) {
    name = kp.kp_proc.p_comm;
    name_len = strnlen(kp.kp_proc.p_comm, sizeof(kp.kp_proc.p_comm));
  }
  if (name == NULL || name_len >= sizeof(row->name)) {
    free(arg_buf);
    return false;
  }
  memcpy(row->name, name, name_len);
  row->name[name_len] = '\0';
  free(arg_buf);
  row->pid = pid;
  row->ppid = (int)kp.kp_eproc.e_ppid;
  return true;
#else
  char p[64];
  snprintf(p, sizeof(p), "/proc/%d/stat", pid);
  int fd = open(p, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  char buf[4096];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0) return false;
  buf[n] = '\0';
  char *open_p = strchr(buf, '(');
  char *close_p = strrchr(buf, ')');
  if (!open_p || !close_p || close_p <= open_p) return false;
  if (close_p + 2 > buf + n || close_p[1] != ' ') return false;
  size_t nlen = (size_t)(close_p - open_p - 1);
  if (nlen >= sizeof(row->name)) return false;
  memcpy(row->name, open_p + 1, nlen);
  row->name[nlen] = '\0';
  char *cur = close_p + 2;
  int field = 0;
  int ppid = 0;
  char started[64] = {0};
  while (*cur && field <= 19) {
    char *sp = strchr(cur, ' ');
    size_t flen = sp ? (size_t)(sp - cur) : strlen(cur);
    if (field == 1) ppid = atoi(cur);
    else if (field == 19) {
      if (flen >= sizeof(started)) return false;
      memcpy(started, cur, flen);
      started[flen] = '\0';
    }
    if (!sp) break;
    cur = sp + 1;
    field++;
  }
  if (started[0] == '\0') return false;
  row->pid = pid;
  row->ppid = ppid;
  strcpy(row->started, started);
  return true;
#endif
}

#define GIT_TOPLEVEL_WAIT_MS 10000

static bool is_js_space(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

static bool git_toplevel(const char *cwd, char out[PATH_MAX]) {
  int pipefd[2];
  if (pipe(pipefd) != 0) return false;
  (void)fcntl(pipefd[0], F_SETFD, FD_CLOEXEC);
  (void)fcntl(pipefd[1], F_SETFD, FD_CLOEXEC);
  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return false;
  }
  if (pid == 0) {
    int devnull = open("/dev/null", O_RDWR | O_CLOEXEC);
    if (devnull < 0 || chdir(cwd) != 0) _exit(127);
    if (dup2(devnull, 0) < 0 || dup2(pipefd[1], 1) < 0 || dup2(devnull, 2) < 0) _exit(127);
#if defined(__APPLE__)
    char *const argv[] = {"/usr/bin/git", "rev-parse", "--show-toplevel", NULL};
    execve("/usr/bin/git", argv, environ);
#else
    char *const argv[] = {"git", "rev-parse", "--show-toplevel", NULL};
    execvp("git", argv);
#endif
    _exit(127);
  }
  close(pipefd[1]);
  char buf[PATH_MAX + 64];
  size_t got = 0;
  bool overflow = false;
  bool timed_out = false;
  struct timespec start;
  clock_gettime(CLOCK_MONOTONIC, &start);
  for (;;) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    long elapsed = (long)(now.tv_sec - start.tv_sec) * 1000L + (now.tv_nsec - start.tv_nsec) / 1000000L;
    long left = GIT_TOPLEVEL_WAIT_MS - elapsed;
    if (left <= 0) {
      timed_out = true;
      break;
    }
    struct pollfd pfd = {.fd = pipefd[0], .events = POLLIN, .revents = 0};
    int r = poll(&pfd, 1, (int)left);
    if (r < 0) {
      if (errno == EINTR) continue;
      timed_out = true;
      break;
    }
    if (r == 0) continue;
    if (got >= sizeof(buf) - 1) {
      overflow = true;
      break;
    }
    ssize_t n = read(pipefd[0], buf + got, sizeof(buf) - 1 - got);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN) continue;
      overflow = true;
      break;
    }
    if (n == 0) break;
    got += (size_t)n;
  }
  close(pipefd[0]);
  if (timed_out || overflow) (void)kill(pid, SIGKILL);
  int status = 0;
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  if (timed_out || overflow || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return false;
  buf[got] = '\0';
  size_t begin = 0;
  while (begin < got && is_js_space(buf[begin])) begin++;
  size_t end = got;
  while (end > begin && is_js_space(buf[end - 1])) end--;
  if (end == begin || end - begin >= PATH_MAX || memchr(buf + begin, '\0', end - begin) != NULL) return false;
  memcpy(out, buf + begin, end - begin);
  out[end - begin] = '\0';
  return true;
}

static bool compute_worktree_root(const char *cwd, char out[PATH_MAX]) {
  char found[PATH_MAX];
  const char *base = git_toplevel(cwd, found) ? found : cwd;
  if (realpath(base, out) != NULL) return true;
  if (strlen(base) >= PATH_MAX) return false;
  strcpy(out, base);
  return true;
}

bool derive_auto_session(const char *cwd, char out[32]) {
  int pid = (int)getppid();
  ProcRow row;
  bool found = false;
  for (int step = 0; step < MAX_WALK && pid > 1; step++) {
    if (!read_proc_row(pid, &row)) return false;
    if (is_transient_launcher_name(row.name)) break;
    if (!is_wrapper_name(row.name)) {
      found = true;
      break;
    }
    if (row.ppid == pid) break;
    pid = row.ppid;
  }
  char wt[PATH_MAX];
  if (!compute_worktree_root(cwd, wt)) return false;

  static const char *const SALT_ENVS[] = {
    "CODEX_THREAD_ID",
    "CLAUDE_CODE_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "PASEO_AGENT_ID",
    "TMUX_PANE",
    "ZELLIJ_PANE_ID",
    "WEZTERM_PANE",
    "KITTY_WINDOW_ID",
    "ITERM_SESSION_ID",
    "TERM_SESSION_ID",
    "WT_SESSION",
  };
  char salt[256] = {0};
  const char *raw_salt = getenv("ARDIA_AGENT_ID");
  if (raw_salt != NULL) {
    if (!is_ascii_only(raw_salt)) return false;
    while (*raw_salt == ' ' || *raw_salt == '\t' || *raw_salt == '\n' || *raw_salt == '\r' || *raw_salt == '\v' || *raw_salt == '\f') raw_salt++;
    size_t slen = strlen(raw_salt);
    while (slen > 0 && (raw_salt[slen - 1] == ' ' || raw_salt[slen - 1] == '\t' || raw_salt[slen - 1] == '\n' || raw_salt[slen - 1] == '\r' || raw_salt[slen - 1] == '\v' || raw_salt[slen - 1] == '\f')) slen--;
    if (slen > 200) slen = 200;
    memcpy(salt, raw_salt, slen);
    salt[slen] = '\0';
  }
  if (salt[0] == '\0') {
    for (size_t i = 0; i < sizeof(SALT_ENVS) / sizeof(SALT_ENVS[0]); i++) {
      const char *val = getenv(SALT_ENVS[i]);
      if (val == NULL) continue;
      if (!is_ascii_only(val)) return false;
      while (*val == ' ' || *val == '\t' || *val == '\n' || *val == '\r' || *val == '\v' || *val == '\f') val++;
      size_t vlen = strlen(val);
      while (vlen > 0 && (val[vlen - 1] == ' ' || val[vlen - 1] == '\t' || val[vlen - 1] == '\n' || val[vlen - 1] == '\r' || val[vlen - 1] == '\v' || val[vlen - 1] == '\f')) vlen--;
      if (vlen == 0) continue;
      if (vlen > 200) vlen = 200;
      snprintf(salt, sizeof(salt), "%s=%.*s", SALT_ENVS[i], (int)vlen, val);
      break;
    }
  }

  Buf seed;
  buf_init(&seed);
  if (found) {
    char pid_str[32];
    snprintf(pid_str, sizeof(pid_str), "%d", row.pid);
    buf_puts(&seed, pid_str);
    buf_putc(&seed, '\0');
    buf_puts(&seed, row.started);
    buf_putc(&seed, '\0');
    buf_puts(&seed, base_name_strip_dash(row.name));
    buf_putc(&seed, '\0');
  }
  buf_puts(&seed, wt);
  if (salt[0] != '\0') {
    buf_putc(&seed, '\0');
    buf_puts(&seed, salt);
  }
  if (seed.oom) {
    buf_free(&seed);
    return false;
  }
  char hex[65];
  sha256_hex((const uint8_t *)seed.data, seed.len, hex);
  buf_free(&seed);
  snprintf(out, 32, "a-%.10s", hex);
  return true;
}

static bool normalize_abs_path(const char *raw, char out[PATH_MAX]) {
  char expanded[PATH_MAX];
  if (raw[0] == '~') {
    if (raw[1] != '/' && raw[1] != '\0') return false;
    const char *home = env_nonempty("HOME");
    if (!home) return false;
    int w = snprintf(expanded, sizeof(expanded), "%s%s", home, raw + 1);
    if (w <= 0 || (size_t)w >= sizeof(expanded)) return false;
  } else {
    if (strlen(raw) >= sizeof(expanded)) return false;
    strcpy(expanded, raw);
  }
  if (expanded[0] != '/') return false;
  size_t len = strlen(expanded);
  while (len > 1 && expanded[len - 1] == '/') expanded[--len] = '\0';
  if (strstr(expanded, "//") != NULL || strstr(expanded, "/./") != NULL || strstr(expanded, "/../") != NULL) return false;
  if (len >= 2 && strcmp(expanded + len - 2, "/.") == 0) return false;
  if (len >= 3 && strcmp(expanded + len - 3, "/..") == 0) return false;
  strcpy(out, expanded);
  return true;
}

bool resolve_installed_dir(char out[PATH_MAX]) {
  char raw[PATH_MAX];
#if defined(__APPLE__)
  const char *home = env_nonempty("HOME");
  if (!home) return false;
  int w = snprintf(raw, sizeof(raw), "%s/Library/Application Support/com.ardia.browser", home);
#else
  const char *cfg = env_nonempty("ARDIA_CONFIG_HOME");
  int w;
  if (cfg) {
    w = snprintf(raw, sizeof(raw), "%s/ardia", cfg);
  } else {
    const char *xdg = env_nonempty("XDG_CONFIG_HOME");
    if (xdg) {
      w = snprintf(raw, sizeof(raw), "%s/ardia", xdg);
    } else {
      const char *home = env_nonempty("HOME");
      if (!home) return false;
      w = snprintf(raw, sizeof(raw), "%s/.config/ardia", home);
    }
  }
#endif
  if (w <= 0 || (size_t)w >= sizeof(raw)) return false;
  return normalize_abs_path(raw, out);
}

bool resolve_data_root(const char *flag_dir, char out[PATH_MAX]) {
  const char *raw = (flag_dir && flag_dir[0]) ? flag_dir : env_nonempty("ARDIA_DATA_DIR");
  if (raw == NULL) return resolve_installed_dir(out);
  return normalize_abs_path(raw, out);
}
