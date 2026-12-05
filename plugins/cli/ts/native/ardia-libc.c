#include <dirent.h>
#include <pwd.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#if defined(__linux__)
#include <sys/syscall.h>
#endif
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#if defined(__linux__)
#include <sys/syscall.h>
#endif
#include <sys/un.h>
#include <stdlib.h>
#if defined(__APPLE__)
#include <libproc.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <sys/sysctl.h>
#include <sys/ucred.h>
int pthread_fchdir_np(int fd);
#else
#include <sys/syscall.h>
#endif

#ifndef SRC_JS_NATIVE_API_TYPES_H_
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int napi_status;
typedef int napi_valuetype;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
#define napi_ok 0
#define napi_number 3
#define napi_bigint 9
#endif
#ifndef NAPI_AUTO_LENGTH
#define NAPI_AUTO_LENGTH SIZE_MAX
#endif

napi_status napi_get_cb_info(napi_env env, napi_callback_info cbinfo, size_t *argc, napi_value *argv, napi_value *this_arg, void **data);
napi_status napi_typeof(napi_env env, napi_value value, napi_valuetype *result);
napi_status napi_get_value_double(napi_env env, napi_value value, double *result);
napi_status napi_throw_type_error(napi_env env, const char *code, const char *msg);
napi_status napi_throw_range_error(napi_env env, const char *code, const char *msg);
napi_status napi_get_value_bool(napi_env env, napi_value value, bool *result);
napi_status napi_get_value_string_utf8(napi_env env, napi_value value, char *buf, size_t bufsize, size_t *result);
napi_status napi_create_int32(napi_env env, int32_t value, napi_value *result);
napi_status napi_create_double(napi_env env, double value, napi_value *result);
napi_status napi_create_bigint_uint64(napi_env env, uint64_t value, napi_value *result);
napi_status napi_get_value_bigint_uint64(napi_env env, napi_value value, uint64_t *result, bool *lossless);
napi_status napi_get_boolean(napi_env env, bool value, napi_value *result);
napi_status napi_get_null(napi_env env, napi_value *result);
napi_status napi_create_string_utf8(napi_env env, const char *str, size_t length, napi_value *result);
napi_status napi_create_array(napi_env env, napi_value *result);
napi_status napi_create_bigint_uint64(napi_env env, uint64_t value, napi_value *result);
napi_status napi_is_buffer(napi_env env, napi_value value, bool *result);
napi_status napi_get_buffer_info(napi_env env, napi_value value, void **data, size_t *length);
napi_status napi_create_buffer(napi_env env, size_t length, void **data, napi_value *result);
napi_status napi_create_buffer_copy(napi_env env, size_t length, const void *data, void **result_data, napi_value *result);
napi_status napi_set_element(napi_env env, napi_value object, uint32_t index, napi_value value);
napi_status napi_create_function(napi_env env, const char *utf8name, size_t length, napi_callback cb, void *data, napi_value *result);
napi_status napi_set_named_property(napi_env env, napi_value object, const char *utf8name, napi_value value);

#define MAX_ARGS 8

typedef struct {
  napi_env env;
  napi_value argv[MAX_ARGS];
  size_t argc;
} Call;

static bool take_args(napi_env env, napi_callback_info info, size_t wanted, Call *call) {
  call->env = env;
  call->argc = MAX_ARGS;
  if (napi_get_cb_info(env, info, &call->argc, call->argv, NULL, NULL) != napi_ok) return false;
  return call->argc == wanted;
}

static bool int_arg(Call *call, size_t index, int32_t *out) {
  napi_valuetype type;
  double value = 0;
  if (napi_typeof(call->env, call->argv[index], &type) != napi_ok || type != napi_number
      || napi_get_value_double(call->env, call->argv[index], &value) != napi_ok) {
    napi_throw_type_error(call->env, NULL, "ardia-libc: expected an integer");
    return false;
  }
  if (!isfinite(value) || value < INT32_MIN || value > INT32_MAX || value != trunc(value)) {
    napi_throw_range_error(call->env, NULL, "ardia-libc: expected a 32-bit integer");
    return false;
  }
  *out = (int32_t)value;
  return true;
}

static bool bool_arg(Call *call, size_t index, bool *out) {
  if (napi_get_value_bool(call->env, call->argv[index], out) == napi_ok) return true;
  napi_throw_type_error(call->env, NULL, "ardia-libc: expected a boolean");
  return false;
}

static int name_arg(Call *call, size_t index, char *buffer, size_t size) {
  size_t length = 0;
  bool is_buffer = false;
  if (napi_is_buffer(call->env, call->argv[index], &is_buffer) == napi_ok && is_buffer) {
    void *data = NULL;
    if (napi_get_buffer_info(call->env, call->argv[index], &data, &length) != napi_ok) return -EINVAL;
    if (length == 0) return -ENOENT;
    if (length >= size) return -ENAMETOOLONG;
    if (memchr(data, 0, length) != NULL) return -EINVAL;
    memcpy(buffer, data, length);
    buffer[length] = 0;
    return 0;
  }
  if (napi_get_value_string_utf8(call->env, call->argv[index], NULL, 0, &length) != napi_ok) return -EINVAL;
  if (length == 0) return -ENOENT;
  if (length >= size) return -ENAMETOOLONG;
  if (napi_get_value_string_utf8(call->env, call->argv[index], buffer, size, &length) != napi_ok) return -EINVAL;
  if (strlen(buffer) != length) return -EINVAL;
  return 0;
}

static napi_value number(napi_env env, double value) {
  napi_value result = NULL;
  napi_create_double(env, value, &result);
  return result;
}

static napi_value status(napi_env env, int value) {
  napi_value result = NULL;
  napi_create_int32(env, value, &result);
  return result;
}

static napi_value owned_fd(napi_env env, int fd) {
  napi_value result = NULL;
  if (napi_create_int32(env, fd, &result) == napi_ok) return result;
  close(fd);
  return NULL;
}

static int failed(void) {
  return errno > 0 ? -errno : -EIO;
}

static napi_value peer_uid(napi_env env, napi_callback_info info) {
  Call call;
  int32_t fd;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &fd)) return NULL;
#if defined(__APPLE__)
  struct xucred credentials;
  socklen_t size = sizeof(credentials);
  memset(&credentials, 0, sizeof(credentials));
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &credentials, &size) != 0) return status(env, failed());
  if (size < offsetof(struct xucred, cr_ngroups) || credentials.cr_version != XUCRED_VERSION) return status(env, -EPROTO);
  return number(env, (double)credentials.cr_uid);
#else
  struct ucred credentials;
  socklen_t size = sizeof(credentials);
  memset(&credentials, 0, sizeof(credentials));
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &size) != 0) return status(env, failed());
  if (size < sizeof(credentials)) return status(env, -EPROTO);
  return number(env, (double)credentials.uid);
#endif
}

static napi_value peer_pid(napi_env env, napi_callback_info info) {
  Call call;
  int32_t fd;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &fd)) return NULL;
#if defined(__APPLE__)
  pid_t pid = 0;
  socklen_t size = sizeof(pid);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) != 0) return status(env, failed());
  if (size < sizeof(pid)) return status(env, -EPROTO);
  return number(env, (double)pid);
