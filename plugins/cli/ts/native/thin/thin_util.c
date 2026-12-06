#include "thin_internal.h"

volatile sig_atomic_t g_interrupted = 0;
struct sigaction g_old_sigpipe;
bool g_saved_sigpipe = false;
unsigned g_closed_at_launch = 0;

void hold_standard_descriptors(void) {
  for (int fd = 0; fd <= 2; fd++) {
    if (fcntl(fd, F_GETFD) >= 0 || errno != EBADF) continue;
    g_closed_at_launch |= 1u << fd;
    int filler = open("/dev/null", fd == 0 ? O_RDONLY : O_WRONLY);
    if (filler >= 0 && filler != fd) close(filler);
  }
}

void handle_sigint(int sig) {
  (void)sig;
  g_interrupted = 1;
}

int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

double mono_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

double wall_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

void buf_init(Buf *b) {
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
  b->max_cap = 0;
  b->oom = false;
}

void buf_free(Buf *b) {
  free(b->data);
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
  b->max_cap = 0;
}

bool buf_reserve(Buf *b, size_t add) {
  if (b->oom) return false;
  if (add > SIZE_MAX - b->len - 1) {
    b->oom = true;
    return false;
  }
  size_t need = b->len + add + 1;
  if (b->max_cap > 0 && need > b->max_cap) {
    b->oom = true;
    return false;
  }
  if (need <= b->cap) return true;
  size_t next = b->cap == 0 ? 256 : b->cap;
  while (next < need) {
    if (next > SIZE_MAX / 2) {
      next = need;
      break;
    }
    next *= 2;
  }
  if (b->max_cap > 0 && next > b->max_cap) next = b->max_cap;
  char *grown = realloc(b->data, next);
  if (grown == NULL) {
    b->oom = true;
    return false;
  }
  b->data = grown;
  b->cap = next;
  return true;
}

void buf_put(Buf *b, const char *s, size_t n) {
  if (n == 0 || !buf_reserve(b, n)) return;
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = '\0';
}

void buf_puts(Buf *b, const char *s) {
  buf_put(b, s, strlen(s));
}

void buf_putc(Buf *b, char c) {
  if (!buf_reserve(b, 1)) return;
  b->data[b->len++] = c;
  b->data[b->len] = '\0';
}

void buf_put_u_escape(Buf *b, uint32_t cp) {
  static const char HEX[] = "0123456789abcdef";
  char esc[6] = {
    '\\', 'u',
    HEX[(cp >> 12) & 0xf], HEX[(cp >> 8) & 0xf],
    HEX[(cp >> 4) & 0xf], HEX[cp & 0xf],
  };
  buf_put(b, esc, 6);
}

void buf_put_json_str(Buf *b, const char *s, size_t n) {
  buf_putc(b, '"');
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"') buf_puts(b, "\\\"");
    else if (c == '\\') buf_puts(b, "\\\\");
    else if (c == '\b') buf_puts(b, "\\b");
    else if (c == '\f') buf_puts(b, "\\f");
    else if (c == '\n') buf_puts(b, "\\n");
    else if (c == '\r') buf_puts(b, "\\r");
    else if (c == '\t') buf_puts(b, "\\t");
    else if (c < 0x20) buf_put_u_escape(b, c);
    else buf_putc(b, (char)c);
  }
  buf_putc(b, '"');
}

void buf_put_json_cstr(Buf *b, const char *s) {
  buf_put_json_str(b, s, strlen(s));
}

void buf_put_utf8_cp(Buf *b, uint32_t cp) {
  if (cp < 0x80) {
    buf_putc(b, (char)cp);
  } else if (cp < 0x800) {
    char t[2] = {(char)(0xc0 | (cp >> 6)), (char)(0x80 | (cp & 0x3f))};
    buf_put(b, t, 2);
  } else if (cp < 0x10000) {
    char t[3] = {(char)(0xe0 | (cp >> 12)), (char)(0x80 | ((cp >> 6) & 0x3f)), (char)(0x80 | (cp & 0x3f))};
    buf_put(b, t, 3);
  } else {
    char t[4] = {
      (char)(0xf0 | (cp >> 18)), (char)(0x80 | ((cp >> 12) & 0x3f)),
      (char)(0x80 | ((cp >> 6) & 0x3f)), (char)(0x80 | (cp & 0x3f)),
    };
    buf_put(b, t, 4);
  }
}

