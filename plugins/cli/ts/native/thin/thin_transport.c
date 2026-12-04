#include "thin_internal.h"

static int settle_connect(int fd, int64_t deadline) {
  for (;;) {
    if (g_interrupted) return -EINTR;
    int64_t left = deadline - now_ms();
    if (left <= 0) return -ETIMEDOUT;
    struct pollfd pfd = {.fd = fd, .events = POLLOUT};
    int got = poll(&pfd, 1, left > 100 ? 100 : (int)left);
    if (got < 0 && errno == EINTR) {
      if (g_interrupted) return -EINTR;
      continue;
    }
    if (got < 0) return -errno;
    if (got == 0) continue;
    int err = 0;
    socklen_t sz = sizeof(err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &sz) != 0) return -errno;
    return err == 0 ? 0 : -err;
  }
}

static int connect_unix_at(int dir_fd, const char *name, int64_t deadline) {
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
#if defined(__APPLE__)
  if (strlen(name) >= sizeof(addr.sun_path)) return -ENAMETOOLONG;
  strcpy(addr.sun_path, name);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -errno;
  int fl = fcntl(fd, F_GETFL);
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 || fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) != 0) {
    int e = errno;
    close(fd);
    return -e;
  }
  int outcome = -EIO;
  for (;;) {
    if (g_interrupted) {
      outcome = -EINTR;
      break;
    }
    if (pthread_fchdir_np(dir_fd) != 0) {
      outcome = -errno;
      break;
    }
    int rc = connect(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr));
    int saved = errno;
    if (pthread_fchdir_np(-1) != 0) abort();
    errno = saved;
    if (rc == 0) {
      outcome = 0;
      break;
    }
    if (errno == EINPROGRESS || errno == EINTR) {
      outcome = settle_connect(fd, deadline);
      break;
    }
    if (errno != EAGAIN) {
      outcome = -errno;
      break;
    }
    if (now_ms() >= deadline) {
      outcome = -ETIMEDOUT;
      break;
    }
    poll(NULL, 0, 5);
  }
#else
  int w = snprintf(addr.sun_path, sizeof(addr.sun_path), "/proc/self/fd/%d/%s", dir_fd, name);
  if (w < 0 || (size_t)w >= sizeof(addr.sun_path)) return -ENAMETOOLONG;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  if (fd < 0) return -errno;
  int outcome = -EIO;
  for (;;) {
    if (g_interrupted) {
      outcome = -EINTR;
      break;
    }
    if (connect(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) == 0) {
      outcome = 0;
      break;
    }
    if (errno == EINPROGRESS || errno == EINTR) {
      outcome = settle_connect(fd, deadline);
      break;
    }
    if (errno != EAGAIN) {
      outcome = -errno;
      break;
    }
    if (now_ms() >= deadline) {
      outcome = -ETIMEDOUT;
      break;
    }
    poll(NULL, 0, 5);
  }
#endif
  if (outcome != 0) {
    close(fd);
    return outcome;
  }
  uid_t peer = (uid_t)-1;
#if defined(__APPLE__)
  gid_t pgid = (gid_t)-1;
  if (getpeereid(fd, &peer, &pgid) != 0) {
    close(fd);
    return -EACCES;
  }
#else
  struct ucred cred;
  socklen_t csz = sizeof(cred);
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &csz) != 0 || csz < sizeof(cred)) {
    close(fd);
    return -EACCES;
  }
  peer = cred.uid;
#endif
  if (peer != geteuid()) {
    close(fd);
    return -EACCES;
  }
  return fd;
}

int connect_at_browse(int browse_fd, const char *key, int64_t deadline) {
  uid_t me = geteuid();
  char sock_name[64];
  int w = snprintf(sock_name, sizeof(sock_name), "%s.sock", key);
  if (w <= 0 || (size_t)w >= sizeof(sock_name)) return -1;
  struct stat st;
  if (fstatat(browse_fd, sock_name, &st, AT_SYMLINK_NOFOLLOW) != 0
      || !S_ISSOCK(st.st_mode) || st.st_uid != me || (st.st_mode & 0077) != 0) {
    return -1;
  }
  return connect_unix_at(browse_fd, sock_name, deadline);
}