#else
  struct ucred credentials;
  socklen_t size = sizeof(credentials);
  memset(&credentials, 0, sizeof(credentials));
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &size) != 0) return status(env, failed());
  if (size < sizeof(credentials)) return status(env, -EPROTO);
  return number(env, (double)credentials.pid);
#endif
}

static napi_value interrupts_ignored(napi_env env, napi_callback_info info) {
  struct sigaction current;
  napi_value result = NULL;
  Call call;
  if (!take_args(env, info, 0, &call)) return status(env, -EINVAL);
  memset(&current, 0, sizeof(current));
  if (sigaction(SIGINT, NULL, &current) != 0) return status(env, failed());
  napi_get_boolean(env, current.sa_handler == SIG_IGN, &result);
  return result;
}

static napi_value open_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir, flags, mode;
  char name[PATH_MAX];
  if (!take_args(env, info, 4, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir) || !int_arg(&call, 2, &flags) || !int_arg(&call, 3, &mode)) return NULL;
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  for (;;) {
    int fd = openat(dir, name, flags | O_CLOEXEC, (mode_t)mode);
    if (fd >= 0) return owned_fd(env, fd);
    if (errno != EINTR) return status(env, failed());
  }
}

static bool basename_only(const char *name) {
  return name[0] != 0 && strchr(name, '/') == NULL && strcmp(name, ".") != 0 && strcmp(name, "..") != 0;
}

static int64_t now_ms(void) {
  struct timespec clock;
  clock_gettime(CLOCK_MONOTONIC, &clock);
  return (int64_t)clock.tv_sec * 1000 + clock.tv_nsec / 1000000;
}

static int settle_connect(int fd, int64_t deadline) {
  for (;;) {
    int64_t left = deadline - now_ms();
    if (left <= 0) return -ETIMEDOUT;
    struct pollfd ready = {.fd = fd, .events = POLLOUT};
    int got = poll(&ready, 1, left > INT32_MAX ? INT32_MAX : (int)left);
    if (got < 0 && errno == EINTR) continue;
    if (got < 0) return failed();
    if (got == 0) return -ETIMEDOUT;
    int error = 0;
    socklen_t size = sizeof(error);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) != 0) return failed();
    return error == 0 ? 0 : -error;
  }
}

static int connect_unix(int dir, const char *name, int64_t deadline) {
  struct sockaddr_un address;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  if (!basename_only(name)) return -EINVAL;
#if defined(__APPLE__)
  if (strlen(name) >= sizeof(address.sun_path)) return -ENAMETOOLONG;
  strcpy(address.sun_path, name);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return failed();
  int flags = fcntl(fd, F_GETFL);
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 || flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) != 0) {
    int error = failed();
    close(fd);
    return error;
  }
  int outcome;
  for (;;) {
    if (pthread_fchdir_np(dir) != 0) {
      outcome = failed();
      break;
    }
    int connected = connect(fd, (struct sockaddr *)&address, (socklen_t)sizeof(address));
    int saved = errno;
    if (pthread_fchdir_np(-1) != 0) abort();
    errno = saved;
    if (connected == 0) {
      outcome = 0;
      break;
    }
    if (errno == EINPROGRESS || errno == EINTR) {
      outcome = settle_connect(fd, deadline);
      break;
    }
    if (errno != EAGAIN) {
      outcome = failed();
      break;
    }
    if (now_ms() >= deadline) {
      outcome = -ETIMEDOUT;
      break;
    }
    poll(NULL, 0, 5);
  }
#else
  int written = snprintf(address.sun_path, sizeof(address.sun_path), "/proc/self/fd/%d/%s", dir, name);
  if (written < 0 || (size_t)written >= sizeof(address.sun_path)) return -ENAMETOOLONG;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  if (fd < 0) return failed();
  int outcome;
  for (;;) {
    if (connect(fd, (struct sockaddr *)&address, (socklen_t)sizeof(address)) == 0) {
      outcome = 0;
      break;
    }
    if (errno == EINPROGRESS || errno == EINTR) {
      outcome = settle_connect(fd, deadline);
      break;
    }
    if (errno != EAGAIN) {
      outcome = failed();
      break;
    }
    if (now_ms() >= deadline) {
      outcome = -ETIMEDOUT;
      break;
    }
    poll(NULL, 0, 5);
  }
#endif
  if (outcome == 0) return fd;
  close(fd);
  return outcome;
}

static napi_value connect_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir, wait_ms;
  char name[PATH_MAX];
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir) || !int_arg(&call, 2, &wait_ms)) return NULL;
  if (dir < 0) return status(env, -EBADF);
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  int fd = connect_unix(dir, name, now_ms() + (wait_ms < 0 ? 0 : wait_ms));
  return fd < 0 ? status(env, fd) : owned_fd(env, fd);
}

static napi_value socket_info_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char name[PATH_MAX];
  struct stat found;
  napi_value result = NULL;
  if (!take_args(env, info, 2, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  if (dir < 0) return status(env, -EBADF);
  if (!basename_only(name)) return status(env, -EINVAL);
  if (fstatat(dir, name, &found, AT_SYMLINK_NOFOLLOW) != 0) return status(env, failed());
  if (napi_create_array(env, &result) != napi_ok || napi_set_element(env, result, 0, number(env, (double)found.st_mode)) != napi_ok
      || napi_set_element(env, result, 1, number(env, (double)found.st_uid)) != napi_ok) {
    return NULL;
  }
  return result;
}

static napi_value not_regular(napi_env env) {
  napi_value result = NULL;
  napi_get_null(env, &result);
  return result;
}

static bool waiting_fifo(int dir, const char *name) {
  struct stat found;
  return fstatat(dir, name, &found, AT_SYMLINK_NOFOLLOW) == 0 && S_ISFIFO(found.st_mode);
}

static napi_value open_file_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir, flags, mode;
  char name[PATH_MAX];
  if (!take_args(env, info, 4, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir) || !int_arg(&call, 2, &flags) || !int_arg(&call, 3, &mode)) return NULL;
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  int fd;
  do {
    fd = openat(dir, name, flags | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC, (mode_t)mode);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) {
    int error = failed();
    if (error == -ENXIO && waiting_fifo(dir, name)) return not_regular(env);
    return status(env, error);
  }
  struct stat found;
  if (fstat(fd, &found) != 0) {
    int error = failed();
    close(fd);
    return status(env, error);
  }
  if (!S_ISREG(found.st_mode)) {
    close(fd);
    return not_regular(env);
  }
  int now = fcntl(fd, F_GETFL);
  if (now < 0 || fcntl(fd, F_SETFL, now & ~O_NONBLOCK) != 0) {
    int error = failed();
    close(fd);
    return status(env, error);
  }
  return owned_fd(env, fd);
}

static napi_value mkdir_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir, mode;
  char name[PATH_MAX];
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir) || !int_arg(&call, 2, &mode)) return NULL;
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  return status(env, mkdirat(dir, name, (mode_t)mode) == 0 ? 0 : failed());
}