#if !defined(__APPLE__)
typedef struct {
  uint32_t h[8];
  uint64_t bits;
  uint8_t block[64];
  size_t fill;
} Sha256Ctx;

static inline uint32_t rotr32(uint32_t x, unsigned int n) {
  return (x >> n) | (x << (32 - n));
}

static void sha256_transform(Sha256Ctx *ctx, const uint8_t block[64]) {
  static const uint32_t K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
  };
  uint32_t w[64];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16)
         | ((uint32_t)block[i * 4 + 2] << 8) | (uint32_t)block[i * 4 + 3];
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = ctx->h[0], b = ctx->h[1], c = ctx->h[2], d = ctx->h[3];
  uint32_t e = ctx->h[4], f = ctx->h[5], g = ctx->h[6], h = ctx->h[7];
  for (int i = 0; i < 64; i++) {
    uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    uint32_t ch = (e & f) ^ ((~e) & g);
    uint32_t temp1 = h + S1 + ch + K[i] + w[i];
    uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t temp2 = S0 + maj;
    h = g; g = f; f = e; e = d + temp1;
    d = c; c = b; b = a; a = temp1 + temp2;
  }
  ctx->h[0] += a; ctx->h[1] += b; ctx->h[2] += c; ctx->h[3] += d;
  ctx->h[4] += e; ctx->h[5] += f; ctx->h[6] += g; ctx->h[7] += h;
}

static void sha256_raw(const uint8_t *data, size_t len, uint8_t digest[32]) {
  Sha256Ctx ctx = {
    .h = {0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au, 0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u},
    .bits = (uint64_t)len * 8u,
    .fill = 0,
  };
  size_t off = 0;
  while (len - off >= 64) {
    sha256_transform(&ctx, data + off);
    off += 64;
  }
  ctx.fill = len - off;
  memcpy(ctx.block, data + off, ctx.fill);
  ctx.block[ctx.fill++] = 0x80;
  if (ctx.fill > 56) {
    memset(ctx.block + ctx.fill, 0, 64 - ctx.fill);
    sha256_transform(&ctx, ctx.block);
    ctx.fill = 0;
  }
  memset(ctx.block + ctx.fill, 0, 56 - ctx.fill);
  for (int i = 0; i < 8; i++) ctx.block[56 + i] = (uint8_t)(ctx.bits >> (56 - i * 8));
  sha256_transform(&ctx, ctx.block);
  for (int i = 0; i < 8; i++) {
    digest[i * 4] = (uint8_t)(ctx.h[i] >> 24);
    digest[i * 4 + 1] = (uint8_t)(ctx.h[i] >> 16);
    digest[i * 4 + 2] = (uint8_t)(ctx.h[i] >> 8);
    digest[i * 4 + 3] = (uint8_t)ctx.h[i];
  }
}
#endif

void sha256_hex(const uint8_t *data, size_t len, char out[65]) {
  static const char HEX[] = "0123456789abcdef";
  uint8_t digest[32];
#if defined(__APPLE__)
  CC_SHA256(data, (CC_LONG)len, digest);
#else
  sha256_raw(data, len, digest);
#endif
  for (int i = 0; i < 32; i++) {
    out[i * 2] = HEX[(digest[i] >> 4) & 0xf];
    out[i * 2 + 1] = HEX[digest[i] & 0xf];
  }
  out[64] = '\0';
}

