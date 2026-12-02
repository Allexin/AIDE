#!/bin/sh
# Applies a staged AIDE AppImage update on Linux. AIDE starts this detached while
# quitting; once old AIDE processes exit, it atomically swaps $APPIMAGE (keeping
# <appimage>.old until the new version reports in, or rolling back on failure).
# See docs/self-update.md.
#
# Protocol with AIDE (src/main/updater/installer.ts, settleUpdateFolder):
#   <update>/result.json  written before this script ends, and before the old version
#                         is started again after a failure
#   <update>/started      written by the replacement launch (matching attemptId) as soon as it runs
#   <update>/helper.pid   PID of this helper while it runs

CONFIG_PATH="$1"
if [ -z "$CONFIG_PATH" ] || [ ! -f "$CONFIG_PATH" ]; then
  exit 1
fi

UPDATE_DIR=$(dirname "$CONFIG_PATH")
LOG_PATH="$UPDATE_DIR/helper.log"
STARTED_PATH="$UPDATE_DIR/started"
RESULT_PATH="$UPDATE_DIR/result.json"
HELPER_PID_PATH="$UPDATE_DIR/helper.pid"

printf '%s\n' "$$" > "$HELPER_PID_PATH" 2>/dev/null || true
trap 'rm -f "$HELPER_PID_PATH" 2>/dev/null || true' EXIT

log() {
  printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$1" >> "$LOG_PATH"
}

json_escape() {
  printf '%s' "$1" | tr '\n\r\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g'
}

write_result() {
  _wr_ok="$1"
  _wr_err=$(json_escape "$2")
  printf '{"ok":%s,"error":"%s"}\n' "$_wr_ok" "$_wr_err" > "$RESULT_PATH.tmp"
  mv -f "$RESULT_PATH.tmp" "$RESULT_PATH"
}

canonicalize_path() {
  _cp_path="$1"
  [ -n "$_cp_path" ] || { printf '%s' ""; return 0; }
  _cp_real=$(readlink -f "$_cp_path" 2>/dev/null || true)
  if [ -n "$_cp_real" ]; then
    printf '%s' "$_cp_real"
  else
    printf '%s' "$_cp_path"
  fi
}

parse_config() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$CONFIG_PATH" <<'PYEOF'
import json, shlex, sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    c = json.load(f)
def emit(k, v):
    print(f"{k}={shlex.quote(str(v))}")
emit('APPIMAGE_PATH', c.get('appImagePath', ''))
emit('STAGED_PATH', c.get('stagedAppImage', ''))
emit('ATTEMPT_ID', c.get('attemptId', ''))
emit('EXTRACT_AND_RUN', '1' if c.get('extractAndRun') else '0')
emit('EXE_NAME', c.get('exeName', ''))
emit('WORKING_DIR', c.get('workingDir', ''))
emit('EXIT_LIMIT', int(c.get('exitLimitSeconds', 120)))
emit('START_LIMIT', int(c.get('startLimitSeconds', 60)))
pids = ' '.join(str(int(p)) for p in (c.get('oldPids') or []))
emit('OLD_PIDS', pids)
args = ' '.join(shlex.quote(str(a)) for a in (c.get('args') or []) if a is not None)
emit('LAUNCH_ARGS', args)
PYEOF
    return $?
  fi

  if command -v node >/dev/null 2>&1; then
    node - "$CONFIG_PATH" <<'JSEOF'
