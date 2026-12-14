#!/usr/bin/env bash
set -euo pipefail

install_root=/opt/puffle/browser-harness
uv_bin=/opt/puffle/bin/uv
uv_version=0.11.20
uv_installer=/tmp/puffle-uv-install.sh
uv_installer_sha256=c8677f5b3cca8a2a89eaf4f4450c25ccaaff9ba211d33d2c147eaddad1e18bda

: "${PUFFLE_BROWSER_HARNESS_PROVISION_KEY:?missing provision key}"

mkdir -p \
  /opt/puffle/bin \
  "$install_root" \
  "${BH_HOME:?missing BH_HOME}" \
  "${BH_RUNTIME_DIR:?missing BH_RUNTIME_DIR}" \
  "${BH_TMP_DIR:?missing BH_TMP_DIR}" \
  "${BH_AGENT_WORKSPACE:?missing BH_AGENT_WORKSPACE}"
chmod 700 "$BH_HOME" "$BH_RUNTIME_DIR" "$BH_TMP_DIR" "$BH_AGENT_WORKSPACE"

installed_uv=""
if [ -x "$uv_bin" ]; then
  installed_uv="$($uv_bin --version 2>/dev/null || true)"
fi
if [ "$installed_uv" != "uv $uv_version" ]; then
  curl -LsSf "https://astral.sh/uv/$uv_version/install.sh" -o "$uv_installer"
  printf '%s  %s\n' "$uv_installer_sha256" "$uv_installer" | sha256sum --check --status
  env UV_INSTALL_DIR=/opt/puffle/bin UV_NO_MODIFY_PATH=1 sh "$uv_installer"
  rm -f "$uv_installer"
fi

"$uv_bin" sync \
  --project "$install_root" \
  --python 3.12 \
  --frozen \
  --no-dev

harness="$install_root/.venv/bin/browser-harness"
"$harness" telemetry disable >/dev/null
"$harness" recordings disable >/dev/null
"$harness" --version | grep -F "0.1.10" >/dev/null

# Puffle's helper extensions: helpers.py splices this file into the globals
# model scripts run against (browser_harness.helpers._load_agent_helpers).
cp "$install_root/agent_helpers.py" "$BH_AGENT_WORKSPACE/agent_helpers.py"
chmod 600 "$BH_AGENT_WORKSPACE/agent_helpers.py"

printf '%s\n' "$PUFFLE_BROWSER_HARNESS_PROVISION_KEY" > "$install_root/.puffle-provision-key"