static napi_value rename_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char from[PATH_MAX], to[PATH_MAX];
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  int checked = name_arg(&call, 1, from, sizeof(from));
  if (checked == 0) checked = name_arg(&call, 2, to, sizeof(to));
  if (checked != 0) return status(env, checked);
  return status(env, renameat(dir, from, dir, to) == 0 ? 0 : failed());
}

static napi_value rename_paths(napi_env env, napi_callback_info info) {
  Call call;
  bool swap;
  char from[PATH_MAX], to[PATH_MAX];
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!bool_arg(&call, 2, &swap)) return NULL;
  int checked = name_arg(&call, 0, from, sizeof(from));
  if (checked == 0) checked = name_arg(&call, 1, to, sizeof(to));
  if (checked != 0) return status(env, checked);
#if defined(__APPLE__)
  return status(env, renamex_np(from, to, swap ? RENAME_SWAP : RENAME_EXCL) == 0 ? 0 : failed());
#elif defined(__linux__) && defined(SYS_renameat2)
  return status(env, syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, swap ? 2u : 1u) == 0 ? 0 : failed());
#else
  (void)swap;
  return status(env, -ENOSYS);
#endif
}

static napi_value unlink_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char name[PATH_MAX];
  if (!take_args(env, info, 2, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  return status(env, unlinkat(dir, name, 0) == 0 ? 0 : failed());
}

static napi_value size_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char name[PATH_MAX];
  struct stat found;
  if (!take_args(env, info, 2, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  if (fstatat(dir, name, &found, AT_SYMLINK_NOFOLLOW) != 0) return status(env, failed());
  return number(env, (double)found.st_size);
}

static bool plain_name(const char *name) {
  return name[0] != 0 && strchr(name, '/') == NULL && strcmp(name, ".") != 0 && strcmp(name, "..") != 0;
}

static napi_value big(napi_env env, uint64_t value) {
  napi_value result = NULL;
  napi_create_bigint_uint64(env, value, &result);
  return result;
}

static napi_value stat_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char name[PATH_MAX];
  struct stat found;
  napi_value result = NULL;
  if (!take_args(env, info, 2, &call) || call.argc != 2) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  if (dir < 0) return status(env, -EBADF);
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  if (!plain_name(name)) return status(env, -EINVAL);
  if (fstatat(dir, name, &found, AT_SYMLINK_NOFOLLOW) != 0) return status(env, failed());
#if defined(__APPLE__)
  double mtime = (double)found.st_mtimespec.tv_sec + (double)found.st_mtimespec.tv_nsec / 1e9;
#else
  double mtime = (double)found.st_mtim.tv_sec + (double)found.st_mtim.tv_nsec / 1e9;
#endif
  napi_value fields[5] = {number(env, (double)found.st_mode), number(env, (double)found.st_uid), big(env, (uint64_t)found.st_dev),
                          big(env, (uint64_t)found.st_ino), number(env, mtime)};
  if (napi_create_array(env, &result) != napi_ok) return status(env, -ENOMEM);
  for (uint32_t index = 0; index < 5; index += 1) {
    if (fields[index] == NULL || napi_set_element(env, result, index, fields[index]) != napi_ok) return status(env, -ENOMEM);
  }
  return result;
}

static napi_value swap_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char first[PATH_MAX], second[PATH_MAX];
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  int checked = name_arg(&call, 1, first, sizeof(first));
  if (checked == 0) checked = name_arg(&call, 2, second, sizeof(second));
  if (checked != 0) return status(env, checked);
#if defined(__APPLE__)
  int swapped = renameatx_np(dir, first, dir, second, RENAME_SWAP);
#else
  int swapped = (int)syscall(SYS_renameat2, dir, first, dir, second, 2u);
#endif
  return status(env, swapped == 0 ? 0 : failed());
}

static void finish_listing(DIR *stream) {
  rewinddir(stream);
  closedir(stream);
}

static napi_value list_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  napi_value names = NULL;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  int copy = fcntl(dir, F_DUPFD_CLOEXEC, 0);
  if (copy < 0) return status(env, failed());
  DIR *stream = fdopendir(copy);
  if (stream == NULL) {
    int error = failed();
    close(copy);
    return status(env, error);
  }
  if (napi_create_array(env, &names) != napi_ok) {
    finish_listing(stream);
    return status(env, -ENOMEM);
  }
  uint32_t count = 0;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(stream);
    if (entry == NULL) break;
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    napi_value name = NULL;
    if (napi_create_buffer_copy(env, strlen(entry->d_name), entry->d_name, NULL, &name) != napi_ok || napi_set_element(env, names, count, name) != napi_ok) {
      finish_listing(stream);
      return status(env, -ENOMEM);
    }
    count += 1;
  }
  int error = errno;
  finish_listing(stream);
  if (error != 0) return status(env, -error);
  return names;
}

static napi_value lock(napi_env env, napi_callback_info info) {
  Call call;
  int32_t fd;
  bool exclusive, wait;
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &fd) || !bool_arg(&call, 1, &exclusive) || !bool_arg(&call, 2, &wait)) return NULL;
  int operation = (exclusive ? LOCK_EX : LOCK_SH) | (wait ? 0 : LOCK_NB);
  for (;;) {
    if (flock(fd, operation) == 0) return status(env, 0);
    if (errno != EINTR) return status(env, failed());
  }
}

static napi_value error_text(napi_env env, napi_callback_info info) {
  Call call;
  int32_t code;
  char buffer[256];
  napi_value result = NULL;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &code)) return NULL;
  memset(buffer, 0, sizeof(buffer));
#if defined(__GLIBC__) && defined(_GNU_SOURCE)
  const char *text = strerror_r(code, buffer, sizeof(buffer));
#else
  (void)strerror_r(code, buffer, sizeof(buffer));
  const char *text = buffer;
#endif
  if (napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &result) != napi_ok) return status(env, -ENOMEM);
  return result;
}

static ssize_t write_once(int fd, const char *bytes, size_t length) {
  for (;;) {
    ssize_t wrote = write(fd, bytes, length);
    if (wrote >= 0) return wrote;
    if (errno != EINTR) return failed();
  }
}

static bool regular_file_or_null(int fd) {
  struct stat info, null_device;
  if (fstat(fd, &info) != 0) return false;
  if (S_ISREG(info.st_mode)) return true;
  return S_ISCHR(info.st_mode) && stat("/dev/null", &null_device) == 0 && S_ISCHR(null_device.st_mode) && info.st_rdev == null_device.st_rdev;
}

static napi_value write_some(napi_env env, napi_callback_info info) {
  Call call;
  int32_t fd, offset;
  void *data = NULL;
  size_t length = 0;
  bool is_buffer = false;
  bool guarded = false;
  if (!take_args(env, info, 4, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &fd) || !int_arg(&call, 2, &offset) || !bool_arg(&call, 3, &guarded)) return NULL;
  if (napi_is_buffer(env, call.argv[1], &is_buffer) != napi_ok || !is_buffer || napi_get_buffer_info(env, call.argv[1], &data, &length) != napi_ok) {
    napi_throw_type_error(env, NULL, "ardia-libc: expected a buffer");
    return NULL;
  }
  if (offset < 0 || (size_t)offset > length) {
    napi_throw_range_error(env, NULL, "ardia-libc: offset outside the buffer");
    return NULL;
  }
  struct sigaction kept, plain;
  memset(&kept, 0, sizeof(kept));
  memset(&plain, 0, sizeof(plain));
  plain.sa_handler = SIG_DFL;
  sigemptyset(&plain.sa_mask);
  if (sigaction(SIGINT, NULL, &kept) != 0) return status(env, failed());
  bool swapped = kept.sa_handler != SIG_IGN && !(guarded && regular_file_or_null(fd)) && sigaction(SIGINT, &plain, NULL) == 0;
#ifdef ARDIA_WRITE_RAISES_SIGINT
  raise(SIGINT);
#endif
  ssize_t result = write_once(fd, (const char *)data + offset, length - (size_t)offset);
  if (swapped) sigaction(SIGINT, &kept, NULL);
  return number(env, (double)result);
}