bool is_valid_utf8(const char *s, size_t len) {
  const unsigned char *p = (const unsigned char *)s;
  size_t i = 0;
  while (i < len) {
    unsigned char b = p[i];
    if (b < 0x80) {
      i += 1;
    } else if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= len || (p[i + 1] & 0xc0) != 0x80) return false;
      i += 2;
    } else if (b == 0xe0) {
      if (i + 2 >= len || p[i + 1] < 0xa0 || p[i + 1] > 0xbf || (p[i + 2] & 0xc0) != 0x80) return false;
      i += 3;
    } else if (b == 0xed) {
      if (i + 2 >= len || p[i + 1] < 0x80 || p[i + 1] > 0x9f || (p[i + 2] & 0xc0) != 0x80) return false;
      i += 3;
    } else if (b >= 0xe1 && b <= 0xef) {
      if (i + 2 >= len || (p[i + 1] & 0xc0) != 0x80 || (p[i + 2] & 0xc0) != 0x80) return false;
      i += 3;
    } else if (b == 0xf0) {
      if (i + 3 >= len || p[i + 1] < 0x90 || p[i + 1] > 0xbf || (p[i + 2] & 0xc0) != 0x80 || (p[i + 3] & 0xc0) != 0x80) return false;
      i += 4;
    } else if (b >= 0xf1 && b <= 0xf3) {
      if (i + 3 >= len || (p[i + 1] & 0xc0) != 0x80 || (p[i + 2] & 0xc0) != 0x80 || (p[i + 3] & 0xc0) != 0x80) return false;
      i += 4;
    } else if (b == 0xf4) {
      if (i + 3 >= len || p[i + 1] < 0x80 || p[i + 1] > 0x8f || (p[i + 2] & 0xc0) != 0x80 || (p[i + 3] & 0xc0) != 0x80) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

bool is_valid_utf8_cstr(const char *s) {
  return is_valid_utf8(s, strlen(s));
}

void close_fds_above(int lowest) {
#if defined(__APPLE__)
  const char *listing = "/dev/fd";
#else
  const char *listing = "/proc/self/fd";
#endif
  int found[1024];
  size_t count = 0;
  bool complete = false;
  DIR *dir = opendir(listing);
  if (dir != NULL) {
    int own = dirfd(dir);
    complete = true;
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
      char *end = NULL;
      long fd = strtol(entry->d_name, &end, 10);
      if (end == entry->d_name || *end != '\0' || fd < lowest || fd == own || fd > INT_MAX) continue;
      if (count == sizeof(found) / sizeof(found[0])) {
        complete = false;
        break;
      }
      found[count++] = (int)fd;
    }
    closedir(dir);
  }
  for (size_t i = 0; i < count; i++) close(found[i]);
  if (complete) return;
  struct rlimit limit;
  int top = 4096;
  if (getrlimit(RLIMIT_NOFILE, &limit) == 0 && limit.rlim_cur != RLIM_INFINITY && limit.rlim_cur < (rlim_t)top) top = (int)limit.rlim_cur;
  for (int fd = lowest; fd < top; fd++) close(fd);
}

static void put_replacement(Buf *b) {
  buf_put(b, "\xef\xbf\xbd", 3);
}

bool buf_utf8_replace_invalid(Buf *b) {
  if (b->oom) return false;
  if (b->len == 0 || is_valid_utf8(b->data, b->len)) return true;
  Buf out;
  buf_init(&out);
  const unsigned char *p = (const unsigned char *)b->data;
  size_t i = 0;
  size_t start = 0;
  int needed = 0;
  int seen = 0;
  unsigned char lower = 0x80;
  unsigned char upper = 0xbf;
  while (i < b->len) {
    unsigned char c = p[i];
    if (needed == 0) {
      start = i;
      if (c < 0x80) {
        buf_putc(&out, (char)c);
      } else if (c >= 0xc2 && c <= 0xdf) {
        needed = 1;
      } else if (c >= 0xe0 && c <= 0xef) {
        if (c == 0xe0) lower = 0xa0;
        if (c == 0xed) upper = 0x9f;
        needed = 2;
      } else if (c >= 0xf0 && c <= 0xf4) {
        if (c == 0xf0) lower = 0x90;
        if (c == 0xf4) upper = 0x8f;
        needed = 3;
      } else {
        put_replacement(&out);
      }
      i++;
      continue;
    }
    if (c < lower || c > upper) {
      needed = 0;
      seen = 0;
      lower = 0x80;
      upper = 0xbf;
      put_replacement(&out);
      continue;
    }
    lower = 0x80;
    upper = 0xbf;
    seen++;
    i++;
    if (seen == needed) {
      buf_put(&out, (const char *)p + start, i - start);
      needed = 0;
      seen = 0;
    }
  }
  if (needed != 0) put_replacement(&out);
  if (out.oom) {
    buf_free(&out);
    b->oom = true;
    return false;
  }
  buf_free(b);
  *b = out;
  return true;
}

