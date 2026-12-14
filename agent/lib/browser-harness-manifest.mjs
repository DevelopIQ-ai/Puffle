import { createHash } from "node:crypto";

export const BROWSER_HARNESS_VERSION = "0.1.10";
export const BROWSER_HARNESS_PROVISION_KEY =
  "browser-harness-v0.1.10-02006379820a46a1407ea2d246eb618484ff22e703fc53b1475b4c0adff69fa7";
export const BROWSER_HARNESS_INSTALL_ROOT = "/opt/puffle/browser-harness";
export const BROWSER_HARNESS_ASSET_NAMES = Object.freeze([
  "install_browser_harness.sh",
  "pyproject.toml",
  "uv.lock",
  "agent_helpers.py"
]);
export const BROWSER_HARNESS_PROVISION_ENVIRONMENT = Object.freeze({
  ANONYMIZED_TELEMETRY: "0",
  BH_AGENT_WORKSPACE: "/var/lib/puffle/browser-harness/agent-workspace",
  BH_HOME: "/var/lib/puffle/browser-harness/state",
  BH_RECORD: "0",
  BH_RUNTIME_DIR: "/run/puffle/browser-harness",
  BH_TELEMETRY: "0",
  BH_TMP_DIR: "/tmp/puffle-browser-harness",
  // The reviewed version is pinned; update banners corrupt machine-readable output.
  BH_UPDATE_CHECK: "0",
  BU_CDP_URL: "http://127.0.0.1:9333",
  BU_NAME: "puffle-session",
  DO_NOT_TRACK: "1"
});
export const BROWSER_CHROME_BINARY = "google-chrome";
export const BROWSER_CHROME_PROCESS = "/opt/google/chrome/chrome";
// A versioned package from Google's apt pool, never the `_current` alias, whose
// bytes change with every release and so fail the pinned digest. Take both from
// https://dl.google.com/linux/chrome/deb/dists/stable/main/binary-amd64/Packages
// (Filename and SHA256) when moving to a newer Chrome; Google drops old
// versions from the pool eventually, which fails the build loudly.
export const BROWSER_CHROME_DEB_URL =
  "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_156.0.8078.79-1_amd64.deb";
export const BROWSER_CHROME_DEB_SHA256 = "be1a1e161419f5c8272432f6860912550d8e29985e925913fa800493a0d0c955";
export const BROWSER_CHROME_DEB_PATH = "/tmp/google-chrome.deb";
export const BROWSER_CHROME_CDP_PORT = 9333;
export const BROWSER_CHROME_PROFILE = "/var/lib/puffle/browser-profile";
/**
 * What the runtime needs beside chrome to put a window on the desktop and take
 * it down again: wmctrl closes the window so the profile is flushed, and
 * x11-utils reads the window tree to know the window is drawn. They are baked
 * into the image, because installing them on a person's first look at the
 * screen is a package index download in front of the desktop.
 */
export const BROWSER_DESKTOP_PACKAGES = Object.freeze(["wmctrl", "x11-utils"]);
/**
 * What a chat computer carries beside the browser, installed onto the official
 * Debian 13 Python image, which brings Python and little else.
 *
 * That image is the seed because a linux vm made from an image keeps no setuid
 * bit, so its sudo cannot work and only an image whose user is root can be
 * provisioned at all; the machine's commands then run as root, which is what
 * the container computers' passwordless sudo already allowed. sudo is still
 * installed, with its setuid bit set by the package, so a command written with
 * sudo keeps working.
 *
 * The desktop is the set Daytona names for VNC on a custom image (an X server,
 * xfce, a VNC bridge and the X libraries its computer-use process loads), with
 * ffmpeg for screen recordings. Docker is here because a coding chat needs a
 * database or a service to test against, and installing it by hand cost every
 * such chat a minute. The build tools let npm and pip compile a native module.
 * Everything else a project needs it installs itself, which is why the full
 * image's machine learning stack and second browser are gone: they filled 16 of
 * a machine's 19 GiB before a chat wrote a byte.
 */