static void *watch_lifeline_thread(void *argument) {
  int fd = (int)(intptr_t)argument;
  char sink[64];
  for (;;) {
    ssize_t got = read(fd, sink, sizeof(sink));
    if (got > 0 || (got < 0 && errno == EINTR)) continue;
    kill(getpid(), SIGKILL);
    _exit(137);
  }
  return NULL;
}

static napi_value watch_lifeline(napi_env env, napi_callback_info info) {
  Call call;
  int32_t fd;
  pthread_t thread;
  pthread_attr_t attributes;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &fd)) return NULL;
  if (fd < 0) return status(env, -EINVAL);
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0) return status(env, failed());
  if (pthread_attr_init(&attributes) != 0) return status(env, -ENOMEM);
  pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
  int started = pthread_create(&thread, &attributes, watch_lifeline_thread, (void *)(intptr_t)fd);
  pthread_attr_destroy(&attributes);
  return status(env, -started);
}

static bool bigint_arg(Call *call, size_t index, uint64_t *out) {
  napi_valuetype type;
  bool lossless = false;
  if (napi_typeof(call->env, call->argv[index], &type) != napi_ok || type != napi_bigint) return false;
  return napi_get_value_bigint_uint64(call->env, call->argv[index], out, &lossless) == napi_ok && lossless;
}

enum { WATCHDOG_IDLE, WATCHDOG_ARMED, WATCHDOG_FIRING, WATCHDOG_DISARMED };
static atomic_int watchdog_state = WATCHDOG_IDLE;

typedef struct {
  int dir;
  char name[PATH_MAX];
  uint64_t dev;
  uint64_t ino;
  int64_t deadline;
  int64_t fire_delay;
  int code;
} Watchdog;

static Watchdog watchdog;

#define HELPER_GROUPS 256

static _Atomic int helper_groups[HELPER_GROUPS];

static void kill_helper_groups(void) {
  for (int index = 0; index < HELPER_GROUPS; index++) {
    int group = atomic_load(&helper_groups[index]);
    if (group > 1) kill(-group, SIGKILL);
  }
}

static int64_t monotonic_ms(void) {
  struct timespec clock;
  clock_gettime(CLOCK_MONOTONIC, &clock);
  return (int64_t)clock.tv_sec * 1000 + clock.tv_nsec / 1000000;
}

static void nap_ms(int64_t ms) {
  struct timespec pause = {.tv_sec = (time_t)(ms / 1000), .tv_nsec = (long)(ms % 1000) * 1000000L};
  while (nanosleep(&pause, &pause) != 0 && errno == EINTR) {
  }
}

static void *watchdog_thread(void *argument) {
  (void)argument;
  for (;;) {
    if (atomic_load(&watchdog_state) != WATCHDOG_ARMED) return NULL;
    int64_t left = watchdog.deadline - monotonic_ms();
    if (left <= 0) break;
    nap_ms(left < 50 ? left : 50);
  }
  int expected = WATCHDOG_ARMED;
  if (!atomic_compare_exchange_strong(&watchdog_state, &expected, WATCHDOG_FIRING)) return NULL;
  if (watchdog.fire_delay > 0) nap_ms(watchdog.fire_delay);
  struct stat found;
  if (fstatat(watchdog.dir, watchdog.name, &found, AT_SYMLINK_NOFOLLOW) == 0 && S_ISSOCK(found.st_mode)
      && (uint64_t)found.st_dev == watchdog.dev && (uint64_t)found.st_ino == watchdog.ino) {
    unlinkat(watchdog.dir, watchdog.name, 0);
  }
  kill_helper_groups();
  _exit(watchdog.code);
  return NULL;
}

static napi_value arm_watchdog(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir, ms, code, fire_delay = 0;
  uint64_t dev, ino;
  char name[PATH_MAX];
  if (!take_args(env, info, 6, &call) && call.argc != 7) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir) || !int_arg(&call, 4, &ms) || !int_arg(&call, 5, &code)) return NULL;
  if (call.argc == 7 && !int_arg(&call, 6, &fire_delay)) return NULL;
  if (dir < 0) return status(env, -EBADF);
  if (ms < 1 || ms > 86400000 || code < 0 || code > 255 || fire_delay < 0 || fire_delay > 10000) return status(env, -EINVAL);
  if (!bigint_arg(&call, 2, &dev) || !bigint_arg(&call, 3, &ino)) return status(env, -EINVAL);
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  if (!plain_name(name)) return status(env, -EINVAL);
  struct stat folder;
  if (fstat(dir, &folder) != 0) return status(env, failed());
  if (!S_ISDIR(folder.st_mode)) return status(env, -ENOTDIR);
  int expected = WATCHDOG_IDLE;
  if (!atomic_compare_exchange_strong(&watchdog_state, &expected, WATCHDOG_ARMED)) return status(env, -EBUSY);
  int copy = fcntl(dir, F_DUPFD_CLOEXEC, 0);
  if (copy < 0) {
    int error = failed();
    atomic_store(&watchdog_state, WATCHDOG_DISARMED);
    return status(env, error);
  }
  watchdog.dir = copy;
  memcpy(watchdog.name, name, sizeof(name));
  watchdog.dev = dev;
  watchdog.ino = ino;
  watchdog.code = code;
  watchdog.fire_delay = fire_delay;
  watchdog.deadline = monotonic_ms() + ms;
  pthread_t thread;
  pthread_attr_t attributes;
  int started = pthread_attr_init(&attributes);
  if (started == 0) {
    pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
    started = pthread_create(&thread, &attributes, watchdog_thread, NULL);
    pthread_attr_destroy(&attributes);
  }
  if (started != 0) {
    atomic_store(&watchdog_state, WATCHDOG_DISARMED);
    close(copy);
    return status(env, -started);
  }
  return status(env, 0);
}

static napi_value register_group(napi_env env, napi_callback_info info) {
  Call call;
  int32_t group;
  if (!take_args(env, info, 1, &call) || call.argc != 1) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &group)) return NULL;
  if (group <= 1) return status(env, -EINVAL);
  for (int index = 0; index < HELPER_GROUPS; index++) {
    int expected = 0;
    if (atomic_compare_exchange_strong(&helper_groups[index], &expected, group)) return status(env, 0);
  }
  return status(env, -ENOSPC);
}

