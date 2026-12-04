#include "thin_internal.h"

static bool buf_eq_lit(const Buf *b, const char *lit) {
  size_t n = strlen(lit);
  return b->len == n && (n == 0 || (b->data != NULL && memcmp(b->data, lit, n) == 0));
}

void stdio_queue_err(Buf *stdout_out, const char *caller_id_json, int exit_val, const char *code, const char *msg) {
  buf_puts(stdout_out, "{\"id\":");
  buf_puts(stdout_out, caller_id_json != NULL ? caller_id_json : "null");
  char head[64];
  snprintf(head, sizeof(head), ",\"ok\":false,\"exit\":%d,\"code\":", exit_val);
  buf_puts(stdout_out, head);
  buf_put_json_cstr(stdout_out, code);
  buf_puts(stdout_out, ",\"error\":");
  buf_put_json_cstr(stdout_out, msg);
  buf_puts(stdout_out, "}\n");
}

size_t stdio_pending_bytes(const StdioSlot slots[STDIO_MAX_INFLIGHT]) {
  size_t total = 0;
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (!slots[i].active) continue;
    if (slots[i].pending_wire != NULL) total += slots[i].pending_wire_len;
    if (slots[i].caller_id_json != NULL) total += strlen(slots[i].caller_id_json);
  }
  return total;
}

bool stdio_id_too_long(const Buf *token) {
  if (token->len == 0 || token->data == NULL || token->data[0] != '"') return false;
  JsonP q = {.s = token->data, .len = token->len, .pos = 0};
  Buf decoded;
  buf_init(&decoded);
  bool parsed = jp_string(&q, &decoded, STR_JSON_UTF8) && !decoded.oom;
  bool too_long = !parsed || decoded.len > STDIO_MAX_ID_BYTES;
  buf_free(&decoded);
  return too_long;
}

void stdio_frame_queued(StdioSlot *slot, size_t start, size_t end) {
  slot->frame_queued = true;
  slot->frame_started = false;
  slot->frame_start = start;
  slot->frame_end = end;
}

void stdio_frames_written(StdioSlot slots[STDIO_MAX_INFLIGHT], size_t off) {
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (!slots[i].active || !slots[i].frame_queued) continue;
    if (off > slots[i].frame_start) slots[i].frame_started = true;
    if (off >= slots[i].frame_end) slots[i].frame_queued = false;
  }
}

void stdio_frames_compacted(StdioSlot slots[STDIO_MAX_INFLIGHT], size_t removed) {
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (!slots[i].active || !slots[i].frame_queued) continue;
    if (slots[i].frame_end <= removed) {
      slots[i].frame_started = true;
      slots[i].frame_queued = false;
      continue;
    }
    if (slots[i].frame_start < removed) slots[i].frame_started = true;
    slots[i].frame_start = slots[i].frame_start > removed ? slots[i].frame_start - removed : 0;
    slots[i].frame_end -= removed;
  }
}

bool stdio_withdraw_frame(StdioSlot slots[STDIO_MAX_INFLIGHT], size_t idx, Buf *daemon_out) {
  StdioSlot *slot = &slots[idx];
  if (!slot->frame_queued || slot->frame_started) return false;
  size_t start = slot->frame_start;
  size_t end = slot->frame_end;
  if (end > daemon_out->len || start > end) return false;
  size_t cut = end - start;
  if (end < daemon_out->len) memmove(daemon_out->data + start, daemon_out->data + end, daemon_out->len - end);
  daemon_out->len -= cut;
  if (daemon_out->data != NULL) daemon_out->data[daemon_out->len] = '\0';
  slot->frame_queued = false;
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (i == idx || !slots[i].active || !slots[i].frame_queued) continue;
    if (slots[i].frame_start >= end) {
      slots[i].frame_start -= cut;
      slots[i].frame_end -= cut;
    }
  }
  return true;
}

void stdio_adopt_or_append(Buf *dst, char *data, size_t len, size_t cap) {
  if (dst->len == 0 && !dst->oom && cap > len && (dst->max_cap == 0 || cap <= dst->max_cap)) {
    free(dst->data);
    dst->data = data;
    dst->len = len;
    dst->cap = cap;
    dst->data[len] = '\0';
    return;
  }
  buf_put(dst, data, len);
  free(data);
}