export const COMPUTER_SYSTEM_PACKAGES = Object.freeze([
  // the shell every command and installer here assumes
  "sudo", "curl", "wget", "git", "gnupg", "ca-certificates", "openssh-client", "openssl", "jq",
  "zip", "unzip", "xz-utils", "file", "less", "procps", "iproute2", "iputils-ping", "bind9-dnsutils",
  "ripgrep",
  // /usr/bin/time reports a command's peak memory; bc does a script's decimal arithmetic
  "time", "bc",
  // the desktop Daytona's computer use and VNC start
  "xvfb", "xfce4", "xfce4-terminal", "x11vnc", "novnc", "dbus-x11", "at-spi2-core",
  "libx11-6", "libxrandr2", "libxext6", "libxrender1", "libxfixes3", "libxss1", "libxtst6", "libxi6",
  "libxcb1", "libxcb-shm0", "libxcb-shape0", "libxcb-xfixes0",
  "fonts-liberation", "fonts-noto-color-emoji", "ffmpeg",
  // containers for databases and services a project tests against
  // Debian 13 ships the docker command apart from the daemon, as a recommendation
  "docker.io", "docker-cli", "docker-buildx", "docker-compose",
  // building native dependencies
  "build-essential", "pkg-config"
]);
/**
 * Raised file-watch limits, written to /etc/sysctl.d so systemd applies them on
 * every boot. Debian's defaults (16384 queued events, 128 instances) overflow a
 * dev server's reloader on an ordinary project: Django's logged "Inotify queue
 * overflowed", spun a core and stopped seeing new files.
 */
export const COMPUTER_INOTIFY_LIMITS = Object.freeze({
  "fs.inotify.max_queued_events": 1048576,
  "fs.inotify.max_user_watches": 524288,
  "fs.inotify.max_user_instances": 1024
});
export const COMPUTER_INOTIFY_SYSCTL_PATH = "/etc/sysctl.d/60-puffle-inotify.conf";
/**
 * Node for projects and their tooling, from nodejs.org rather than Debian,
 * whose packaged Node is past its support. The 24 line is long-term support;
 * take the version and the linux-x64 tarball's digest from
 * https://nodejs.org/dist/<version>/SHASUMS256.txt when moving to a newer one.
 */
export const COMPUTER_NODE_VERSION = "24.22.2";
export const COMPUTER_NODE_TARBALL_URL =
  `https://nodejs.org/dist/v${COMPUTER_NODE_VERSION}/node-v${COMPUTER_NODE_VERSION}-linux-x64.tar.xz`;
export const COMPUTER_NODE_TARBALL_SHA256 = "48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75";
export const COMPUTER_NODE_TARBALL_PATH = "/tmp/node.tar.xz";
export const BROWSER_CHROME_FLAGS =
  "--no-sandbox --no-first-run --no-default-browser-check --disable-dev-shm-usage" +
  " --hide-crash-restore-bubble --start-maximized" +
  ` --remote-debugging-address=127.0.0.1 --remote-debugging-port=${BROWSER_CHROME_CDP_PORT}` +
  ` --user-data-dir=${BROWSER_CHROME_PROFILE}`;

/** Wraps a command so it runs as root on a container-class computer, where the shell is an unprivileged user with sudo. */
export function rootCommand(command) {
  const quoted = `'${command.replaceAll("'", `'\\''`)}'`;
  return `if [ "$(id -u)" = 0 ]; then sh -c ${quoted}; else sudo -n sh -c ${quoted}; fi`;
}

/** Creates directories owned by the computer's own user, since only root can write under /opt, /var/lib and /run. */
export function ownedDirectoryCommand(...paths) {
  const targets = paths.join(" ");
  return rootCommand(`mkdir -p ${targets} && chown -R "\${SUDO_UID:-0}:\${SUDO_GID:-0}" ${targets}`);
}

export function browserHarnessProvisionKey(contents) {
  const digest = contents.reduce((hash, content) => hash.update(content), createHash("sha256")).digest("hex");
  return `browser-harness-v${BROWSER_HARNESS_VERSION}-${digest}`;
}