static napi_value unregister_group(napi_env env, napi_callback_info info) {
  Call call;
  int32_t group;
  if (!take_args(env, info, 1, &call) || call.argc != 1) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &group)) return NULL;
  if (group <= 1) return status(env, -EINVAL);
  for (int index = 0; index < HELPER_GROUPS; index++) {
    int expected = group;
    if (atomic_compare_exchange_strong(&helper_groups[index], &expected, 0)) return status(env, 0);
  }
  return status(env, -ENOENT);
}

static napi_value disarm_watchdog(napi_env env, napi_callback_info info) {
  Call call;
  if (!take_args(env, info, 0, &call) || call.argc != 0) return status(env, -EINVAL);
  int expected = WATCHDOG_ARMED;
  if (atomic_compare_exchange_strong(&watchdog_state, &expected, WATCHDOG_DISARMED)) {
    close(watchdog.dir);
    return status(env, 0);
  }
  return status(env, expected == WATCHDOG_FIRING ? -EBUSY : -EINVAL);
}

static napi_value rename_exclusive_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t from_dir, to_dir;
  char from[PATH_MAX], to[PATH_MAX];
  if (!take_args(env, info, 4, &call) || call.argc != 4) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &from_dir) || !int_arg(&call, 2, &to_dir)) return NULL;
  if (from_dir < 0 || to_dir < 0) return status(env, -EBADF);
  int checked = name_arg(&call, 1, from, sizeof(from));
  if (checked == 0) checked = name_arg(&call, 3, to, sizeof(to));
  if (checked != 0) return status(env, checked);
  if (!plain_name(from) || !plain_name(to)) return status(env, -EINVAL);
#if defined(__APPLE__)
  int done = renameatx_np(from_dir, from, to_dir, to, RENAME_EXCL);
#elif defined(__linux__)
  int done = (int)syscall(SYS_renameat2, from_dir, from, to_dir, to, 1u);
#else
  int done = -1;
  errno = ENOSYS;
#endif
  return status(env, done == 0 ? 0 : failed());
}

static napi_value remove_dir_at(napi_env env, napi_callback_info info) {
  Call call;
  int32_t dir;
  char name[PATH_MAX];
  if (!take_args(env, info, 2, &call) || call.argc != 2) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &dir)) return NULL;
  if (dir < 0) return status(env, -EBADF);
  int checked = name_arg(&call, 1, name, sizeof(name));
  if (checked != 0) return status(env, checked);
  if (!plain_name(name)) return status(env, -EINVAL);
  return status(env, unlinkat(dir, name, AT_REMOVEDIR) == 0 ? 0 : failed());
}

static napi_value non_blocking(napi_env env, napi_callback_info info) {
  Call call;
  int32_t fd;
  if (!take_args(env, info, 1, &call) || call.argc != 1) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &fd)) return NULL;
  if (fd < 0) return status(env, -EBADF);
  int now = fcntl(fd, F_GETFL);
  if (now < 0) return status(env, failed());
  return status(env, fcntl(fd, F_SETFL, now | O_NONBLOCK) == 0 ? 0 : failed());
}

static char **split_blob(Call *call, size_t index, int *error) {
  void *data = NULL;
  size_t length = 0;
  bool is_buffer = false;
  *error = -EINVAL;
  if (napi_is_buffer(call->env, call->argv[index], &is_buffer) != napi_ok || !is_buffer) return NULL;
  if (napi_get_buffer_info(call->env, call->argv[index], &data, &length) != napi_ok) return NULL;
  if (length > 0 && ((char *)data)[length - 1] != 0) return NULL;
  size_t count = 0;
  for (size_t at = 0; at < length; at++) {
    if (((char *)data)[at] == 0) count++;
  }
  char **words = calloc(count + 1, sizeof(char *));
  char *copy = malloc(length + 1);
  if (words == NULL || copy == NULL) {
    free(words);
    free(copy);
    *error = -ENOMEM;
    return NULL;
  }
  memcpy(copy, data, length);
  size_t word = 0;
  for (size_t at = 0; at < length; at += strlen(copy + at) + 1) words[word++] = copy + at;
  words[word] = NULL;
  *error = 0;
  return words;
}

static void free_words(char **words) {
  if (words == NULL) return;
  if (words[0] != NULL) free(words[0]);
  free(words);
}

static napi_value exec_program(napi_env env, napi_callback_info info) {
  Call call;
  char path[PATH_MAX];
  int error = 0;
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  int given = name_arg(&call, 0, path, sizeof path);
  if (given != 0) return status(env, given);
  char **argv = split_blob(&call, 1, &error);
  if (argv == NULL) return status(env, error);
  char **envp = split_blob(&call, 2, &error);
  if (envp == NULL) {
    free_words(argv);
    return status(env, error);
  }
  if (argv[0] == NULL) {
    free_words(argv);
    free_words(envp);
    return status(env, -EINVAL);
  }
  struct rlimit limit;
  int highest = getrlimit(RLIMIT_NOFILE, &limit) == 0 && limit.rlim_cur != RLIM_INFINITY && limit.rlim_cur < 65536 ? (int)limit.rlim_cur : 65536;
  for (int fd = 3; fd < highest; fd++) {
    int flags = fcntl(fd, F_GETFD);
    if (flags >= 0 && !(flags & FD_CLOEXEC)) fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
  }
  sigset_t none;
  sigemptyset(&none);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGXFSZ, SIG_IGN);
  pthread_sigmask(SIG_SETMASK, &none, NULL);
  execve(path, argv, envp);
  int failure = failed();
  free_words(argv);
  free_words(envp);
  return status(env, failure);
}

static napi_value zone_name(napi_env env, napi_callback_info info) {
  Call call;
  double seconds = 0;
  char text[64];
  napi_value result = NULL;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (napi_get_value_double(env, call.argv[0], &seconds) != napi_ok || !isfinite(seconds)) return status(env, -EINVAL);
  time_t when = (time_t)seconds;
  struct tm local;
  tzset();
  if (localtime_r(&when, &local) == NULL) return status(env, failed());
  size_t length = strftime(text, sizeof text, "%Z", &local);
  napi_create_string_utf8(env, text, length, &result);
  return result;
}

#if defined(__APPLE__)
#define MAX_PROCARGS (256 * 1024)
_Static_assert(sizeof(struct proc_bsdshortinfo) == 64, "proc_bsdshortinfo is 64 bytes");

static size_t procargs_capacity(void) {
  int value = 0;
  size_t size = sizeof(value);
  int mib[2] = {CTL_KERN, KERN_ARGMAX};
  if (sysctl(mib, 2, &value, &size, NULL, 0) != 0 || value <= 0) return MAX_PROCARGS;
  return (size_t)value < MAX_PROCARGS ? (size_t)value : MAX_PROCARGS;
}

static napi_value process_args(napi_env env, int pid) {
  napi_value result = NULL;
  size_t capacity = procargs_capacity();
  char *raw = malloc(capacity);
  if (raw == NULL) return NULL;
  size_t size = capacity;
  int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  if (sysctl(mib, 3, raw, &size, NULL, 0) != 0 || size > capacity) size = 0;
  napi_create_buffer_copy(env, size, raw, NULL, &result);
  free(raw);
  return result;
}
#endif

static napi_value process_info(napi_env env, napi_callback_info info) {
  Call call;
  int32_t pid;
  napi_value result = NULL;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &pid)) return NULL;