static bool stdio_id_active(StdioSlot slots[STDIO_MAX_INFLIGHT], const char *id_json) {
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (slots[i].active && strcmp(slots[i].caller_id_json, id_json) == 0) return true;
  }
  return false;
}

bool stdio_handle_input_line(
    const char *line,
    size_t len,
    const StdioConfig *cfg,
    int *sock_fd,
    StdioSpawn *sp,
    StdioSlot slots[STDIO_MAX_INFLIGHT],
    size_t *in_flight,
    int64_t *next_req_id,
    int64_t *next_auto_id,
    Buf *daemon_out,
    Buf *stdout_out) {
  JsonP p = {.s = line, .len = len, .pos = 0};
  jp_ws(&p);
  if (p.pos >= p.len) return true;

  Buf caller_id;
  Buf argv_json;
  Buf stdin_val;
  Buf script_stdin;
  Buf cwd_val;
  StdioArgv parsed_argv = {0};
  buf_init(&caller_id);
  buf_init(&argv_json);
  buf_init(&stdin_val);
  buf_init(&script_stdin);
  buf_init(&cwd_val);

  bool has_id = false;
  bool has_argv = false;
  bool has_stdin = false;
  bool has_cwd = false;
  bool is_repl_script = false;
  bool opt_json = cfg->json;
  bool opt_full = cfg->full;
  bool opt_no_changes = cfg->no_changes;
  bool opt_no_text = cfg->no_text;
  const char *deferred_err = NULL;

  if (p.s[p.pos] == '[') {
    if (!stdio_parse_argv_array(&p, &argv_json, &parsed_argv, &is_repl_script)) {
      stdio_queue_err(stdout_out, NULL, 1, "usage_error", "argv must be a non-empty array of strings");
      goto cleanup;
    }
    jp_ws(&p);
    if (p.pos != p.len) {
      stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
      goto cleanup;
    }
    has_argv = true;
  } else if (p.s[p.pos] == '{') {
    p.pos++;
    jp_ws(&p);
    bool is_cancel = false;
    bool bad_cancel = false;
    bool bad_id = false;
    bool id_too_long = false;
    bool cancel_too_long = false;
    bool scanned_too_long = false;
    Buf cancel_id;
    buf_init(&cancel_id);
    if (p.pos < p.len && p.s[p.pos] != '}') {
      for (;;) {
        jp_ws(&p);
        Buf key;
        buf_init(&key);
        if (!jp_string(&p, &key, STR_JSON_UTF8) || key.oom) {
          buf_free(&key);
          buf_free(&cancel_id);
          stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
          goto cleanup;
        }
        jp_ws(&p);
        if (p.pos >= p.len || p.s[p.pos] != ':') {
          buf_free(&key);
          buf_free(&cancel_id);
          stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
          goto cleanup;
        }
        p.pos++;
        jp_ws(&p);
        if (buf_eq_lit(&key, "cancel")) {
          is_cancel = true;
          cancel_id.len = 0;
          size_t save = p.pos;
          if (!stdio_parse_id_token(&p, &cancel_id, &cancel_too_long)) {
            bad_cancel = true;
            p.pos = save;
            if (!jp_skip(&p, 0)) {
              buf_free(&key);
              buf_free(&cancel_id);
              stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
              goto cleanup;
            }
          }
        } else if (buf_eq_lit(&key, "id")) {
          if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "null", 4) == 0) {
            p.pos += 4;
            has_id = false;
            caller_id.len = 0;
          } else {
            caller_id.len = 0;
            size_t save = p.pos;
            if (!stdio_parse_id_token(&p, &caller_id, &scanned_too_long)) {
              bad_id = true;
              p.pos = save;
              if (!jp_skip(&p, 0)) {
                buf_free(&key);
                buf_free(&cancel_id);
                stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
                goto cleanup;
              }
            } else if (scanned_too_long || stdio_id_too_long(&caller_id)) {
              id_too_long = true;
              has_id = false;
              caller_id.len = 0;
            } else {
              has_id = true;
            }
          }
        } else if (buf_eq_lit(&key, "argv")) {
          argv_json.len = 0;
          stdio_argv_free(&parsed_argv);
          has_argv = false;
          size_t save = p.pos;
          if (!stdio_parse_argv_array(&p, &argv_json, &parsed_argv, &is_repl_script)) {
            if (!deferred_err) deferred_err = "argv must be a non-empty array of strings";
            p.pos = save;
            if (!jp_skip(&p, 0)) {
              buf_free(&key);
              buf_free(&cancel_id);
              stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
              goto cleanup;
            }
          } else {
            has_argv = true;
          }
        } else if (buf_eq_lit(&key, "stdin")) {
          if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "null", 4) == 0) {
            p.pos += 4;
            has_stdin = false;
            stdin_val.len = 0;
          } else {
            stdin_val.len = 0;
            size_t save = p.pos;
            if (!jp_string(&p, &stdin_val, STR_JSON_UTF8) || stdin_val.oom) {
              if (!deferred_err) deferred_err = "stdin must be a string or null";
              p.pos = save;
              if (!jp_skip(&p, 0)) {
                buf_free(&key);
                buf_free(&cancel_id);
                stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
                goto cleanup;
              }
            } else {
              has_stdin = true;
            }
          }
        } else if (buf_eq_lit(&key, "cwd")) {
          if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "null", 4) == 0) {
            p.pos += 4;
            has_cwd = false;
            cwd_val.len = 0;
          } else {
            cwd_val.len = 0;
            size_t save = p.pos;
            if (!jp_string(&p, &cwd_val, STR_JSON_UTF8) || cwd_val.oom || cwd_val.len == 0 || memchr(cwd_val.data, '\0', cwd_val.len) != NULL) {
              if (!deferred_err) deferred_err = "cwd must be a non-empty string";
              p.pos = save;
              if (!jp_skip(&p, 0)) {
                buf_free(&key);
                buf_free(&cancel_id);
                stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
                goto cleanup;
              }
            } else {
              has_cwd = true;
            }
          }
        } else if (buf_eq_lit(&key, "json") || buf_eq_lit(&key, "full") || buf_eq_lit(&key, "no_changes") || buf_eq_lit(&key, "no_text")) {
          if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "true", 4) == 0) {
            p.pos += 4;
            if (buf_eq_lit(&key, "json")) opt_json = true;
            else if (buf_eq_lit(&key, "full")) opt_full = true;
            else if (buf_eq_lit(&key, "no_changes")) opt_no_changes = true;
            else opt_no_text = true;
          } else if (p.pos + 5 <= p.len && memcmp(p.s + p.pos, "false", 5) == 0) {
            p.pos += 5;
            if (buf_eq_lit(&key, "json")) opt_json = false;
            else if (buf_eq_lit(&key, "full")) opt_full = false;
            else if (buf_eq_lit(&key, "no_changes")) opt_no_changes = false;
            else opt_no_text = false;
          } else if (!jp_skip(&p, 0)) {
            buf_free(&key);
            buf_free(&cancel_id);
            stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
            goto cleanup;
          }
        } else if (!jp_skip(&p, 0)) {
          buf_free(&key);
          buf_free(&cancel_id);
          stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
          goto cleanup;
        }
        buf_free(&key);
        jp_ws(&p);
        if (p.pos >= p.len) {
          buf_free(&cancel_id);
          stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
          goto cleanup;
        }
        if (p.s[p.pos] == '}') {
          p.pos++;
          break;
        }
        if (p.s[p.pos] != ',') {
          buf_free(&cancel_id);
          stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
          goto cleanup;
        }
        p.pos++;
      }
    } else if (p.pos < p.len && p.s[p.pos] == '}') {
      p.pos++;
    } else {
      buf_free(&cancel_id);
      stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
      goto cleanup;
    }
    jp_ws(&p);
    if (p.pos != p.len) {
      buf_free(&cancel_id);
      stdio_queue_err(stdout_out, NULL, 1, "usage_error", "invalid JSON line on stdin");
      goto cleanup;
    }
    if (is_cancel) {
      if (!bad_cancel && (cancel_too_long || stdio_id_too_long(&cancel_id))) {
        stdio_queue_err(stdout_out, NULL, 1, "usage_error", STDIO_ID_TOO_LONG);
      } else if (bad_cancel) {
        stdio_queue_err(stdout_out, NULL, 1, "usage_error", "cancel requires a string or integer id");
      } else {
        for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
          if (slots[i].active && strcmp(slots[i].caller_id_json, cancel_id.data) == 0) {
            if (slots[i].pending_wire != NULL) {
              buf_puts(stdout_out, "{\"id\":");
              buf_puts(stdout_out, slots[i].caller_id_json);
              buf_puts(stdout_out, ",\"ok\":false,\"exit\":130,\"out\":\"\",\"err\":\"cancelled\\n\",\"code\":\"interrupted\"}\n");
              free(slots[i].pending_wire);
              slots[i].pending_wire = NULL;
              slots[i].pending_wire_len = 0;
              slots[i].pending_wire_cap = 0;
              free(slots[i].caller_id_json);
              slots[i].caller_id_json = NULL;
              slots[i].active = false;
              (*in_flight)--;
            } else if (stdio_withdraw_frame(slots, i, daemon_out)) {
              buf_puts(stdout_out, "{\"id\":");
              buf_puts(stdout_out, slots[i].caller_id_json);
              buf_puts(stdout_out, ",\"ok\":false,\"exit\":130,\"out\":\"\",\"err\":\"cancelled\\n\",\"code\":\"interrupted\"}\n");
              free(slots[i].caller_id_json);
              slots[i].caller_id_json = NULL;
              slots[i].active = false;
              (*in_flight)--;
            } else if (slots[i].frame_queued && slots[i].frame_started) {
              if (!slots[i].cut_requested) {
                buf_puts(stdout_out, "{\"id\":");
                buf_puts(stdout_out, slots[i].caller_id_json);
                buf_puts(stdout_out, ",\"ok\":false,\"exit\":130,\"out\":\"\",\"err\":\"cancelled\\n\",\"code\":\"interrupted\"}\n");
                slots[i].cut_requested = true;
              }
            } else if (*sock_fd >= 0 && !slots[i].cancel_sent) {
              slots[i].cancel_sent = true;
              char cbuf[64];
              snprintf(cbuf, sizeof(cbuf), "{\"cancel\":%lld}\n", (long long)slots[i].req_id);
              buf_puts(daemon_out, cbuf);
            }
            break;
          }
        }
      }
      buf_free(&cancel_id);
      goto cleanup;
    }
    buf_free(&cancel_id);
    if (id_too_long || (has_id && stdio_id_too_long(&caller_id))) {
      stdio_queue_err(stdout_out, NULL, 1, "usage_error", STDIO_ID_TOO_LONG);
      goto cleanup;
    }
    if (bad_id) {
      stdio_queue_err(stdout_out, NULL, 1, "usage_error", "id must be a string or safe integer");
      goto cleanup;
    }
    if (deferred_err != NULL) {
      stdio_queue_err(stdout_out, has_id ? caller_id.data : NULL, 1, "usage_error", deferred_err);
      goto cleanup;
    }
    if (!has_argv) {
      stdio_queue_err(stdout_out, has_id ? caller_id.data : NULL, 1, "usage_error", "argv must be a non-empty array of strings");
      goto cleanup;
    }
  } else {
    stdio_queue_err(stdout_out, NULL, 1, "usage_error", "each stdin line must be a JSON object or argv array");
    goto cleanup;
  }

  const char *unsupported = stdio_unsupported_reason(&parsed_argv, has_stdin);
  if (unsupported != NULL) {
    stdio_queue_err(stdout_out, has_id ? caller_id.data : NULL, 1, "usage_error", unsupported);
    goto cleanup;
  }

  if (!has_id) {
    char idbuf[32];
    for (;;) {
      int64_t cand = (*next_auto_id)++;
      snprintf(idbuf, sizeof(idbuf), "%lld", (long long)cand);
      if (!stdio_id_active(slots, idbuf)) break;
    }
    buf_puts(&caller_id, idbuf);
  }
  if (caller_id.oom || caller_id.data == NULL) goto cleanup;

  if (stdio_id_active(slots, caller_id.data)) {
    stdio_queue_err(stdout_out, caller_id.data, 1, "usage_error", "duplicate in-flight request id");
    goto cleanup;
  }

  size_t free_idx = STDIO_MAX_INFLIGHT;
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (!slots[i].active) {
      free_idx = i;
      break;
    }
  }
  if (free_idx == STDIO_MAX_INFLIGHT) {
    stdio_queue_err(stdout_out, caller_id.data, 2, "busy", "too many concurrent requests (max 64)");
    goto cleanup;
  }

  bool has_script_stdin = false;
  if (stdio_str_eq(&parsed_argv, 0, "script") && !has_stdin) {
    const char *serr = NULL;
    const char *eff_cwd = (has_cwd && cwd_val.data) ? cwd_val.data : cfg->cwd;
    if (!stdio_prepare_script_stdin(&parsed_argv, eff_cwd, &script_stdin, &is_repl_script, &serr)) {
      stdio_queue_err(stdout_out, caller_id.data, 1, "usage_error", serr ? serr : "invalid script arguments");
      goto cleanup;
    }
    has_script_stdin = true;
  }

  bool defer_send = false;
  if (*sock_fd < 0) {
    if (!sp->active) *sock_fd = try_connect_daemon_within(cfg->data_root, cfg->key_hex, STDIO_CONNECT_STEP_MS);
    if (*sock_fd < 0 && !g_interrupted && cfg->can_spawn) {
      if (!stdio_spawn_begin(sp, cfg, sock_fd)) {
        stdio_queue_err(stdout_out, caller_id.data, 1, "daemon_gone", "the browse daemon disconnected");
        goto cleanup;
      }
      if (*sock_fd < 0) defer_send = true;
    } else if (*sock_fd < 0) {
      stdio_queue_err(stdout_out, caller_id.data, 1, "daemon_gone", "the browse daemon disconnected");
      stdio_argv_free(&parsed_argv);
      buf_free(&caller_id);
      buf_free(&argv_json);
      buf_free(&stdin_val);
      buf_free(&script_stdin);
      buf_free(&cwd_val);
      return false;
    }
  }

  int64_t req_id = (*next_req_id)++;
  Buf wire;
  buf_init(&wire);
  char hdr[160];
  snprintf(hdr, sizeof(hdr), "{\"keep_alive\":true,\"req_id\":%lld,\"argv\":", (long long)req_id);
  buf_puts(&wire, hdr);
  buf_put(&wire, argv_json.data, argv_json.len);
  buf_puts(&wire, ",\"options\":{\"json\":");
  buf_puts(&wire, opt_json ? "true" : "false");
  buf_puts(&wire, ",\"full\":");
  buf_puts(&wire, opt_full ? "true" : "false");
  buf_puts(&wire, ",\"no_changes\":");
  buf_puts(&wire, opt_no_changes ? "true" : "false");
  buf_puts(&wire, ",\"no_text\":");
  buf_puts(&wire, opt_no_text ? "true" : "false");
  if (is_repl_script && !cfg->content_boundaries) {
    buf_puts(&wire, ",\"compact_boundaries\":true");
  }
  buf_puts(&wire, cfg->static_opts_suffix);
  buf_puts(&wire, "},\"cwd\":");
  if (has_cwd) buf_put_json_str(&wire, cwd_val.data, cwd_val.len);
  else buf_put_json_cstr(&wire, cfg->cwd);
  buf_puts(&wire, ",\"env\":{");
  buf_puts(&wire, cfg->env_json);
  buf_puts(&wire, "},\"stdin\":");
  if (has_stdin) buf_put_json_str(&wire, stdin_val.data ? stdin_val.data : "", stdin_val.len);
  else if (has_script_stdin) buf_put_json_str(&wire, script_stdin.data ? script_stdin.data : "", script_stdin.len);
  else buf_puts(&wire, "null");
  buf_puts(&wire, ",\"telemetry\":");
  buf_puts(&wire, cfg->tel_shareable ? "true" : "false");
  snprintf(hdr, sizeof(hdr), ",\"thin_client\":true,\"thin_ppid\":%d", cfg->ppid);
  buf_puts(&wire, hdr);
  if (cfg->is_auto) buf_puts(&wire, ",\"thin_auto\":true");
  if (!defer_send) buf_puts(&wire, "}\n");

  if (wire.oom || wire.len + (defer_send ? 2 : 0) > MAX_REQUEST_BYTES) {
    buf_free(&wire);
    stdio_queue_err(stdout_out, caller_id.data, 1, "usage_error", "request exceeds maximum wire size");
    goto cleanup;
  }

  char *id_copy = strdup(caller_id.data);
  if (id_copy == NULL) {
    buf_free(&wire);
    goto cleanup;
  }
  if (defer_send) {
    slots[free_idx].pending_wire = wire.data;
    slots[free_idx].pending_wire_len = wire.len;
    slots[free_idx].pending_wire_cap = wire.cap;
    slots[free_idx].frame_queued = false;
    slots[free_idx].cut_requested = false;
    slots[free_idx].frame_started = false;
    slots[free_idx].cancel_sent = false;
    wire.data = NULL;
    wire.len = 0;
  } else {
    size_t frame_start = daemon_out->len;
    stdio_adopt_or_append(daemon_out, wire.data, wire.len, wire.cap);
    stdio_frame_queued(&slots[free_idx], frame_start, daemon_out->len);
    slots[free_idx].cancel_sent = false;
    wire.data = NULL;
    wire.len = 0;
    wire.cap = 0;
    if (daemon_out->oom) {
      free(id_copy);
      stdio_argv_free(&parsed_argv);
      buf_free(&caller_id);
      buf_free(&argv_json);
      buf_free(&stdin_val);
      buf_free(&script_stdin);
      buf_free(&cwd_val);
      return false;
    }
    slots[free_idx].pending_wire = NULL;
    slots[free_idx].pending_wire_len = 0;
    slots[free_idx].pending_wire_cap = 0;
  }

  slots[free_idx].req_id = req_id;
  slots[free_idx].caller_id_json = id_copy;
  slots[free_idx].is_close =
      stdio_str_eq(&parsed_argv, 0, "close") || stdio_str_eq(&parsed_argv, 0, "quit") || stdio_str_eq(&parsed_argv, 0, "exit");
  {
    const char *first = parsed_argv.count > 0 ? parsed_argv.data[0] : "";
    snprintf(slots[free_idx].command, sizeof(slots[free_idx].command), "%s", alias_of(first));
    slots[free_idx].mutating = is_mutating(slots[free_idx].command);
    int64_t span = 0;
    if (!compute_deadline_ms((const char **)parsed_argv.data, parsed_argv.count, cfg->default_timeout_ms, &span) || span <= 0) span = 600000;
    int64_t forced = 0;
    const char *forced_env = getenv("ARDIA_TEST_STDIO_DEADLINE_MS");
    if (forced_env != NULL && pure_uint(forced_env, &forced) && forced > 0) span = forced;
    slots[free_idx].span_ms = span;
    slots[free_idx].deadline_at = now_ms() + span;
  }
  slots[free_idx].active = true;
  (*in_flight)++;