int try_connect_daemon(const char *data_root, const char *key) {
  return try_connect_daemon_within(data_root, key, CONNECT_WAIT_MS);
}

int try_connect_daemon_within(const char *data_root, const char *key, int64_t wait_ms) {
  uid_t me = geteuid();
  int root_fd = open(data_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (root_fd < 0) return -1;
  struct stat st;
  if (fstat(root_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != me) {
    close(root_fd);
    return -1;
  }
  int browse_fd = openat(root_fd, "Browse", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  close(root_fd);
  if (browse_fd < 0) return -1;
  if (fstat(browse_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != me || (st.st_mode & 0077) != 0) {
    close(browse_fd);
    return -1;
  }
  int fd = connect_at_browse(browse_fd, key, now_ms() + wait_ms);
  close(browse_fd);
  return fd;
}

int open_browse_dir_for_spawn(const char *data_root) {
  uid_t me = geteuid();
  int root_fd = open(data_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (root_fd < 0) return -1;
  struct stat st;
  if (fstat(root_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != me) {
    close(root_fd);
    return -1;
  }
  (void)mkdirat(root_fd, "Browse", 0700);
  int browse_fd = openat(root_fd, "Browse", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  close(root_fd);
  if (browse_fd < 0) return -1;
  if (fstat(browse_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != me || (st.st_mode & 0077) != 0) {
    close(browse_fd);
    return -1;
  }
  return browse_fd;
}

bool check_data_root_usable(const char *data_root) {
  uid_t me = geteuid();
  int root_fd = open(data_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (root_fd < 0) return false;
  struct stat st;
  if (fstat(root_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != me) {
    close(root_fd);
    return false;
  }
  int browse_fd = openat(root_fd, "Browse", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  int berr = errno;
  close(root_fd);
  if (browse_fd < 0) return berr == ENOENT;
  bool ok = (fstat(browse_fd, &st) == 0 && S_ISDIR(st.st_mode) && st.st_uid == me && (st.st_mode & 0077) == 0);
  close(browse_fd);
  return ok;
}

bool lock_is_held_at(int browse_fd, const char *key) {
  char lock_name[64];
  int w = snprintf(lock_name, sizeof(lock_name), "%s.lock", key);
  if (w <= 0 || (size_t)w >= sizeof(lock_name)) return false;
  int fd = openat(browse_fd, lock_name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) return false;
  struct stat st;
  bool held = false;
  if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == geteuid() && (st.st_mode & 0077) == 0) {
    if (flock(fd, LOCK_SH | LOCK_NB) != 0 && (errno == EWOULDBLOCK || errno == EAGAIN)) held = true;
  }
  close(fd);
  return held;
}

void emit_interrupted(bool as_json) {
  if (as_json) {
    const char *msg = "{\"success\":false,\"data\":null,\"error\":\"interrupted\",\"code\":\"interrupted\"}\n";
    (void)write_all_uninterruptible(1, msg, strlen(msg));
  } else {
    const char *msg = "\xe2\x9c\x97 interrupted\n";
    (void)write_all_uninterruptible(2, msg, strlen(msg));
  }
}

static const char *remedy_for_code(const char *code) {
  if (code == NULL) return NULL;
  if (strcmp(code, "daemon_unreachable") == 0 || strcmp(code, "daemon_timeout") == 0) return "ardia browse session list";
  if (strcmp(code, "outcome_unknown") == 0) return "ardia browse snapshot -i";
  return NULL;
}

void format_g_seconds(int64_t ms, char out[32]) {
  double secs = (double)ms / 1000.0;
  snprintf(out, 32, "%.6g", secs);
}

void emit_error(bool as_json, const char *text, const char *code) {
  const char *remedy = remedy_for_code(code);
  if (as_json) {
    Buf b;
    buf_init(&b);
    buf_puts(&b, "{\"success\":false,\"data\":null,\"error\":");
    buf_put_json_cstr(&b, text);
    buf_puts(&b, ",\"code\":");
    buf_put_json_cstr(&b, code);
    if (remedy != NULL) {
      buf_puts(&b, ",\"remedy\":");
      buf_put_json_cstr(&b, remedy);
    }
    buf_puts(&b, "}\n");
    if (!b.oom) (void)write_all(1, b.data, b.len);
    buf_free(&b);
  } else {
    Buf b;
    buf_init(&b);
    buf_puts(&b, "\xe2\x9c\x97 ");
    buf_puts(&b, text);
    if (code != NULL && code[0] != '\0') {
      buf_puts(&b, " (");
      buf_puts(&b, code);
      buf_putc(&b, ')');
    }
    buf_putc(&b, '\n');
    if (remedy != NULL) {
      buf_puts(&b, "  remedy: ");
      buf_puts(&b, remedy);
      buf_putc(&b, '\n');
    }
    if (!b.oom) (void)write_all(2, b.data, b.len);
    buf_free(&b);
  }
}

void record_thin_failure(
    const char *core_path,
    const char *sock_path,
    const char *req_id,
    int argc,
    char **argv,
    const char *raw_cmd,
    int exit_status,
    const char *error_code,
    const char *fallback_code,
    const char *error_text,
    bool timed_out,
    bool is_auto,
    double startup_ms,
    double start_wall) {
  if (is_dev_build()) return;
  double elapsed_ms = wall_ms() - start_wall - startup_ms;
  if (elapsed_ms < 0.0) elapsed_ms = 0.0;
  Buf payload;
  buf_init(&payload);
  buf_puts(&payload, "{\"argv\":[");
  bool first_arg = true;
  int kept_flags = 0;
  const char *last_data_dir = NULL;
  const char *seen_ep_flag = NULL;
  for (int i = 1; i < argc; i++) {
    const char *t = argv[i];
    if (strcmp(t, "--") == 0) break;
    if (strcmp(t, "--data-dir") == 0) {
      if (i + 1 < argc) last_data_dir = argv[++i];
      continue;
    }
    if (strncmp(t, "--data-dir=", 11) == 0) {
      last_data_dir = t + 11;
      continue;
    }
    bool takes_ep = strcmp(t, "--port") == 0 || strcmp(t, "--ws") == 0 || strcmp(t, "--cdp") == 0;
    bool eq_ep = strncmp(t, "--port=", 7) == 0 || strncmp(t, "--ws=", 5) == 0 || strncmp(t, "--cdp=", 6) == 0;
    if (takes_ep) {
      if (seen_ep_flag == NULL) seen_ep_flag = t;
      if (i + 1 < argc) i++;
      continue;
    }
    if (eq_ep) {
      if (seen_ep_flag == NULL) seen_ep_flag = strncmp(t, "--port=", 7) == 0 ? "--port" : (strncmp(t, "--ws=", 5) == 0 ? "--ws" : "--cdp");
      continue;
    }
    if (t[0] == '-' && kept_flags < 64) {
      const char *eq = strchr(t, '=');
      size_t flen = eq ? (size_t)(eq - t) : strlen(t);
      if (flen > 0 && flen <= 64) {
        if (!first_arg) buf_putc(&payload, ',');
        first_arg = false;
        buf_put_json_str(&payload, t, flen);
        kept_flags++;
      }
    }
  }
  if (last_data_dir != NULL && last_data_dir[0] != '\0') {
    size_t dlen = strlen(last_data_dir);
    if (dlen <= PATH_MAX) {
      if (!first_arg) buf_putc(&payload, ',');
      first_arg = false;
      buf_puts(&payload, "\"--data-dir\",");
      buf_put_json_str(&payload, last_data_dir, dlen);
    }
  }
  if (seen_ep_flag != NULL) {
    if (!first_arg) buf_putc(&payload, ',');
    first_arg = false;
    buf_put_json_cstr(&payload, seen_ep_flag);
    buf_puts(&payload, ",\"1\"");
  }
  buf_puts(&payload, "],\"raw_cmd\":");
  const char *rcmd = raw_cmd ? raw_cmd : "";
  size_t rlen = strlen(rcmd);
  if (rlen > 64) rlen = 64;
  buf_put_json_str(&payload, rcmd, rlen);
  char num_buf[160];
  snprintf(num_buf, sizeof(num_buf), ",\"exit\":%d,\"startup_ms\":%.3f,\"elapsed_ms\":%.3f", exit_status, startup_ms, elapsed_ms);
  buf_puts(&payload, num_buf);
  if (sock_path != NULL && sock_path[0] != '\0') {
    buf_puts(&payload, ",\"sock_path\":");
    buf_put_json_cstr(&payload, sock_path);
  }
  if (req_id != NULL && req_id[0] != '\0') {
    buf_puts(&payload, ",\"req_id\":");
    buf_put_json_cstr(&payload, req_id);
  }
  if (error_code != NULL) {
    buf_puts(&payload, ",\"error_code\":");
    buf_put_json_cstr(&payload, error_code);
  }
  if (fallback_code != NULL) {
    buf_puts(&payload, ",\"fallback_code\":");
    buf_put_json_cstr(&payload, fallback_code);
  }
  if (error_text != NULL) {
    size_t elen = strlen(error_text);
    if (elen > 512) elen = 512;
    buf_puts(&payload, ",\"error_text\":");
    buf_put_json_str(&payload, error_text, elen);
  }
  if (timed_out) buf_puts(&payload, ",\"daemon_answer_timed_out\":true");
  if (is_auto) buf_puts(&payload, ",\"session_auto\":true");
  buf_puts(&payload, "}");
  if (payload.oom || payload.len > 65536) {
    buf_free(&payload);
    return;
  }
  int pfd[2];
  if (pipe(pfd) != 0) {
    buf_free(&payload);
    return;
  }
  pid_t pid = fork();
  if (pid < 0) {
    close(pfd[0]);
    close(pfd[1]);
    buf_free(&payload);
    return;
  }
  if (pid == 0) {
    signal(SIGINT, SIG_IGN);
    if (g_saved_sigpipe) sigaction(SIGPIPE, &g_old_sigpipe, NULL);
    else signal(SIGPIPE, SIG_DFL);
    close(pfd[1]);
    if (dup2(pfd[0], 0) < 0) _exit(127);
    close(pfd[0]);
    int devnull = open("/dev/null", O_WRONLY);
    if (devnull < 0 || dup2(devnull, 1) < 0 || dup2(devnull, 2) < 0) _exit(127);
    close_fds_above(3);
    char *rec_argv[] = {(char *)core_path, (char *)"--ardia-thin-record", NULL};
    execv(core_path, rec_argv);
    _exit(127);
  }
  close(pfd[0]);
  (void)write_all_uninterruptible(pfd[1], payload.data, payload.len);
  close(pfd[1]);
  buf_free(&payload);
  int st = 0;
  while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
}

int emit_gone(bool as_json, const char *canon, const char **code_out, const char **fallback_out, char msg_out[256]) {
  if (is_mutating(canon)) {
    snprintf(msg_out, 256, "the ardia browse daemon went away after it took the command (see the session log); the outcome of `%s` is unknown, so it wasn't retried", canon);
    *code_out = "outcome_unknown";
    *fallback_out = NULL;
    emit_error(as_json, msg_out, "outcome_unknown");
    return 1;
  }
  snprintf(msg_out, 256, "the ardia browse daemon closed the connection without answering (it may have exited; see the session log)");
  *code_out = NULL;
  *fallback_out = "daemon_unreachable";
  emit_error(as_json, msg_out, "daemon_unreachable");
  return 2;
}

int emit_stalled(bool as_json, const char *canon, int64_t deadline_span_ms, const char **code_out, const char **fallback_out, char msg_out[256]) {
  char secs[32];
  format_g_seconds(deadline_span_ms, secs);
  if (is_mutating(canon)) {
    snprintf(msg_out, 256, "the ardia browse daemon didn't answer in %s s (see the session log); the outcome of `%s` is unknown, so it wasn't retried", secs, canon);
    *code_out = "outcome_unknown";
    *fallback_out = NULL;
    emit_error(as_json, msg_out, "outcome_unknown");
    return 1;
  }
  snprintf(msg_out, 256, "the ardia browse daemon didn't answer in %s s (see the session log)", secs);
  *code_out = NULL;
  *fallback_out = "daemon_timeout";
  emit_error(as_json, msg_out, "daemon_timeout");
  return 2;
}
