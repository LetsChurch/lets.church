#!/usr/bin/env bash
# Entrypoint for the transcode-worker-ama image.
#
# Before ffmpeg's h264_ama path opens the card, the AMA SDK asks the host's
# XRM daemon (xrmd, reached through hostNetwork) to allocate resources on the
# device it was given with -hwaccel_device /dev/ama_transcoderN. xrmd numbers
# the host's transcoders the same way (device_N is ama_transcoderN), so a pod
# must ask for its real N. If every pod asks for 0, xrmd charges all pods'
# sessions to ama_transcoder0 and refuses work ("Insufficient resources
# available for allocation") once they fill it, while the other transcoders,
# which are doing the actual work, look idle.
#
# With TRANSCODE_HW_ACCEL=ama:auto this script finds the one
# /dev/ama_transcoderN the device plugin put in the pod and runs the worker
# with TRANSCODE_HW_ACCEL=ama:N. Any other value is passed through unchanged.
set -euo pipefail

if [ "${TRANSCODE_HW_ACCEL:-}" = "ama:auto" ]; then
  shopt -s nullglob
  devices=(/dev/ama_transcoder[0-9]*)
  shopt -u nullglob
  if [ "${#devices[@]}" -ne 1 ]; then
    echo "TRANSCODE_HW_ACCEL=ama:auto needs exactly one /dev/ama_transcoderN in the pod;" >&2
    echo "found ${#devices[@]}: ${devices[*]:-none}" >&2
    exit 1
  fi
  index="${devices[0]#/dev/ama_transcoder}"
  export TRANSCODE_HW_ACCEL="ama:${index}"
  echo "Using AMA transcoder ${devices[0]} (TRANSCODE_HW_ACCEL=${TRANSCODE_HW_ACCEL})"
fi

exec "$@"