#if defined(__APPLE__)
  struct proc_bsdshortinfo bsd;
  if (pid <= 0 || proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &bsd, (int)sizeof(bsd)) != (int)sizeof(bsd)) {
    napi_get_null(env, &result);
    return result;
  }
  char path[PROC_PIDPATHINFO_MAXSIZE];
  int length = proc_pidpath(pid, path, sizeof(path));
  if (length < 0 || (size_t)length > sizeof(path)) length = 0;
  napi_value parent = NULL;
  napi_value executable = NULL;
  napi_value args = process_args(env, pid);
  if (args == NULL || napi_create_array(env, &result) != napi_ok || napi_create_double(env, (double)bsd.pbsi_ppid, &parent) != napi_ok
      || napi_create_buffer_copy(env, (size_t)length, path, NULL, &executable) != napi_ok || napi_set_element(env, result, 0, parent) != napi_ok
      || napi_set_element(env, result, 1, executable) != napi_ok || napi_set_element(env, result, 2, args) != napi_ok) {
    return status(env, -ENOMEM);
  }
  return result;
#else
  (void)pid;
  napi_get_null(env, &result);
  return result;
#endif
}

static napi_value process_basic_info(napi_env env, napi_callback_info info) {
  Call call;
  int32_t pid;
  napi_value result = NULL;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &pid)) return NULL;
#if defined(__APPLE__)
  struct kinfo_proc kp;
  size_t kp_size = sizeof(kp);
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  if (pid <= 0 || sysctl(mib, 4, &kp, &kp_size, NULL, 0) != 0 || kp_size != sizeof(kp)) {
    napi_get_null(env, &result);
    return result;
  }
  time_t sec = kp.kp_proc.p_starttime.tv_sec;
  struct tm tm_val;
  char started[64];
  size_t started_len = 0;
  if (localtime_r(&sec, &tm_val) != NULL) {
    static const char *DAYS[7] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
    static const char *MONTHS[12] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
    int wday = tm_val.tm_wday >= 0 && tm_val.tm_wday < 7 ? tm_val.tm_wday : 0;
    int mon = tm_val.tm_mon >= 0 && tm_val.tm_mon < 12 ? tm_val.tm_mon : 0;
    int wrote = snprintf(started, sizeof(started), "%s %s %2d %02d:%02d:%02d %04d", DAYS[wday], MONTHS[mon], tm_val.tm_mday, tm_val.tm_hour, tm_val.tm_min, tm_val.tm_sec, tm_val.tm_year + 1900);
    if (wrote > 0 && (size_t)wrote < sizeof(started)) started_len = (size_t)wrote;
  }
  const char *name = NULL;
  size_t name_len = 0;
  int argmax = 0;
  size_t argmax_size = sizeof(argmax);
  int max_mib[2] = {CTL_KERN, KERN_ARGMAX};
  size_t arg_cap = (sysctl(max_mib, 2, &argmax, &argmax_size, NULL, 0) == 0 && argmax > 0) ? (size_t)argmax : (1024 * 1024);
  if (arg_cap > 4 * 1024 * 1024) arg_cap = 4 * 1024 * 1024;
  char *arg_buf = malloc(arg_cap);
  if (arg_buf == NULL) return status(env, -ENOMEM);
  size_t arg_size = arg_cap;
  int arg_mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  int arg_rc = sysctl(arg_mib, 3, arg_buf, &arg_size, NULL, 0);
  if (arg_rc == 0) {
    if (arg_size > sizeof(int) && arg_size < arg_cap) {
      size_t off = sizeof(int);
      while (off < arg_size && arg_buf[off] != '\0') off++;
      while (off < arg_size && arg_buf[off] == '\0') off++;
      if (off < arg_size) {
        size_t argv0_len = strnlen(arg_buf + off, arg_size - off);
        if (argv0_len > 0) {
          name = arg_buf + off;
          name_len = argv0_len;
        }
      }
    }
  } else if (errno == EPERM || errno == EACCES || errno == EINVAL) {
    name = kp.kp_proc.p_comm;
    name_len = strnlen(kp.kp_proc.p_comm, sizeof(kp.kp_proc.p_comm));
  }
  if (name == NULL) {
    free(arg_buf);
    napi_get_null(env, &result);
    return result;
  }
  napi_value parent = NULL;
  napi_value started_val = NULL;
  napi_value name_val = NULL;
  napi_status st = napi_create_array(env, &result);
  if (st == napi_ok) st = napi_create_double(env, (double)kp.kp_eproc.e_ppid, &parent);
  if (st == napi_ok) st = napi_create_string_utf8(env, started, started_len, &started_val);
  if (st == napi_ok) st = napi_create_string_utf8(env, name, name_len, &name_val);
  free(arg_buf);
  if (st != napi_ok
      || napi_set_element(env, result, 0, parent) != napi_ok
      || napi_set_element(env, result, 1, started_val) != napi_ok
      || napi_set_element(env, result, 2, name_val) != napi_ok) {
    return status(env, -ENOMEM);
  }
  return result;
#else
  (void)pid;
  napi_get_null(env, &result);
  return result;
#endif
}

static napi_value account_home(napi_env env, napi_callback_info info) {
  Call call;
  char name[1024];
  napi_value result = NULL;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  int checked = name_arg(&call, 0, name, sizeof(name));
  if (checked == -ENOENT || checked == -ENAMETOOLONG) {
    napi_get_null(env, &result);
    return result;
  }
  if (checked != 0) return status(env, checked);
  long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
  size_t size = suggested > 0 ? (size_t)suggested : 16384;
  for (;;) {
    char *scratch = malloc(size);
    if (scratch == NULL) return status(env, -ENOMEM);
    struct passwd entry;
    struct passwd *found = NULL;
    int failure = getpwnam_r(name, &entry, scratch, size, &found);
    if (failure == ERANGE && size < (1u << 24)) {
      free(scratch);
      size *= 2;
      continue;
    }
    if (failure == EINTR) {
      free(scratch);
      continue;
    }
    if (found == NULL || found->pw_dir == NULL) napi_get_null(env, &result);
    else napi_create_buffer_copy(env, strlen(found->pw_dir), found->pw_dir, NULL, &result);
    free(scratch);
    return result;
  }
}

#if defined(__APPLE__)
int sandbox_init(const char *profile, uint64_t flags, char **errorbuf);
void sandbox_free_error(char *errorbuf);
static const char CONFINED_PROFILE[] =
    "(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read* (subpath \"/\"))"
    "(allow file-read* (subpath \"/usr\") (subpath \"/System\") (literal \"/dev/null\") (literal \"/dev/urandom\") (literal \"/dev/random\"))"
    "(deny process-exec*)(deny process-fork)(deny mach-lookup)(deny ipc-posix*)(deny system-socket)(deny iokit-open*)"
    "(deny signal)(allow signal (target self))";

static int confine(void) {
  char *error = NULL;
  if (sandbox_init(CONFINED_PROFILE, 0, &error) == 0) return 1;
  if (error != NULL) sandbox_free_error(error);
  return -EPERM;
}
#elif defined(__linux__)
#include <sys/prctl.h>
#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#define LANDLOCK_CREATE_RULESET 444
#define LANDLOCK_RESTRICT_SELF 446
#define LANDLOCK_VERSION_FLAG 1u

