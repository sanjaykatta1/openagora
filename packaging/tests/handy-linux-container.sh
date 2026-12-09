#!/usr/bin/env bash
# Container entry point. Source is mounted read-only; no host home or
# credentials, except a GITHUB_TOKEN passed in for the engine's release lookup
# (CI passes its read-only job token; unset, the lookup goes without one).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# Ubuntu's mirrors can drop a package the index still lists while they
# sync; on a failed fetch, refresh the index and try once more.
install_packages() {
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    ca-certificates curl python3 xvfb xauth xdotool x11-apps dbus-x11 \
    libgtk-layer-shell0 libegl1 libgl1 libgles2 libasound2t64 libnss3 libgbm1 \
    libgtk-3-0t64 libayatana-appindicator3-1
}
install_packages || { sleep 20; install_packages; }
useradd -m smoke
mkdir -p /evidence
chown smoke:smoke /evidence
runuser -u smoke -- env OPENAGORA_BIN="${OPENAGORA_BIN:-/src/engine/target/debug/openagora}" \
  OPENAGORA_SMOKE_OUTPUT=/evidence \
  xvfb-run -a dbus-run-session bash /src/packaging/tests/handy-linux.sh