cleanup:
  stdio_argv_free(&parsed_argv);
  buf_free(&caller_id);
  buf_free(&argv_json);
  buf_free(&stdin_val);
  buf_free(&script_stdin);
  buf_free(&cwd_val);
  return true;
}

int stdio_handle_daemon_line(
    const char *line,
    size_t len,
    StdioSlot slots[STDIO_MAX_INFLIGHT],
    size_t *in_flight,
    Buf *stdout_out,
    bool *closed_session) {
  JsonP p = {.s = line, .len = len, .pos = 0};
  jp_ws(&p);
  if (p.pos >= p.len || p.s[p.pos] != '{') return 0;
  p.pos++;
  jp_ws(&p);
  if (p.pos >= p.len || p.s[p.pos] == '}') return 0;

  bool has_req_id = false;
  bool busy_elsewhere = false;
  int64_t req_id = 0;
  int64_t exit_val = 0;
  Buf rest_fields;
  buf_init(&rest_fields);

  for (;;) {
    jp_ws(&p);
    size_t key_start = p.pos;
    Buf key;
    buf_init(&key);
    if (!jp_string(&p, &key, STR_JSON_UTF8) || key.oom) {
      buf_free(&key);
      buf_free(&rest_fields);
      return 0;
    }
    jp_ws(&p);
    if (p.pos >= p.len || p.s[p.pos] != ':') {
      buf_free(&key);
      buf_free(&rest_fields);
      return 0;
    }
    p.pos++;
    jp_ws(&p);
    if (buf_eq_lit(&key, "req_id")) {
      size_t s0 = 0, s1 = 0;
      bool is_flt = false;
      size_t save = p.pos;
      if (jp_number_span(&p, &s0, &s1, &is_flt) && !is_flt && s1 - s0 < 32) {
        char tmp[32];
        memcpy(tmp, p.s + s0, s1 - s0);
        tmp[s1 - s0] = '\0';
        req_id = strtoll(tmp, NULL, 10);
        has_req_id = true;
      } else {
        p.pos = save;
        if (!jp_skip(&p, 0)) {
          buf_free(&key);
          buf_free(&rest_fields);
          return 0;
        }
      }
    } else {
      if (buf_eq_lit(&key, "busy_elsewhere")) {
        if (p.pos + 4 <= p.len && memcmp(p.s + p.pos, "true", 4) == 0) {
          p.pos += 4;
          busy_elsewhere = true;
        } else if (!jp_skip(&p, 0)) {
          buf_free(&key);
          buf_free(&rest_fields);
          return 0;
        }
      } else if (buf_eq_lit(&key, "exit")) {
        size_t s0 = 0, s1 = 0;
        bool is_flt = false;
        size_t save = p.pos;
        if (jp_number_span(&p, &s0, &s1, &is_flt) && !is_flt && s1 - s0 < 32) {
          char tmp[32];
          memcpy(tmp, p.s + s0, s1 - s0);
          tmp[s1 - s0] = '\0';
          exit_val = strtoll(tmp, NULL, 10);
        } else {
          p.pos = save;
          if (!jp_skip(&p, 0)) {
            buf_free(&key);
            buf_free(&rest_fields);
            return 0;
          }
        }
      } else if (!jp_skip(&p, 0)) {
        buf_free(&key);
        buf_free(&rest_fields);
        return 0;
      }
      size_t val_end = p.pos;
      buf_putc(&rest_fields, ',');
      buf_put(&rest_fields, line + key_start, val_end - key_start);
    }
    buf_free(&key);
    jp_ws(&p);
    if (p.pos >= p.len) {
      buf_free(&rest_fields);
      return 0;
    }
    if (p.s[p.pos] == '}') {
      p.pos++;
      break;
    }
    if (p.s[p.pos] != ',') {
      buf_free(&rest_fields);
      return 0;
    }
    p.pos++;
  }
  jp_ws(&p);
  if (p.pos != p.len || !has_req_id) {
    buf_free(&rest_fields);
    return 0;
  }
  if (rest_fields.oom) {
    buf_free(&rest_fields);
    return -1;
  }

  size_t match = STDIO_MAX_INFLIGHT;
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (slots[i].active && !slots[i].cut_requested && slots[i].req_id == req_id) {
      match = i;
      break;
    }
  }
  if (match == STDIO_MAX_INFLIGHT) {
    buf_free(&rest_fields);
    return 1;
  }

  if (busy_elsewhere) {
    stdio_queue_err(
        stdout_out, slots[match].caller_id_json, exit_val == 0 ? 2 : (int)exit_val,
        "busy_elsewhere", "session registry is busy; retry the request");
  } else {
    buf_puts(stdout_out, "{\"id\":");
    buf_puts(stdout_out, slots[match].caller_id_json);
    buf_puts(stdout_out, ",\"ok\":");
    buf_puts(stdout_out, exit_val == 0 ? "true" : "false");
    if (rest_fields.len > 0) buf_put(stdout_out, rest_fields.data, rest_fields.len);
    buf_puts(stdout_out, "}\n");
  }

  if (closed_session && slots[match].is_close && exit_val == 0) *closed_session = true;
  free(slots[match].caller_id_json);
  slots[match].caller_id_json = NULL;
  slots[match].is_close = false;
  slots[match].active = false;
  (*in_flight)--;
  buf_free(&rest_fields);
  return stdout_out->oom ? -1 : 1;
}