typedef struct {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
  uint64_t scoped;
} LandlockRuleset;

static int confine(void) {
  long abi = syscall(LANDLOCK_CREATE_RULESET, NULL, 0, LANDLOCK_VERSION_FLAG);
  if (abi < 1) return 0;
  LandlockRuleset ruleset;
  memset(&ruleset, 0, sizeof(ruleset));
  ruleset.handled_access_fs = (1ull << 13) - 1;
  if (abi >= 2) ruleset.handled_access_fs |= 1ull << 13;
  if (abi >= 3) ruleset.handled_access_fs |= 1ull << 14;
  if (abi >= 5) ruleset.handled_access_fs |= 1ull << 15;
  size_t size = sizeof(uint64_t);
  if (abi >= 4) {
    ruleset.handled_access_net = 3;
    size = 2 * sizeof(uint64_t);
  }
  if (abi >= 6) {
    ruleset.scoped = 3;
    size = sizeof(ruleset);
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -errno;
  long fd = syscall(LANDLOCK_CREATE_RULESET, &ruleset, size, 0);
  if (fd < 0) return -errno;
  long restricted = syscall(LANDLOCK_RESTRICT_SELF, (int)fd, 0);
  int failure = restricted == 0 ? 0 : errno;
  close((int)fd);
  return failure == 0 ? (int)abi : -failure;
}
#else
static int confine(void) {
  return 0;
}
#endif

static napi_value footprint(napi_env env, napi_callback_info info) {
  Call call;
  int32_t pid;
  if (!take_args(env, info, 1, &call)) return status(env, -EINVAL);
  if (!int_arg(&call, 0, &pid)) return NULL;
  if (pid <= 0) return status(env, -EINVAL);
#if defined(__APPLE__)
  struct rusage_info_v2 usage;
  if (proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&usage) != 0) return status(env, failed());
  return number(env, (double)usage.ri_phys_footprint);
#else
  return status(env, -ENOSYS);
#endif
}

static napi_value confine_process(napi_env env, napi_callback_info info) {
  Call call;
  if (!take_args(env, info, 0, &call)) return status(env, -EINVAL);
  return status(env, confine());
}

static bool buffer_arg(Call *call, size_t index, const uint8_t **data, size_t *length) {
  bool is_buffer = false;
  void *raw = NULL;
  if (napi_is_buffer(call->env, call->argv[index], &is_buffer) != napi_ok || !is_buffer
      || napi_get_buffer_info(call->env, call->argv[index], &raw, length) != napi_ok) {
    napi_throw_type_error(call->env, NULL, "ardia-libc: expected a buffer");
    return false;
  }
  *data = (const uint8_t *)raw;
  return true;
}

static bool double_arg(Call *call, size_t index, double *out) {
  napi_valuetype type;
  double value = 0;
  if (napi_typeof(call->env, call->argv[index], &type) != napi_ok || type != napi_number
      || napi_get_value_double(call->env, call->argv[index], &value) != napi_ok || !isfinite(value)) {
    napi_throw_type_error(call->env, NULL, "ardia-libc: expected a finite number");
    return false;
  }
  *out = value;
  return true;
}

static inline uint8_t paeth(uint8_t a, uint8_t b, uint8_t c) {
  int pa = (int)b - (int)c;
  int pb = (int)a - (int)c;
  int pc = pa + pb;
  if (pa < 0) pa = -pa;
  if (pb < 0) pb = -pb;
  if (pc < 0) pc = -pc;
  return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
}

static void unfilter_row(uint8_t kind, uint8_t *line, const uint8_t *src, const uint8_t *prev, size_t stride, size_t channels, bool has_prev) {
  if (kind == 1) {
    for (size_t i = 0; i < channels; i += 1) line[i] = src[i];
    for (size_t i = channels; i < stride; i += 1) line[i] = (uint8_t)(src[i] + line[i - channels]);
  } else if (kind == 2) {
    if (!has_prev) memcpy(line, src, stride);
    else {
      for (size_t i = 0; i < stride; i += 1) line[i] = (uint8_t)(src[i] + prev[i]);
    }
  } else if (kind == 3) {
    if (!has_prev) {
      for (size_t i = 0; i < channels; i += 1) line[i] = src[i];
      for (size_t i = channels; i < stride; i += 1) line[i] = (uint8_t)(src[i] + (line[i - channels] >> 1));
    } else {
      for (size_t i = 0; i < channels; i += 1) line[i] = (uint8_t)(src[i] + (prev[i] >> 1));
      for (size_t i = channels; i < stride; i += 1) line[i] = (uint8_t)(src[i] + (((unsigned)line[i - channels] + (unsigned)prev[i]) >> 1));
    }
  } else if (kind == 4) {
    if (!has_prev) {
      for (size_t i = 0; i < channels; i += 1) line[i] = src[i];
      for (size_t i = channels; i < stride; i += 1) line[i] = (uint8_t)(src[i] + line[i - channels]);
    } else {
      for (size_t i = 0; i < channels; i += 1) line[i] = (uint8_t)(src[i] + prev[i]);
      for (size_t i = channels; i < stride; i += 1) line[i] = (uint8_t)(src[i] + paeth(line[i - channels], prev[i], prev[i - channels]));
    }
  } else {
    memcpy(line, src, stride);
  }
}

static napi_value png_unfilter(napi_env env, napi_callback_info info) {
  Call call;
  const uint8_t *raw = NULL;
  size_t raw_len = 0;
  int32_t width = 0, height = 0, channels = 0;
  if (!take_args(env, info, 4, &call)) return status(env, -EINVAL);
  if (!buffer_arg(&call, 0, &raw, &raw_len) || !int_arg(&call, 1, &width) || !int_arg(&call, 2, &height) || !int_arg(&call, 3, &channels)) return NULL;
  if (width < 0 || height < 0 || (channels != 3 && channels != 4)) return status(env, -EINVAL);
  uint64_t pixels = (uint64_t)width * (uint64_t)height;
  if (pixels > (1ULL << 28)) return status(env, -ENOMEM);
  size_t stride = (size_t)width * (size_t)channels;
  size_t row_bytes = stride + 1;
  uint64_t needed = (uint64_t)row_bytes * (uint64_t)height;
  if (needed > ((1ULL << 30) + (1ULL << 28))) return status(env, -ENOMEM);
  if ((uint64_t)raw_len < needed) return status(env, -ERANGE);
  size_t out_len = (size_t)pixels * 4;
  void *out_ptr = NULL;
  napi_value result = NULL;
  if (napi_create_buffer(env, out_len, &out_ptr, &result) != napi_ok) return status(env, -ENOMEM);
  if (width == 0 || height == 0) return result;
  uint8_t *out = (uint8_t *)out_ptr;
  if (channels == 4) {
    for (int32_t y = 0; y < height; y += 1) {
      const uint8_t *in_row = raw + (size_t)y * row_bytes;
      uint8_t *dst = out + (size_t)y * stride;
      const uint8_t *prev = y > 0 ? dst - stride : NULL;
      unfilter_row(in_row[0], dst, in_row + 1, prev, stride, 4, y > 0);
    }
    return result;
  }
  uint8_t *scratch = (uint8_t *)malloc(stride * 2);
  if (scratch == NULL) return status(env, -ENOMEM);
  uint8_t *line = scratch;
  uint8_t *prev = scratch + stride;
  for (int32_t y = 0; y < height; y += 1) {
    const uint8_t *in_row = raw + (size_t)y * row_bytes;
    unfilter_row(in_row[0], line, in_row + 1, prev, stride, 3, y > 0);
    uint8_t *dst = out + (size_t)y * (size_t)width * 4;
    for (int32_t x = 0; x < width; x += 1) {
      size_t s = (size_t)x * 3;
      size_t d = (size_t)x * 4;
      dst[d] = line[s];
      dst[d + 1] = line[s + 1];
      dst[d + 2] = line[s + 2];
      dst[d + 3] = 255;
    }
    uint8_t *swap = prev;
    prev = line;
    line = swap;
  }
  free(scratch);
  return result;
}

