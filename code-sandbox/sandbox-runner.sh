#!/bin/bash

LANGUAGE="${1:-}"
CODE_FILE="${2:-}"
INPUT_FILE="${3:-}"
TIME_LIMIT="${4:-5}"
MODE="${5:-single}"

PROGRAM_PATH="/submission/program"
JAVA_CLASS_DIR="/submission"
BATCH_DIR=""

cleanup() {
  rm -f "$PROGRAM_PATH" /submission/compile_error.txt /submission/Main.class
  if [ -n "${BATCH_DIR:-}" ] && [ -d "$BATCH_DIR" ]; then
    rm -rf "$BATCH_DIR"
  fi
}

trap cleanup EXIT

ulimit -t $((TIME_LIMIT * 3))
# ulimit -v 262144

emit_error_json() {
  python3 - "$1" <<'PY'
import json, sys
print(json.dumps({"error": sys.argv[1]}))
PY
}

emit_outputs_json() {
  python3 - "$1" "$2" <<'PY'
import json, os, sys

out_dir = sys.argv[1]
count = int(sys.argv[2])
outputs = []

for i in range(1, count + 1):
    out_path = os.path.join(out_dir, f"case_{i}.out")
    if os.path.exists(out_path):
        with open(out_path, "r", encoding="utf-8", errors="replace") as f:
            outputs.append(f.read())
    else:
        outputs.append("")

print(json.dumps({"outputs": outputs}))
PY
}

prepare_batch_inputs() {
  BATCH_DIR="$(mktemp -d /submission/batch.XXXXXX)"

  python3 - "$INPUT_FILE" "$BATCH_DIR" <<'PY'
import json
import os
import sys

tests_path = sys.argv[1]
out_dir = sys.argv[2]

with open(tests_path, "r", encoding="utf-8") as f:
    payload = json.load(f)

tests = payload.get("tests", [])

for idx, tc in enumerate(tests, 1):
    inp = tc.get("input", "")
    with open(os.path.join(out_dir, f"case_{idx}.in"), "w", encoding="utf-8") as w:
        w.write("" if inp is None else str(inp))

with open(os.path.join(out_dir, "count.txt"), "w", encoding="utf-8") as w:
    w.write(str(len(tests)))
PY
}

compile_once() {
  case "$LANGUAGE" in
    c)
      gcc "$CODE_FILE" -o "$PROGRAM_PATH" 2> /submission/compile_error.txt
      return $?
      ;;
    cpp)
      g++ "$CODE_FILE" -o "$PROGRAM_PATH" 2> /submission/compile_error.txt
      return $?
      ;;
    go)
      go build -o "$PROGRAM_PATH" "$CODE_FILE" 2> /submission/compile_error.txt
      return $?
      ;;
    java)
      cd /submission || return 1

      if [ -f "main.java" ] && [ ! -f "Main.java" ]; then
        mv main.java Main.java
      fi

      javac Main.java 2> compile_error.txt
      return $?
      ;;
    *)
      return 0
      ;;
  esac
}

run_one_case() {
  local input_file="$1"
  local stdout_file="$2"
  local stderr_file="$3"

  case "$LANGUAGE" in
    python)
      timeout "${TIME_LIMIT}s" python3 "$CODE_FILE" < "$input_file" > "$stdout_file" 2> "$stderr_file"
      return $?
      ;;
    javascript)
      timeout "${TIME_LIMIT}s" node "$CODE_FILE" < "$input_file" > "$stdout_file" 2> "$stderr_file"
      return $?
      ;;
    c)
      timeout "${TIME_LIMIT}s" "$PROGRAM_PATH" < "$input_file" > "$stdout_file" 2> "$stderr_file"
      return $?
      ;;
    cpp)
      timeout "${TIME_LIMIT}s" "$PROGRAM_PATH" < "$input_file" > "$stdout_file" 2> "$stderr_file"
      return $?
      ;;
    java)
      (cd /submission && timeout "${TIME_LIMIT}s" java Main < "$input_file" > "$stdout_file" 2> "$stderr_file")
      return $?
      ;;
    go)
      timeout "${TIME_LIMIT}s" "$PROGRAM_PATH" < "$input_file" > "$stdout_file" 2> "$stderr_file"
      return $?
      ;;
    sql)
      local sql_tmp
      sql_tmp="$(mktemp /tmp/sql.XXXXXX)"
      cat "$input_file" "$CODE_FILE" > "$sql_tmp"
      timeout "${TIME_LIMIT}s" sqlite3 -csv "" < "$sql_tmp" > "$stdout_file" 2> "$stderr_file"
      local status=$?
      rm -f "$sql_tmp"
      return $status
      ;;
    *)
      echo "Unsupported language" > "$stderr_file"
      return 1
      ;;
  esac
}

single_mode() {
  case "$LANGUAGE" in
    c|cpp|go|java)
      if ! compile_once; then
        if [ -f /submission/compile_error.txt ]; then
          cat /submission/compile_error.txt
        else
          echo "Compilation failed"
        fi
        exit 1
      fi
      ;;
  esac

  local out_file err_file
  out_file="$(mktemp /tmp/out.XXXXXX)"
  err_file="$(mktemp /tmp/err.XXXXXX)"

  if ! run_one_case "$INPUT_FILE" "$out_file" "$err_file"; then
    if [ -s "$err_file" ]; then
      cat "$err_file"
    elif [ -s "$out_file" ]; then
      cat "$out_file"
    else
      echo "Runtime error"
    fi
    rm -f "$out_file" "$err_file"
    exit 1
  fi

  cat "$out_file"
  rm -f "$out_file" "$err_file"
}

batch_mode() {
  case "$LANGUAGE" in
    c|cpp|go|java)
      if ! compile_once; then
        local compile_msg
        compile_msg=""
        if [ -f /submission/compile_error.txt ]; then
          compile_msg="$(cat /submission/compile_error.txt)"
        fi
        [ -z "$compile_msg" ] && compile_msg="Compilation failed"
        emit_error_json "$compile_msg"
        exit 0
      fi
      ;;
  esac

  prepare_batch_inputs

  local count
  count="$(cat "$BATCH_DIR/count.txt" 2>/dev/null || echo 0)"

  if [ "$count" -eq 0 ]; then
    emit_outputs_json "$BATCH_DIR" "$count"
    exit 0
  fi

  local i
  for i in $(seq 1 "$count"); do
    local input_file out_file err_file
    input_file="$BATCH_DIR/case_${i}.in"
    out_file="$BATCH_DIR/case_${i}.out"
    err_file="$BATCH_DIR/case_${i}.err"

    : > "$out_file"
    : > "$err_file"

    if ! run_one_case "$input_file" "$out_file" "$err_file"; then
      local msg
      msg=""
      if [ -s "$err_file" ]; then
        msg="$(cat "$err_file")"
      elif [ -s "$out_file" ]; then
        msg="$(cat "$out_file")"
      fi

      [ -z "$msg" ] && msg="Runtime error"
      emit_error_json "$msg"
      exit 0
    fi
  done

  emit_outputs_json "$BATCH_DIR" "$count"
  exit 0
}

case "$MODE" in
  --batch|batch)
    batch_mode
    ;;
  *)
    single_mode
    ;;
esac