bool is_ascii_only(const char *s) {
  if (s == NULL) return true;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p >= 0x80) return false;
  }
  return true;
}

size_t utf8_codepoints(const char *s, size_t len) {
  size_t count = 0;
  for (size_t i = 0; i < len; i++) {
    if (((unsigned char)s[i] & 0xc0) != 0x80) count++;
  }
  return count;
}

bool decode_utf8_cp(const char *s, size_t len, size_t *pos, uint32_t *cp) {
  if (*pos >= len) return false;
  unsigned char b0 = (unsigned char)s[*pos];
  if (b0 < 0x80) {
    *cp = b0;
    (*pos)++;
    return true;
  }
  if ((b0 & 0xe0) == 0xc0 && *pos + 1 < len) {
    unsigned char b1 = (unsigned char)s[*pos + 1];
    if ((b1 & 0xc0) != 0x80) return false;
    uint32_t v = ((uint32_t)(b0 & 0x1f) << 6) | (uint32_t)(b1 & 0x3f);
    if (v < 0x80) return false;
    *cp = v;
    *pos += 2;
    return true;
  }
  if ((b0 & 0xf0) == 0xe0 && *pos + 2 < len) {
    unsigned char b1 = (unsigned char)s[*pos + 1];
    unsigned char b2 = (unsigned char)s[*pos + 2];
    if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80) return false;
    uint32_t v = ((uint32_t)(b0 & 0x0f) << 12) | ((uint32_t)(b1 & 0x3f) << 6) | (uint32_t)(b2 & 0x3f);
    if (v < 0x800 || (v >= 0xd800 && v <= 0xdfff)) return false;
    *cp = v;
    *pos += 3;
    return true;
  }
  if ((b0 & 0xf8) == 0xf0 && *pos + 3 < len) {
    unsigned char b1 = (unsigned char)s[*pos + 1];
    unsigned char b2 = (unsigned char)s[*pos + 2];
    unsigned char b3 = (unsigned char)s[*pos + 3];
    if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80 || (b3 & 0xc0) != 0x80) return false;
    uint32_t v = ((uint32_t)(b0 & 0x07) << 18) | ((uint32_t)(b1 & 0x3f) << 12) | ((uint32_t)(b2 & 0x3f) << 6) | (uint32_t)(b3 & 0x3f);
    if (v < 0x10000 || v > 0x10ffff) return false;
    *cp = v;
    *pos += 4;
    return true;
  }
  return false;
}

static int write_all_flags(int fd, const char *data, size_t len, bool honor_int) {
  if (fd >= 0 && fd <= 2 && (g_closed_at_launch & (1u << fd))) {
    errno = EBADF;
    return -1;
  }
  size_t off = 0;
  while (off < len) {
    if (honor_int && g_interrupted) {
      errno = EINTR;
      return -1;
    }
    ssize_t w = write(fd, data + off, len - off);
    if (w < 0) {
      if (errno == EINTR) {
        if (honor_int && g_interrupted) return -1;
        continue;
      }
      return -1;
    }
    off += (size_t)w;
  }
  return 0;
}

int write_all(int fd, const char *data, size_t len) {
  return write_all_flags(fd, data, len, true);
}

int write_all_uninterruptible(int fd, const char *data, size_t len) {
  return write_all_flags(fd, data, len, false);
}

