#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_node_bin() {
  if [[ -n "${NODE_BIN:-}" && -x "${NODE_BIN:-}" ]]; then
    echo "$NODE_BIN"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  local nvm_node
  nvm_node="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  if [[ -n "$nvm_node" && -x "$nvm_node" ]]; then
    echo "$nvm_node"
    return 0
  fi
  echo "Error: node binary not found. Set NODE_BIN or add node to PATH." >&2
  return 1
}

PID_FILE="$DIR/.bridge.pid"
LOG_FILE="$DIR/bridge.log"

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid=$(cat "$PID_FILE" 2>/dev/null || true)
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

cmd_start() {
  if is_running; then
    echo "wechat-group-bridge is already running (pid $(cat "$PID_FILE"))."
    return 0
  fi
  local node_bin
  node_bin="$(resolve_node_bin)"
  rm -f "$PID_FILE"
  nohup "$node_bin" "$DIR/bridge.mjs" >> "$LOG_FILE" 2>&1 </dev/null &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  sleep 2
  if kill -0 "$pid" 2>/dev/null; then
    echo "wechat-group-bridge started (pid $pid)."
  else
    echo "wechat-group-bridge failed to stay up. Recent logs:" >&2
    tail -n 20 "$LOG_FILE" >&2 || true
    rm -f "$PID_FILE"
    return 1
  fi
}

cmd_stop() {
  if ! is_running; then
    rm -f "$PID_FILE"
    echo "wechat-group-bridge is not running."
    return 0
  fi
  local pid
  pid=$(cat "$PID_FILE")
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 10); do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 0.5
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "wechat-group-bridge stopped."
}

cmd_status() {
  if is_running; then
    echo "wechat-group-bridge is running (pid $(cat "$PID_FILE"))."
  else
    echo "wechat-group-bridge is stopped."
  fi
  if [[ -f "$LOG_FILE" ]]; then
    echo "--- recent logs ---"
    tail -n 10 "$LOG_FILE"
  fi
}

cmd_logs() {
  if [[ -f "$LOG_FILE" ]]; then
    tail -n 40 "$LOG_FILE"
  else
    echo "No log file yet: $LOG_FILE"
  fi
}

case "${1:-status}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart)
    cmd_stop
    cmd_start
    ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs}" >&2
    exit 1
    ;;
esac
