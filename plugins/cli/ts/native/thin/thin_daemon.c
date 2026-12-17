#include "thin_internal.h"

static bool make_pipe_cloexec(int p[2]) {
  p[0] = -1;
  p[1] = -1;
  if (pipe(p) != 0) {
    p[0] = -1;
    p[1] = -1;
    return false;
  }
  if (fcntl(p[0], F_SETFD, FD_CLOEXEC) != 0 || fcntl(p[1], F_SETFD, FD_CLOEXEC) != 0) {
    close(p[0]);
    close(p[1]);
    p[0] = -1;
    p[1] = -1;
    return false;
  }
  return true;
}

static void close_fds_from(int min_fd) {
#if defined(__linux__) && defined(SYS_close_range)
  if (syscall(SYS_close_range, (unsigned int)min_fd, ~0U, 0) == 0) return;
#endif
#if defined(__APPLE__)
  const char *fd_dir = "/dev/fd";
#else
  const char *fd_dir = "/proc/self/fd";
#endif
  DIR *d = opendir(fd_dir);
  if (d != NULL) {
    int dfd = dirfd(d);
    for (;;) {
      int batch[256];
      size_t n = 0;
      rewinddir(d);
      struct dirent *ent;
      while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] < '0' || ent->d_name[0] > '9') continue;
        char *end = NULL;
        long v = strtol(ent->d_name, &end, 10);
        if (end == NULL || *end != '\0' || v < min_fd || v == dfd || v > INT_MAX) continue;
        batch[n++] = (int)v;
        if (n == sizeof(batch) / sizeof(batch[0])) break;
      }
      if (n == 0) break;
      for (size_t i = 0; i < n; i++) close(batch[i]);
    }
    closedir(d);
    return;
  }
  long limit = 4096;
  struct rlimit rl;
  if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur != RLIM_INFINITY && rl.rlim_cur > 0) {
    limit = rl.rlim_cur > 65536 ? 65536 : (long)rl.rlim_cur;
  } else {
    long sc = sysconf(_SC_OPEN_MAX);
    if (sc > 0) limit = sc > 65536 ? 65536 : sc;
  }
  for (int fd = min_fd; fd < limit; fd++) close(fd);
}

static bool write_all_deadline(int fd, const char *data, size_t len, int64_t deadline, bool *timed_out) {
  if (timed_out) *timed_out = false;
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) != 0) return false;
  size_t off = 0;
  while (off < len) {
    if (g_interrupted) return false;
    ssize_t w = write(fd, data + off, len - off);
    if (w > 0) {
      off += (size_t)w;
      continue;
    }
    if (w < 0 && errno == EINTR) continue;
    if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      int64_t left = deadline - now_ms();
      if (left <= 0) {
        if (timed_out) *timed_out = true;
        return false;
      }
      struct pollfd pfd = {.fd = fd, .events = POLLOUT, .revents = 0};
      int pr = poll(&pfd, 1, left > 50 ? 50 : (int)left);
      if (pr < 0 && errno != EINTR) return false;
      continue;
    }
    return false;
  }
  return true;
}

static bool lift_above_3(int *fd) {
  if (*fd < 0 || *fd > 3) return true;
  int moved = fcntl(*fd, F_DUPFD_CLOEXEC, 4);
  if (moved < 0) return false;
  close(*fd);
  *fd = moved;
  return true;
}

static bool is_stripped_endpoint_env(const char *entry) {
  return strncmp(entry, "ARDIA_WS=", 9) == 0
    || strncmp(entry, "ARDIA_PORT=", 11) == 0
    || strncmp(entry, "ARDIA_CDP_URL=", 14) == 0
    || strncmp(entry, "AGENT_BROWSER_CDP=", 18) == 0;
}

static char **build_daemon_env(void) {
  size_t count = 0;
  for (char **e = environ; e != NULL && *e != NULL; e++) {
    if (!is_stripped_endpoint_env(*e)) count++;
  }
  char **out = malloc((count + 2) * sizeof(char *));
  if (!out) return NULL;
  size_t at = 0;
  for (char **e = environ; e != NULL && *e != NULL; e++) {
    if (!is_stripped_endpoint_env(*e)) out[at++] = *e;
  }
  if (getenv("BUN_GC_TIMER_INTERVAL") == NULL) out[at++] = "BUN_GC_TIMER_INTERVAL=30000";
  out[at] = NULL;
  return out;
}

