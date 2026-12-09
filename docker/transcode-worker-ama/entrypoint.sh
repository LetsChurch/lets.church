#!/usr/bin/env bash
# Entrypoint for the transcode-worker-ama image.
#
# ffmpeg's h264_ama path asks the XRM daemon (xrmd, 127.0.0.1:9763) for
# encoder/decoder/scaler resources on "device 0" before it opens the card.
# Inside the pod the device plugin maps the pod's own transcoder to
# /dev/ama_transcoder0, but a host-wide xrmd (reached through hostNetwork)
# reads "device 0" as the host's ama_transcoder0. So every pod's sessions
# were charged to that one transcoder, and XRM refused work ("Insufficient
# resources available for allocation") once all pods together filled it,
# while the other three transcoders sat unaccounted.
#
# With AMA_LOCAL_XRMD=1 this script runs a pod-local xrmd instead. It runs
# in the pod's own network namespace (the pod must NOT use hostNetwork) and
# sees only the pod's transcoder, so its device 0 is the right one. Unset,
# the image behaves as before and uses whatever xrmd 127.0.0.1:9763 reaches.
set -euo pipefail

AMA_DIR=/opt/amd/ama/ma35
XRM_PORT=9763

xrm_listening() {
  (exec 3<>"/dev/tcp/127.0.0.1/${XRM_PORT}") 2>/dev/null
}

if [ "${AMA_LOCAL_XRMD:-0}" = "1" ]; then
  # A daemon already answering means we share the host's network namespace
  # (hostNetwork: true), which is the setup this mode replaces. Starting a
  # second xrmd there would fail to bind, and using the host's would bring
  # back the shared device-0 accounting, so stop rather than guess.
  if xrm_listening; then
    echo "AMA_LOCAL_XRMD=1 but an XRM daemon already listens on 127.0.0.1:${XRM_PORT};" >&2
    echo "the pod must not use hostNetwork in this mode." >&2
    exit 1
  fi

  echo "Starting pod-local xrmd"
  LD_LIBRARY_PATH="${AMA_DIR}/lib${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}" \
    "${AMA_DIR}/bin/xrmd" &
  XRMD_PID=$!

  for _ in $(seq 1 30); do
    xrm_listening && break
    if ! kill -0 "$XRMD_PID" 2>/dev/null; then
      echo "xrmd exited during startup" >&2
      exit 1
    fi
    sleep 0.5
  done
  if ! xrm_listening; then
    echo "xrmd did not start listening on 127.0.0.1:${XRM_PORT}" >&2
    exit 1
  fi

  # The host's xrmd unit does the same: load the MA35 scaler, decoder,
  # encoder and ML plugins, without which every allocation fails.
  "${AMA_DIR}/bin/xrmadm" "${AMA_DIR}/scripts/load_xrm_plugins_cmd.json"
  "${AMA_DIR}/bin/xrmadm" "${AMA_DIR}/scripts/list_cmd.json" || true

  # If xrmd dies, every later encode would fail its XRM allocation. Take the
  # container down instead, so Kubernetes restarts it with a fresh daemon.
  # (Poll rather than `wait`: a subshell can't wait on its parent's child.)
  (
    while kill -0 "$XRMD_PID" 2>/dev/null; do sleep 5; done
    echo "xrmd exited; stopping the worker so the pod restarts" >&2
    kill -TERM 1
  ) &
fi

exec "$@"