static napi_value png_pack_rgba(napi_env env, napi_callback_info info) {
  Call call;
  const uint8_t *pixels = NULL;
  size_t pixels_len = 0;
  int32_t width = 0, height = 0;
  if (!take_args(env, info, 3, &call)) return status(env, -EINVAL);
  if (!buffer_arg(&call, 0, &pixels, &pixels_len) || !int_arg(&call, 1, &width) || !int_arg(&call, 2, &height)) return NULL;
  if (width < 0 || height < 0) return status(env, -EINVAL);
  if ((uint64_t)height > (1ULL << 28)) return status(env, -ENOMEM);
  uint64_t count = (uint64_t)width * (uint64_t)height;
  if (count > (1ULL << 28)) return status(env, -ENOMEM);
  size_t stride = (size_t)width * 4;
  if ((uint64_t)pixels_len < count * 4) return status(env, -ERANGE);
  uint64_t out_bytes = ((uint64_t)stride + 1) * (uint64_t)height;
  if (out_bytes > ((1ULL << 30) + (1ULL << 28))) return status(env, -ENOMEM);
  size_t out_len = (size_t)out_bytes;
  void *out_ptr = NULL;
  napi_value result = NULL;
  if (napi_create_buffer(env, out_len, &out_ptr, &result) != napi_ok) return status(env, -ENOMEM);
  uint8_t *out = (uint8_t *)out_ptr;
  for (int32_t y = 0; y < height; y += 1) {
    uint8_t *dst = out + (size_t)y * (stride + 1);
    dst[0] = 0;
    if (stride > 0) memcpy(dst + 1, pixels + (size_t)y * stride, stride);
  }
  return result;
}

static napi_value png_compare(napi_env env, napi_callback_info info) {
  Call call;
  const uint8_t *pa = NULL, *pb = NULL;
  size_t len_a = 0, len_b = 0;
  int32_t width = 0, height = 0;
  double limit_sq = 0;
  if (!take_args(env, info, 5, &call)) return status(env, -EINVAL);
  if (!buffer_arg(&call, 0, &pa, &len_a) || !buffer_arg(&call, 1, &pb, &len_b)
      || !int_arg(&call, 2, &width) || !int_arg(&call, 3, &height) || !double_arg(&call, 4, &limit_sq)) {
    return NULL;
  }
  if (width < 0 || height < 0) return status(env, -EINVAL);
  uint64_t count = (uint64_t)width * (uint64_t)height;
  if (count > (1ULL << 28)) return status(env, -ENOMEM);
  size_t byte_len = (size_t)count * 4;
  if (len_a < byte_len || len_b < byte_len) return status(env, -ERANGE);
  void *out_ptr = NULL;
  napi_value diff = NULL;
  if (napi_create_buffer(env, byte_len, &out_ptr, &diff) != napi_ok) return status(env, -ENOMEM);
  uint8_t *out = (uint8_t *)out_ptr;
  uint64_t changed = 0;
  for (size_t i = 0; i < byte_len; i += 4) {
    int r = (int)pb[i];
    int g = (int)pb[i + 1];
    int bl = (int)pb[i + 2];
    int dr = (int)pa[i] - r;
    int dg = (int)pa[i + 1] - g;
    int db = (int)pa[i + 2] - bl;
    if ((double)(dr * dr + dg * dg + db * db) > limit_sq) {
      changed += 1;
      out[i] = 255;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 255;
    } else {
      uint8_t light = (uint8_t)(255 - ((255 - ((r + g + bl) / 3)) >> 2));
      out[i] = light;
      out[i + 1] = light;
      out[i + 2] = light;
      out[i + 3] = 255;
    }
  }
  napi_value pair = NULL;
  if (napi_create_array(env, &pair) != napi_ok
      || napi_set_element(env, pair, 0, number(env, (double)changed)) != napi_ok
      || napi_set_element(env, pair, 1, diff) != napi_ok) {
    return status(env, -ENOMEM);
  }
  return pair;
}

static bool define(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value function = NULL;
  return napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &function) == napi_ok
      && napi_set_named_property(env, exports, name, function) == napi_ok;
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  bool ok = define(env, exports, "peerUid", peer_uid)
      && define(env, exports, "peerPid", peer_pid)
      && define(env, exports, "interruptsIgnored", interrupts_ignored)
      && define(env, exports, "openAt", open_at)
      && define(env, exports, "connectAt", connect_at)
      && define(env, exports, "socketInfoAt", socket_info_at)
      && define(env, exports, "openFileAt", open_file_at)
      && define(env, exports, "mkdirAt", mkdir_at)
      && define(env, exports, "renameAt", rename_at)
      && define(env, exports, "renamePaths", rename_paths)
      && define(env, exports, "unlinkAt", unlink_at)
      && define(env, exports, "sizeAt", size_at)
      && define(env, exports, "statAt", stat_at)
      && define(env, exports, "armWatchdog", arm_watchdog)
      && define(env, exports, "disarmWatchdog", disarm_watchdog)
      && define(env, exports, "registerGroup", register_group)
      && define(env, exports, "unregisterGroup", unregister_group)
      && define(env, exports, "renameExclusiveAt", rename_exclusive_at)
      && define(env, exports, "removeDirAt", remove_dir_at)
      && define(env, exports, "nonBlocking", non_blocking)
      && define(env, exports, "listAt", list_at)
      && define(env, exports, "swapAt", swap_at)
      && define(env, exports, "lock", lock)
      && define(env, exports, "watchLifeline", watch_lifeline)
      && define(env, exports, "writeSome", write_some)
      && define(env, exports, "strerror", error_text)
      && define(env, exports, "execProgram", exec_program)
      && define(env, exports, "zoneName", zone_name)
      && define(env, exports, "processInfo", process_info)
      && define(env, exports, "processBasicInfo", process_basic_info)
      && define(env, exports, "accountHome", account_home)
      && define(env, exports, "confineProcess", confine_process)
      && define(env, exports, "footprint", footprint)
      && define(env, exports, "pngUnfilter", png_unfilter)
      && define(env, exports, "pngPackRgba", png_pack_rgba)
      && define(env, exports, "pngCompare", png_compare);
  return ok ? exports : NULL;
}

__attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) {
  return 8;
}