void fallback_exec(const char *core_path, char **argv) {
  if (g_saved_sigpipe) sigaction(SIGPIPE, &g_old_sigpipe, NULL);
  else signal(SIGPIPE, SIG_DFL);
  for (int fd = 0; fd <= 2; fd++) {
    if (g_closed_at_launch & (1u << fd)) close(fd);
  }
  execv(core_path, argv);
  const char *msg = "ardia: failed to execute ardia-core\n";
  (void)write_all(2, msg, strlen(msg));
  _exit(127);
}

bool resolve_siblings(char core_path[PATH_MAX], char addon_path[PATH_MAX]) {
  char raw[PATH_MAX];
#if defined(__APPLE__)
  uint32_t sz = (uint32_t)sizeof(raw);
  if (_NSGetExecutablePath(raw, &sz) != 0) return false;
#else
  ssize_t n = readlink("/proc/self/exe", raw, sizeof(raw) - 1);
  if (n <= 0 || (size_t)n >= sizeof(raw)) return false;
  raw[n] = '\0';
#endif
  char real[PATH_MAX];
  if (realpath(raw, real) == NULL) return false;
  char *slash = strrchr(real, '/');
  if (slash == NULL) return false;
  size_t dir_len = (size_t)(slash - real);
  if (dir_len == 0) dir_len = 1;
  int a = snprintf(core_path, PATH_MAX, "%.*s/%s", (int)dir_len, real, CORE_FILENAME);
  int b = snprintf(addon_path, PATH_MAX, "%.*s/%s", (int)dir_len, real, ADDON_FILENAME);
  return a > 0 && (size_t)a < PATH_MAX && b > 0 && (size_t)b < PATH_MAX;
}

const char *env_nonempty(const char *name) {
  const char *v = getenv(name);
  return (v != NULL && v[0] != '\0') ? v : NULL;
}

bool ascii_ieq(const char *a, const char *b) {
  while (*a && *b) {
    if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
    a++;
    b++;
  }
  return *a == '\0' && *b == '\0';
}

static bool is_py_ascii_space(unsigned char c) {
  return c == ' ' || (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x1f);
}

static bool is_js_ascii_space(unsigned char c) {
  return c == ' ' || (c >= 0x09 && c <= 0x0d);
}

static bool ascii_istr_trimmed_with(const char *val, const char *const *list, size_t n, bool (*is_sp)(unsigned char)) {
  if (val == NULL) return false;
  while (*val && is_sp((unsigned char)*val)) val++;
  size_t len = strlen(val);
  while (len > 0 && is_sp((unsigned char)val[len - 1])) len--;
  for (size_t i = 0; i < n; i++) {
    if (strlen(list[i]) == len && strncasecmp(val, list[i], len) == 0) return true;
  }
  return false;
}

static bool ascii_istr_trimmed(const char *val, const char *const *list, size_t n) {
  return ascii_istr_trimmed_with(val, list, n, is_py_ascii_space);
}

bool js_istr_trimmed(const char *val, const char *const *list, size_t n) {
  return ascii_istr_trimmed_with(val, list, n, is_js_ascii_space);
}

bool env_truthy(const char *name) {
  const char *v = getenv(name);
  if (v == NULL) return false;
  static const char *const FALSY[] = {"", "0", "false", "no", "off"};
  return !ascii_istr_trimmed(v, FALSY, 5);
}

bool str_truthy(const char *v) {
  if (v == NULL) return false;
  static const char *const FALSY[] = {"", "0", "false", "no", "off"};
  return !ascii_istr_trimmed(v, FALSY, 5);
}

bool is_dev_build(void) {
  return strstr(ARDIA_CLI_VERSION, ".dev") != NULL || strncmp(ARDIA_CLI_VERSION, "0.0.0", 5) == 0;
}

