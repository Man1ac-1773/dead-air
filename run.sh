#!/usr/bin/env bash
# Linux launcher: sets the webcam to a steady ~30 fps, then builds and starts Dead Air.
set -euo pipefail
cd "$(dirname "$0")"
# Some laptop cameras drop to ~19 fps with dynamic framerate on; the SDK wants ~30.
v4l2-ctl -d /dev/video0 -c auto_exposure=3 -c exposure_dynamic_framerate=0 2>/dev/null || true
env -u ELECTRON_RUN_AS_NODE npm start