int launch_daemon_process(
    int browse_fd,
    const char *core_path,
    const char *data_root,
    const char *key,
    const char *owner,
    const char *session,
    const char *ns,
    int64_t port_num,
    const char *data_dir,
    bool debug,
    bool no_auto_dialog,
    bool has_pin,
    bool pin_val,
    int64_t deadline,
    bool *timed_out_out,
    pid_t *group_out) {
  if (timed_out_out) *timed_out_out = false;
  if (group_out) *group_out = -1;
  Buf cfg;
  buf_init(&cfg);
  buf_puts(&cfg, "{\"session\":"); buf_put_json_cstr(&cfg, session);
  buf_puts(&cfg, ",\"namespace\":"); buf_put_json_cstr(&cfg, ns);
  buf_puts(&cfg, ",\"key\":"); buf_put_json_cstr(&cfg, key);
  buf_puts(&cfg, ",\"owner\":"); buf_put_json_cstr(&cfg, owner);
  buf_puts(&cfg, ",\"data_root\":"); buf_put_json_cstr(&cfg, data_root);
  buf_puts(&cfg, ",\"ws\":null,\"port\":");
  char num_buf[64];
  if (port_num >= 1) {
    snprintf(num_buf, sizeof(num_buf), "%lld", (long long)port_num);
    buf_puts(&cfg, num_buf);
  } else {
    buf_puts(&cfg, "null");
  }
  buf_puts(&cfg, ",\"data_dir\":");
  if (data_dir) buf_put_json_cstr(&cfg, data_dir); else buf_puts(&cfg, "null");
  buf_puts(&cfg, ",\"endpoint_label\":");
  if (port_num >= 1) {
    snprintf(num_buf, sizeof(num_buf), "--port %lld", (long long)port_num);
    buf_put_json_cstr(&cfg, num_buf);
  } else {
    buf_puts(&cfg, "\"Ardia\"");
  }
  buf_puts(&cfg, ",\"idle_timeout_ms\":null,\"debug\":");
  buf_puts(&cfg, debug ? "true" : "false");
  buf_puts(&cfg, ",\"no_auto_dialog\":");
  buf_puts(&cfg, no_auto_dialog ? "true" : "false");
  buf_puts(&cfg, ",\"pin_tab\":");
  if (has_pin) buf_puts(&cfg, pin_val ? "true" : "false"); else buf_puts(&cfg, "null");
  buf_puts(&cfg, ",\"for_plugin\":false,\"ready_fd\":3}");
  if (cfg.oom) {
    buf_free(&cfg);
    return -1;
  }
  char log_name[64];
  int lw = snprintf(log_name, sizeof(log_name), "%s.log", key);
  if (lw <= 0 || (size_t)lw >= sizeof(log_name)) {
    buf_free(&cfg);
    return -1;
  }
  int log_fd = -1;
  for (int attempt = 0; attempt < 64; attempt++) {
    log_fd = openat(browse_fd, log_name, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600);
    if (log_fd >= 0) break;
    if (errno != ENOENT && errno != EINTR) break;
  }
  struct stat lst;
  uid_t me = geteuid();
  if (log_fd < 0 || fstat(log_fd, &lst) != 0 || !S_ISREG(lst.st_mode) || lst.st_uid != me || lst.st_nlink != 1) {
    if (log_fd >= 0) close(log_fd);
    buf_free(&cfg);
    return -1;
  }
  if ((lst.st_mode & 0077) != 0 && fchmod(log_fd, 0600) != 0) {
    close(log_fd);
    buf_free(&cfg);
    return -1;
  }
  int log_fl = fcntl(log_fd, F_GETFL);
  if (log_fl < 0 || fcntl(log_fd, F_SETFL, log_fl & ~O_NONBLOCK) != 0) {
    close(log_fd);
    buf_free(&cfg);
    return -1;
  }
  if (!lock_is_held_at(browse_fd, key) && ftruncate(log_fd, 0) != 0) {
    close(log_fd);
    buf_free(&cfg);
    return -1;
  }
  int stdin_p[2] = {-1, -1};
  int ready_p[2] = {-1, -1};
  char **envp = build_daemon_env();
  if (!envp || !make_pipe_cloexec(stdin_p) || !make_pipe_cloexec(ready_p)) {
    free(envp);
    if (stdin_p[0] >= 0) { close(stdin_p[0]); close(stdin_p[1]); }
    if (ready_p[0] >= 0) { close(ready_p[0]); close(ready_p[1]); }
    close(log_fd);
    buf_free(&cfg);
    return -1;
  }
  pid_t first = fork();
  if (first < 0) {
    free(envp);
    close(stdin_p[0]); close(stdin_p[1]);
    close(ready_p[0]); close(ready_p[1]);
    close(log_fd);
    buf_free(&cfg);
    return -1;
  }
  if (first == 0) {
    sigset_t empty_mask;
    sigemptyset(&empty_mask);
    sigprocmask(SIG_SETMASK, &empty_mask, NULL);
    signal(SIGINT, SIG_DFL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGHUP, SIG_DFL);
    if (g_saved_sigpipe) sigaction(SIGPIPE, &g_old_sigpipe, NULL);
    else signal(SIGPIPE, SIG_DFL);
    (void)setsid();
    if (chdir("/") != 0) _exit(127);
    pid_t second = fork();
    if (second < 0) _exit(127);
    if (second > 0) _exit(0);
    int in_fd = stdin_p[0];
    int out_fd = log_fd;
    int rdy_fd = ready_p[1];
    if (!lift_above_3(&in_fd) || !lift_above_3(&out_fd) || !lift_above_3(&rdy_fd)) _exit(127);
    if (dup2(in_fd, 0) < 0 || dup2(out_fd, 1) < 0 || dup2(out_fd, 2) < 0 || dup2(rdy_fd, 3) < 0) _exit(127);
    close_fds_from(4);
    char *daemon_argv[3] = {(char *)core_path, (char *)"daemon", NULL};
    execve(core_path, daemon_argv, envp);
    _exit(127);
  }
  free(envp);
  close(stdin_p[0]);
  close(ready_p[1]);
  close(log_fd);
  siginfo_t first_info;
  bool first_exited = false;
  for (;;) {
    memset(&first_info, 0, sizeof(first_info));
    int wr = waitid(P_PID, (id_t)first, &first_info, WEXITED | WNOHANG | WNOWAIT);
    if (wr == 0 && first_info.si_pid == first) {
      first_exited = true;
      break;
    }
    if (wr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    int64_t left = deadline - now_ms();
    if (left <= 0 || g_interrupted) {
      (void)kill(-first, SIGKILL);
      (void)kill(first, SIGKILL);
      release_daemon_group(first, false);
      if (left <= 0 && timed_out_out) *timed_out_out = true;
      close(stdin_p[1]);
      close(ready_p[0]);
      buf_free(&cfg);
      return -1;
    }
    poll(NULL, 0, left > 5 ? 5 : (int)left);
  }
  if (!first_exited || first_info.si_code != CLD_EXITED || first_info.si_status != 0) {
    release_daemon_group(first, first_exited);
    close(stdin_p[1]);
    close(ready_p[0]);
    buf_free(&cfg);
    return -1;
  }
  bool write_timed_out = false;
  (void)write_all_deadline(stdin_p[1], cfg.data, cfg.len, deadline, &write_timed_out);
  close(stdin_p[1]);
  buf_free(&cfg);
  if (write_timed_out || g_interrupted) {
    close(ready_p[0]);
    release_daemon_group(first, true);
    if (write_timed_out && timed_out_out) *timed_out_out = true;
    return -1;
  }
  if (group_out) *group_out = first;
  int rfl = fcntl(ready_p[0], F_GETFL);
  if (rfl >= 0) (void)fcntl(ready_p[0], F_SETFL, rfl | O_NONBLOCK);
  return ready_p[0];
}

void release_daemon_group(pid_t group, bool kill_group) {
  if (group <= 0) return;
  if (kill_group) (void)kill(-group, SIGKILL);
  while (waitpid(group, NULL, 0) < 0 && errno == EINTR) {}
}

static int try_take_start_lock(int browse_fd, const char *key) {
  char lock_name[80];
  int w = snprintf(lock_name, sizeof(lock_name), ".%s.start.lock", key);
  if (w <= 0 || (size_t)w >= sizeof(lock_name)) return -1;
  int fd = -1;
  for (int attempt = 0; attempt < 64; attempt++) {
    fd = openat(browse_fd, lock_name, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600);
    if (fd >= 0) break;
    if (errno != ENOENT && errno != EINTR) break;
  }
  if (fd < 0) return -1;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != geteuid()) {
    close(fd);
    return -1;
  }
  if ((st.st_mode & 0077) != 0 && fchmod(fd, 0600) != 0) {
    close(fd);
    return -1;
  }
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    int err = errno;
    close(fd);
    return (err == EWOULDBLOCK || err == EAGAIN) ? -2 : -1;
  }
  return fd;
}