bool check_bool_envs_ascii(void) {
  static const char *const VARS[] = {
    "DO_NOT_TRACK", "ARDIA_TELEMETRY", "ARDIA_STAR_PROMPT", "CI", "GITHUB_ACTIONS", "BUILDKITE",
    "JENKINS_URL", "ARDIA_BROWSE_AUTO_SESSION", "AGENT_BROWSER_JSON", "AGENT_BROWSER_HUMANIZE",
    "AGENT_BROWSER_NO_HUMANIZE", "AGENT_BROWSER_CONTENT_BOUNDARIES", "ARDIA_BROWSE_CONTENT_BOUNDARIES",
    "AGENT_BROWSER_ANNOTATE", "AGENT_BROWSER_NO_AUTO_DIALOG", "AGENT_BROWSER_PIN_TAB",
  };
  for (size_t i = 0; i < sizeof(VARS) / sizeof(VARS[0]); i++) {
    if (!is_ascii_only(getenv(VARS[i]))) return false;
  }
  return true;
}

bool telemetry_opted_out(void) {
  const char *dnt = getenv("DO_NOT_TRACK");
  static const char *const DNT_OK[] = {"", "0", "false"};
  if (dnt != NULL && !ascii_istr_trimmed(dnt, DNT_OK, 3)) return true;
  const char *tel = getenv("ARDIA_TELEMETRY");
  static const char *const OFF[] = {"0", "false", "off", "no"};
  if (tel != NULL && ascii_istr_trimmed(tel, OFF, 4)) return true;
  return false;
}

bool prompt_allowed(void) {
  const char *star = getenv("ARDIA_STAR_PROMPT");
  static const char *const OFF[] = {"0", "false", "off", "no"};
  if (star != NULL && ascii_istr_trimmed(star, OFF, 4)) return false;
  static const char *const CI_VARS[] = {"CI", "GITHUB_ACTIONS", "BUILDKITE", "JENKINS_URL"};
  static const char *const CI_OFF[] = {"", "0", "false"};
  for (size_t i = 0; i < 4; i++) {
    const char *v = getenv(CI_VARS[i]);
    if (v != NULL && !ascii_istr_trimmed(v, CI_OFF, 3)) return false;
  }
  return true;
}

LocaleMode locale_mode(void) {
  const char *name = env_nonempty("LC_ALL");
  if (!name) name = env_nonempty("LC_CTYPE");
  if (!name) name = env_nonempty("LANG");
  if (!name || strcmp(name, "C") == 0 || strcmp(name, "POSIX") == 0 || strcmp(name, "C.UTF-8") == 0
      || strcmp(name, "C.utf8") == 0 || strcmp(name, "UTF-8") == 0) {
    return LOCALE_SURROGATEESCAPE;
  }
  if (strchr(name, '/') != NULL || strstr(name, "..") != NULL) return LOCALE_UNSUPPORTED;
#if defined(__APPLE__)
  char p[PATH_MAX];
  int w = snprintf(p, sizeof(p), "/usr/share/locale/%s/LC_CTYPE", name);
  if (w > 0 && (size_t)w < sizeof(p) && access(p, F_OK) != 0) return LOCALE_SURROGATEESCAPE;
#endif
  const char *dot = strchr(name, '.');
  const char *cs = dot ? dot + 1 : name;
  if (strncasecmp(cs, "utf-8", 5) == 0 && (cs[5] == '\0' || cs[5] == '@')) return LOCALE_STRICT;
  if (strncasecmp(cs, "utf8", 4) == 0 && (cs[4] == '\0' || cs[4] == '@')) return LOCALE_STRICT;
  return LOCALE_UNSUPPORTED;
}