const fs = require('fs')
const c = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
const emit = (k, v) => process.stdout.write(k + '=' + sq(v) + '\n')
emit('APPIMAGE_PATH', c.appImagePath || '')
emit('STAGED_PATH', c.stagedAppImage || '')
emit('ATTEMPT_ID', c.attemptId || '')
emit('EXTRACT_AND_RUN', c.extractAndRun ? '1' : '0')
emit('EXE_NAME', c.exeName || '')
emit('WORKING_DIR', c.workingDir || '')
emit('EXIT_LIMIT', Math.trunc(Number(c.exitLimitSeconds ?? 120)))
emit('START_LIMIT', Math.trunc(Number(c.startLimitSeconds ?? 60)))
emit('OLD_PIDS', (Array.isArray(c.oldPids) ? c.oldPids : []).map((p) => String(Math.trunc(Number(p)))).join(' '))
const args = (Array.isArray(c.args) ? c.args : []).filter((a) => a != null).map((a) => sq(a)).join(' ')
emit('LAUNCH_ARGS', args)
JSEOF
    return $?
  fi

  if command -v jq >/dev/null 2>&1; then
    jq -r '
      def emit(k; v): k + "=" + (v | tostring | @sh);
      emit("APPIMAGE_PATH"; .appImagePath // ""),
      emit("STAGED_PATH"; .stagedAppImage // ""),
      emit("ATTEMPT_ID"; .attemptId // ""),
      emit("EXTRACT_AND_RUN"; (if .extractAndRun then "1" else "0" end)),
      emit("EXE_NAME"; .exeName // ""),
      emit("WORKING_DIR"; .workingDir // ""),
      emit("EXIT_LIMIT"; .exitLimitSeconds // 120),
      emit("START_LIMIT"; .startLimitSeconds // 60),
      emit("OLD_PIDS"; ((.oldPids // []) | map(tostring) | join(" "))),
      emit("LAUNCH_ARGS"; ((.args // []) | map(select(. != null) | tostring | @sh) | join(" ")))
    ' "$CONFIG_PATH"
    return $?
  fi

  awk '
    function shq(v, sq) {
      sq = sprintf("%c", 39)
      gsub(sq, sq "\\" sq sq, v)
      return sq v sq
    }
    function skip_ws() {
      while (pos <= len && substr(s, pos, 1) ~ /[ \t\r\n]/) pos++
    }
    function read_str(out, ch) {
      if (substr(s, pos, 1) != "\"") return ""
      pos++
      out = ""
      while (pos <= len) {
        ch = substr(s, pos, 1)
        pos++
        if (ch == "\"") break
        if (ch == "\\") {
          ch = substr(s, pos, 1)
          pos++
          if (ch == "n") out = out "\n"
          else if (ch == "r") out = out "\r"
          else if (ch == "t") out = out "\t"
          else if (ch == "u") { pos += 4 }
          else out = out ch
        } else {
          out = out ch
        }
      }
      return out
    }
    function read_token(out, ch) {
      out = ""
      while (pos <= len) {
        ch = substr(s, pos, 1)
        if (ch ~ /[],} \t\r\n]/) break
        out = out ch
        pos++
      }
      return out
    }
    { s = s (NR > 1 ? "\n" : "") $0 }
    END {
      len = length(s)
      pos = 1
      cfg["appImagePath"] = ""
      cfg["stagedAppImage"] = ""
      cfg["attemptId"] = ""
      cfg["extractAndRun"] = "false"
      cfg["exeName"] = ""
      cfg["workingDir"] = ""
      cfg["exitLimitSeconds"] = "120"
      cfg["startLimitSeconds"] = "60"
      old_pids = ""
      launch_args = ""
      skip_ws()
      if (substr(s, pos, 1) != "{") exit 1
      pos++
      while (pos <= len) {
        skip_ws()
        if (substr(s, pos, 1) == "}") break
        key = read_str()
        skip_ws()
        if (substr(s, pos, 1) != ":") exit 1
        pos++
        skip_ws()
        ch = substr(s, pos, 1)
        if (ch == "\"") {
          cfg[key] = read_str()
        } else if (ch == "[") {
          pos++
          while (pos <= len) {
            skip_ws()
            ch = substr(s, pos, 1)
            if (ch == "]") { pos++; break }
            if (ch == "\"") {
              val = read_str()
              if (key == "args") launch_args = (launch_args != "" ? launch_args " " : "") shq(val)
              else if (key == "oldPids") old_pids = (old_pids != "" ? old_pids " " : "") val
            } else {
              val = read_token()
              if (key == "oldPids" && val ~ /^[0-9]+$/) old_pids = (old_pids != "" ? old_pids " " : "") val
            }
            skip_ws()
            if (substr(s, pos, 1) == ",") pos++
          }
        } else {
          cfg[key] = read_token()
        }
        skip_ws()
        if (substr(s, pos, 1) == ",") pos++
      }
      ear = (cfg["extractAndRun"] == "true") ? "1" : "0"
      print "APPIMAGE_PATH=" shq(cfg["appImagePath"])
      print "STAGED_PATH=" shq(cfg["stagedAppImage"])
      print "ATTEMPT_ID=" shq(cfg["attemptId"])
      print "EXTRACT_AND_RUN=" shq(ear)
      print "EXE_NAME=" shq(cfg["exeName"])
      print "WORKING_DIR=" shq(cfg["workingDir"])
      print "EXIT_LIMIT=" shq(cfg["exitLimitSeconds"])
      print "START_LIMIT=" shq(cfg["startLimitSeconds"])
      print "OLD_PIDS=" shq(old_pids)
      print "LAUNCH_ARGS=" shq(launch_args)
    }
  ' "$CONFIG_PATH"
}

PARSED=$(parse_config 2>>"$LOG_PATH")
if [ $? -ne 0 ] || [ -z "$PARSED" ]; then
  log "failed to parse config: $CONFIG_PATH"
  write_result false "Cannot read update configuration."
  exit 0
fi
eval "$PARSED"
case "$EXIT_LIMIT" in ''|*[!0-9]*) EXIT_LIMIT=120 ;; esac
case "$START_LIMIT" in ''|*[!0-9]*) START_LIMIT=60 ;; esac
CANONICAL_APPIMAGE=$(canonicalize_path "$APPIMAGE_PATH")

is_pid_alive() {
  _ipa_pid="$1"
  [ -n "$_ipa_pid" ] || return 1
  kill -0 "$_ipa_pid" 2>/dev/null || return 1
  if [ -r "/proc/$_ipa_pid/stat" ]; then
    _ipa_state=$(sed 's/.*) \([^ ]*\).*/\1/' "/proc/$_ipa_pid/stat" 2>/dev/null || true)
    [ "$_ipa_state" != "Z" ] || return 1
  fi
  return 0
}

find_running_pids() {
  _frp_found=""
  for _frp_p in $OLD_PIDS; do
    if is_pid_alive "$_frp_p"; then
      _frp_found="${_frp_found:+$_frp_found }$_frp_p"
    fi
  done

  if [ -n "$EXE_NAME" ] && [ -d /proc ]; then
    for _frp_dir in /proc/[0-9]*; do
      [ -d "$_frp_dir" ] || continue
      _frp_p=${_frp_dir#/proc/}
      case "$_frp_p" in
        *[!0-9]*) continue ;;
      esac
      [ "$_frp_p" = "$$" ] && continue
      case " $_frp_found " in
        *" $_frp_p "*) continue ;;
      esac
      [ -r "$_frp_dir/environ" ] || continue

      _frp_ai=""
      _frp_ad=""
      _frp_node=""
      while IFS= read -r _frp_line || [ -n "$_frp_line" ]; do
        case "$_frp_line" in
          APPIMAGE=*) _frp_ai=${_frp_line#APPIMAGE=} ;;
          APPDIR=*) _frp_ad=${_frp_line#APPDIR=} ;;
          ELECTRON_RUN_AS_NODE=*) _frp_node=${_frp_line#ELECTRON_RUN_AS_NODE=} ;;
        esac
      done <<EOF
$(tr '\0' '\n' < "$_frp_dir/environ" 2>/dev/null || true)
EOF

      [ -n "$_frp_ai" ] || continue
      [ -n "$_frp_ad" ] || continue
      [ "$_frp_node" = "1" ] && continue

      if [ "$_frp_ai" != "$APPIMAGE_PATH" ] && [ "$_frp_ai" != "$CANONICAL_APPIMAGE" ]; then
        _frp_ai_real=$(canonicalize_path "$_frp_ai")
        [ "$_frp_ai_real" = "$CANONICAL_APPIMAGE" ] || continue
      fi

      _frp_exe=$(readlink "$_frp_dir/exe" 2>/dev/null || true)
      _frp_exe=${_frp_exe% (deleted)}
      _frp_expected="${_frp_ad%/}/$EXE_NAME"
      [ "$_frp_exe" = "$_frp_expected" ] || continue

      _frp_cmd=$(tr '\0' ' ' < "$_frp_dir/cmdline" 2>/dev/null || true)
      case "$_frp_cmd" in
        *aide-mcp.cjs*) continue ;;
      esac

      if is_pid_alive "$_frp_p"; then
        _frp_found="${_frp_found:+$_frp_found }$_frp_p"
      fi
    done
  fi

  printf '%s' "$_frp_found"
}

wait_app_exit() {
  _wae_limit="$1"
  _wae_now=$(date +%s)
  _wae_deadline=$((_wae_now + _wae_limit))
  while true; do
    _wae_alive=$(find_running_pids)
    if [ -z "$_wae_alive" ]; then
      return 0
    fi
    _wae_now=$(date +%s)
    if [ "$_wae_now" -ge "$_wae_deadline" ]; then
      log "still running: $_wae_alive"
      return 1
    fi
    sleep 0.5 2>/dev/null || sleep 1
  done
}

LAUNCHED_PID=""

start_aide() {
  _sa_mode="$1"
  _sa_wd="$WORKING_DIR"
  if [ -z "$_sa_wd" ] || [ ! -d "$_sa_wd" ]; then
    _sa_wd=$(dirname "$APPIMAGE_PATH")
  fi
  (
    cd "$_sa_wd" || exit 1
    unset APPIMAGE APPDIR ARGV0 OWD ELECTRON_RUN_AS_NODE AIDE_SELF_UPDATE_ATTEMPT
    if [ "$_sa_mode" = "new" ] && [ -n "$ATTEMPT_ID" ]; then
      export AIDE_SELF_UPDATE_ATTEMPT="$ATTEMPT_ID"
    fi
    if [ -n "$LAUNCH_ARGS" ]; then
      eval "set -- $LAUNCH_ARGS"
    else
      set --
    fi
    if [ "$EXTRACT_AND_RUN" = "1" ]; then
      set -- --appimage-extract-and-run "$@"
    fi
    exec "$APPIMAGE_PATH" "$@" </dev/null >/dev/null 2>&1
  ) &
  LAUNCHED_PID=$!
}

has_valid_started() {
  [ -f "$STARTED_PATH" ] || return 1
  if [ -n "$ATTEMPT_ID" ]; then
    _hvs_val=$(tr -d '\r\n' < "$STARTED_PATH" 2>/dev/null || true)
    [ "$_hvs_val" = "$ATTEMPT_ID" ]
    return $?
  fi
  return 0
}

wait_new_version() {
  _wnv_pid="$1"
  _wnv_limit="$2"
  _wnv_now=$(date +%s)
  _wnv_deadline=$((_wnv_now + _wnv_limit))
  while true; do
    if has_valid_started; then
      return 0
    fi
    if ! is_pid_alive "$_wnv_pid"; then
      wait "$_wnv_pid" 2>/dev/null || true
      has_valid_started
      return $?
    fi
    _wnv_now=$(date +%s)
    if [ "$_wnv_now" -ge "$_wnv_deadline" ]; then
      log "the new version did not report in time; keeping it"
      return 0
    fi
    sleep 0.2 2>/dev/null || sleep 1
  done
}

BACKUP_PATH=""
TEMP_NEW="${APPIMAGE_PATH}.new.$$"
SWAPPED=0
BACKUP_CREATED=0

create_backup() {
  _cb_cand="${APPIMAGE_PATH}.old"
  if [ -e "$_cb_cand" ] || [ -L "$_cb_cand" ]; then
    _cb_cand=""
    for _cb_suffix in "" ".1" ".2" ".3" ".4" ".5" ".6" ".7" ".8" ".9"; do
      _cb_try="${APPIMAGE_PATH}.old.$$${_cb_suffix}"
      if [ ! -e "$_cb_try" ] && [ ! -L "$_cb_try" ]; then
        _cb_cand="$_cb_try"
        break
      fi
    done
  fi
  if [ -z "$_cb_cand" ]; then
    return 1
  fi
  BACKUP_PATH="$_cb_cand"
  if ! ln "$APPIMAGE_PATH" "$BACKUP_PATH" 2>/dev/null; then
    if ! cp -p "$APPIMAGE_PATH" "$BACKUP_PATH" 2>>"$LOG_PATH"; then
      rm -f "$BACKUP_PATH" 2>/dev/null || true
      BACKUP_PATH=""
      return 1
    fi
  fi
  if [ ! -f "$BACKUP_PATH" ] || [ -d "$BACKUP_PATH" ]; then
    rm -f "$BACKUP_PATH" 2>/dev/null || true
    BACKUP_PATH=""
    return 1
  fi
  BACKUP_CREATED=1
  return 0
}

restore_and_report() {
  _rar_err="$1"
  log "failed: $_rar_err"
  rm -f "$TEMP_NEW" 2>/dev/null || true
  if [ "$SWAPPED" -eq 1 ]; then
    if [ -n "$BACKUP_PATH" ] && [ -f "$BACKUP_PATH" ] && [ ! -d "$BACKUP_PATH" ]; then
      if mv -f "$BACKUP_PATH" "$APPIMAGE_PATH" 2>>"$LOG_PATH"; then
        SWAPPED=0
        BACKUP_CREATED=0
      else
        _rar_err="${_rar_err}; restoring the previous version also failed."
        log "$_rar_err"
      fi
    else
      _rar_err="${_rar_err}; backup file is missing so the previous version could not be restored."
      log "$_rar_err"
    fi
  elif [ "$BACKUP_CREATED" -eq 1 ] && [ -n "$BACKUP_PATH" ]; then
    rm -f "$BACKUP_PATH" 2>/dev/null || true
    BACKUP_CREATED=0
  fi
  write_result false "$_rar_err"
  if [ -x "$APPIMAGE_PATH" ]; then
    start_aide restore
  fi
}

log "applying update from $STAGED_PATH to $APPIMAGE_PATH"

if ! wait_app_exit "$EXIT_LIMIT"; then
  restore_and_report "AIDE was still running, so the update was not applied."
  exit 0
fi

if [ ! -f "$STAGED_PATH" ]; then
  restore_and_report "The staged AppImage could not be found."
  exit 0
fi

if [ ! -f "$APPIMAGE_PATH" ]; then
  restore_and_report "The target AppImage could not be found."
  exit 0
fi

if ! cp "$STAGED_PATH" "$TEMP_NEW" 2>>"$LOG_PATH"; then
  restore_and_report "Failed to stage the new AppImage next to the installed file."
  exit 0
fi

if ! chmod 0755 "$TEMP_NEW" 2>>"$LOG_PATH"; then
  restore_and_report "Failed to mark the new AppImage executable."
  exit 0
fi

if ! create_backup; then
  restore_and_report "Failed to back up the current AppImage."
  exit 0
fi

if ! mv -f "$TEMP_NEW" "$APPIMAGE_PATH" 2>>"$LOG_PATH"; then
  restore_and_report "Failed to replace the AppImage."
  exit 0
fi
SWAPPED=1

log "AppImage swapped; starting the new version"
start_aide new
if wait_new_version "$LAUNCHED_PID" "$START_LIMIT"; then
  if [ "$BACKUP_CREATED" -eq 1 ] && [ -n "$BACKUP_PATH" ]; then
    rm -f "$BACKUP_PATH" 2>/dev/null || true
  fi
  write_result true ""
  log "done"
else
  restore_and_report "The new version exited during startup, so the previous version was restored."
fi