int spawn_and_connect_daemon(
    const char *core_path,
    const char *data_root,
    const char *key,
    const char *owner,
    const char *session,
    const char *ns,
    int64_t port_num,
    const char *data_dir,
    bool debug,
    bool no_auto_dialog,
    bool has_pin,
    bool pin_val,
    bool *did_spawn,
    SpawnStatus *status_out) {
  if (did_spawn) *did_spawn = false;
  if (status_out) *status_out = SPAWN_FALLBACK;
  if (port_num != -1 && (port_num < 1 || port_num > 65535)) return -1;
  int browse_fd = open_browse_dir_for_spawn(data_root);
  if (browse_fd < 0) return -1;
  int64_t deadline = now_ms() + CONNECT_WAIT_MS;
  int fd = -1;
  bool timed_out = false;
  bool we_spawned = false;
  bool ready_got_r = false;
  pid_t group = -1;
  int start_lock = -1;

  while (!g_interrupted) {
    fd = connect_at_browse(browse_fd, key, deadline);
    if (fd >= 0) break;
    if (now_ms() >= deadline) {
      timed_out = true;
      break;
    }
    int ready_r = -1;
    bool ready_closed = false;
    bool spawned_this_round = false;
    if (!we_spawned && !lock_is_held_at(browse_fd, key)) {
      start_lock = try_take_start_lock(browse_fd, key);
      if (start_lock == -2) {
        int64_t left = deadline - now_ms();
        if (left <= 0) {
          timed_out = true;
          break;
        }
        poll(NULL, 0, left > 5 ? 5 : (int)left);
        continue;
      }
      if (start_lock < 0) break;
      fd = connect_at_browse(browse_fd, key, deadline);
      if (fd >= 0) break;
      if (!lock_is_held_at(browse_fd, key)) {
        bool write_timed_out = false;
        ready_r = launch_daemon_process(
            browse_fd, core_path, data_root, key, owner, session, ns,
            port_num, data_dir, debug, no_auto_dialog, has_pin, pin_val,
            deadline, &write_timed_out, &group);
        if (ready_r < 0) {
          if (write_timed_out) timed_out = true;
          break;
        }
        we_spawned = true;
        spawned_this_round = true;
      } else {
        close(start_lock);
        start_lock = -1;
      }
    }
    if (ready_r >= 0) {
      while (!g_interrupted) {
        int64_t left = deadline - now_ms();
        if (left <= 0) {
          timed_out = true;
          break;
        }
        struct pollfd pfd = {.fd = ready_r, .events = POLLIN, .revents = 0};
        int pr = poll(&pfd, 1, left > 50 ? 50 : (int)left);
        if (pr < 0) {
          if (errno == EINTR) continue;
          break;
        }
        if (pr == 0) continue;
        char byte = 0;
        ssize_t rr = read(ready_r, &byte, 1);
        if (rr < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        ready_got_r = (rr == 1 && byte == 'R');
        ready_closed = true;
        break;
      }
      close(ready_r);
      if (timed_out || g_interrupted) break;
    }
    bool retry_outer = false;
    while (!g_interrupted) {
      fd = connect_at_browse(browse_fd, key, deadline);
      if (fd >= 0) break;
      if (now_ms() >= deadline) {
        timed_out = true;
        break;
      }
      if (!lock_is_held_at(browse_fd, key)) {
        fd = connect_at_browse(browse_fd, key, deadline);
        if (fd >= 0) break;
        if (!spawned_this_round && !we_spawned) {
          retry_outer = true;
          break;
        }
        if (ready_closed && !ready_got_r) break;
      }
      poll(NULL, 0, 5);
    }
    if (start_lock >= 0) {
      close(start_lock);
      start_lock = -1;
    }
    if (fd >= 0 || timed_out || g_interrupted || !retry_outer) break;
  }
  if (start_lock >= 0) close(start_lock);
  close(browse_fd);
  release_daemon_group(group, fd < 0 && !ready_got_r && (timed_out || g_interrupted));
  if (fd >= 0) {
    if (did_spawn) *did_spawn = we_spawned && ready_got_r;
    if (status_out) *status_out = SPAWN_OK;
  } else if (timed_out) {
    if (status_out) *status_out = SPAWN_TIMED_OUT;
  }
  return fd;
}