bool check_env_utf8(void) {
  for (char **e = environ; e != NULL && *e != NULL; e++) {
    const char *eq = strchr(*e, '=');
    if (!eq) continue;
    size_t klen = (size_t)(eq - *e);
    bool check = (klen >= 14 && strncmp(*e, "AGENT_BROWSER_", 14) == 0)
      || (klen == 18 && strncmp(*e, "ARDIA_CRUX_API_KEY", 18) == 0)
      || (klen == 14 && strncmp(*e, "ARDIA_DATA_DIR", 14) == 0)
      || (klen == 17 && strncmp(*e, "ARDIA_CONFIG_HOME", 17) == 0)
      || (klen == 15 && strncmp(*e, "XDG_CONFIG_HOME", 15) == 0)
      || (klen == 14 && strncmp(*e, "ARDIA_AGENT_ID", 14) == 0)
      || (klen == 18 && strncmp(*e, "ARDIA_BROWSE_BUILD", 18) == 0)
      || (klen == 10 && strncmp(*e, "ARDIA_PORT", 10) == 0)
      || (klen == 8 && strncmp(*e, "ARDIA_WS", 8) == 0)
      || (klen == 13 && strncmp(*e, "ARDIA_CDP_URL", 13) == 0)
      || (klen == 4 && strncmp(*e, "HOME", 4) == 0)
      || (klen == 13 && strncmp(*e, "XDG_DATA_HOME", 13) == 0);
    if (check && !is_valid_utf8_cstr(*e)) return false;
  }
  return true;
}

bool valid_name(const char *s) {
  if (s == NULL || s[0] == '\0') return false;
  size_t len = strlen(s);
  if (len > 64) return false;
  if (!isalnum((unsigned char)s[0])) return false;
  for (size_t i = 1; i < len; i++) {
    unsigned char c = (unsigned char)s[i];
    if (!isalnum(c) && c != '.' && c != '_' && c != '-') return false;
  }
  return true;
}

bool pure_uint(const char *s, int64_t *out) {
  if (s == NULL || s[0] == '\0') return false;
  if (s[0] == '0' && s[1] != '\0') return false;
  size_t len = strlen(s);
  if (len > 10) return false;
  int64_t val = 0;
  for (size_t i = 0; i < len; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
    val = val * 10 + (s[i] - '0');
  }
  if (out) *out = val;
  return true;
}

bool pure_int(const char *s, int64_t *out) {
  if (s == NULL || s[0] == '\0') return false;
  bool neg = false;
  if (*s == '-') {
    neg = true;
    s++;
  }
  int64_t v = 0;
  if (!pure_uint(s, &v)) return false;
  if (neg && v == 0) return false;
  if (out) *out = neg ? -v : v;
  return true;
}

bool str_in(const char *s, const char *const *list, size_t n) {
  for (size_t i = 0; i < n; i++) {
    if (strcmp(s, list[i]) == 0) return true;
  }
  return false;
}

void generate_req_id(char out[17]) {
  static const char HEX[] = "0123456789abcdef";
  uint8_t raw[8];
#if defined(__APPLE__)
  arc4random_buf(raw, sizeof(raw));
#else
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  bool ok = false;
  if (fd >= 0) {
    ok = (read(fd, raw, sizeof(raw)) == (ssize_t)sizeof(raw));
    close(fd);
  }
  if (!ok) {
    uint64_t v = ((uint64_t)getpid() << 32) ^ (uint64_t)now_ms() ^ (uint64_t)(uintptr_t)&raw;
    memcpy(raw, &v, sizeof(raw));
  }
#endif
  for (int i = 0; i < 8; i++) {
    out[i * 2] = HEX[raw[i] >> 4];
    out[i * 2 + 1] = HEX[raw[i] & 0x0f];
  }
  out[16] = '\0';
}

void append_env_list(Buf *b, const char **explicit_items, size_t n_explicit, const char *env_var) {
  buf_putc(b, '[');
  bool first = true;
  for (size_t i = 0; i < n_explicit; i++) {
    if (!first) buf_putc(b, ',');
    first = false;
    buf_put_json_cstr(b, explicit_items[i]);
  }
  const char *ev = getenv(env_var);
  if (ev != NULL && ev[0] != '\0') {
    const char *p = ev;
    while (*p) {
      const char *comma = strchr(p, ',');
      size_t len = comma ? (size_t)(comma - p) : strlen(p);
      if (len > 0) {
        if (!first) buf_putc(b, ',');
        first = false;
        buf_put_json_str(b, p, len);
      }
      if (!comma) break;
      p = comma + 1;
    }
  }
  buf_putc(b, ']');
}
