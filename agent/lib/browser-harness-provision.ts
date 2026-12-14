import { readFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserScriptSyntaxError, browserPythonSyntaxCheck } from "./browser-script-syntax.ts";

import {
  BROWSER_HARNESS_INSTALL_ROOT as INSTALL_ROOT,
  BROWSER_HARNESS_PROVISION_KEY,
  BROWSER_HARNESS_PROVISION_ENVIRONMENT as HARNESS_ENV,
  BROWSER_HARNESS_VERSION,
  browserHarnessProvisionKey,
  ownedDirectoryCommand
} from "./browser-harness-manifest.mjs";

export {
  BROWSER_CHROME_DEB_SHA256,
  BROWSER_HARNESS_PROVISION_KEY,
  BROWSER_HARNESS_VERSION
} from "./browser-harness-manifest.mjs";
export const BROWSER_HARNESS_CDP_URL = "http://127.0.0.1:9333";
const INSTALLER_PATH = `${INSTALL_ROOT}/install_browser_harness.sh`;
const MARKER_PATH = `${INSTALL_ROOT}/.puffle-provision-key`;
const HARNESS_PATH = `${INSTALL_ROOT}/.venv/bin/browser-harness`;
const PROVISION_TIMEOUT_SECONDS = 300;
const HEALTH_TIMEOUT_SECONDS = 45;

interface ExecuteResult {
  readonly exitCode: number;
  readonly result?: string;
  readonly artifacts?: { readonly stdout?: string; readonly stderr?: string };
}

export interface BrowserHarnessProvisionComputer {
  openPort?(port: number, ttlSeconds: number): Promise<{ url: string; close(): Promise<void> }>;
  readonly shell: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number
    ): Promise<ExecuteResult>;
  };
  readonly files: {
    uploadFile(content: Buffer, remotePath: string, timeout?: number): Promise<void>;
  };
}

interface BrowserHarnessProvisionAssets {
  readonly installer: Buffer;
  readonly project: Buffer;
  readonly lock: Buffer;
  readonly helpers: Buffer;
}

export interface BrowserHarnessHealth {
  readonly version: string;
  readonly provisionKey: string;
  readonly reused: boolean;
  readonly report: Record<string, unknown>;
}

function commandOutput(result: ExecuteResult): string {
  return result.result ?? result.artifacts?.stdout ?? "";
}

function sourceAssetBase(root: string): URL {
  return pathToFileURL(`${resolve(root, "agent/skills/browser_harness/assets")}${sep}`);
}

async function loadAssetsFrom(base: URL): Promise<BrowserHarnessProvisionAssets> {
  const [installer, project, lock, helpers] = await Promise.all([
    readFile(new URL("install_browser_harness.sh", base)),
    readFile(new URL("pyproject.toml", base)),
    readFile(new URL("uv.lock", base)),
    readFile(new URL("agent_helpers.py", base))
  ]);
  return { installer, project, lock, helpers };
}

async function loadAssets(): Promise<BrowserHarnessProvisionAssets> {
  const bases = [];
  let moduleDir = pathToFileURL(`${dirname(fileURLToPath(import.meta.url))}${sep}`);
  // Bundlers chunk this module at varying depths (e.g. _libs/); the copy step
  // writes harness/ beside the function entry, so walk up toward the bundle
  // root until the candidates run out.
  for (let depth = 0; depth < 5; depth += 1) {
    bases.push(new URL("harness/", moduleDir));
    moduleDir = new URL("../", moduleDir);
  }
  bases.push(
    ...(process.env.INIT_CWD === undefined ? [] : [sourceAssetBase(process.env.INIT_CWD)]),
    sourceAssetBase(process.cwd()),
    sourceAssetBase(resolve(process.cwd(), ".."))
  );
  let missing: unknown;
  for (const base of new Map(bases.map(candidate => [candidate.href, candidate])).values()) {
    try {
      return await loadAssetsFrom(base);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing = error;
    }
  }
  throw missing;
}

let loadedAssets: Promise<BrowserHarnessProvisionAssets> | undefined;
function provisionAssets(): Promise<BrowserHarnessProvisionAssets> {
  loadedAssets ??= loadAssets().catch(error => {
    loadedAssets = undefined;
    throw error;
  });
  return loadedAssets;
}

async function readProvisionMarker(computer: BrowserHarnessProvisionComputer, script?: string): Promise<string> {
  if (script !== undefined) {
    const source = Buffer.from(browserPythonSyntaxCheck(MARKER_PATH)).toString("base64");
    const checked = await computer.shell.executeCommand(`printf %s ${source} | base64 -d | ${INSTALL_ROOT}/.venv/bin/python`, undefined,
      { PUFFLE_BROWSER_SCRIPT_SOURCE_B64: Buffer.from(script).toString("base64") }, 10);
    let report: { marker?: unknown; syntaxError?: unknown } | null = null;
    if (checked.exitCode === 0) {
      try { report = JSON.parse(commandOutput(checked)); } catch { /* The normal preflight remains authoritative. */ }
    }
    if (typeof report?.syntaxError === "string" && report.syntaxError) throw new BrowserScriptSyntaxError(report.syntaxError);
    if (typeof report?.marker === "string" && report.syntaxError === null) return report.marker;
    // An unavailable early compiler cannot reject source. The existing
    // daemon preflight still compiles it before dispatching any website work.
  }
  const result = await computer.shell.executeCommand(
    `if [ -f ${MARKER_PATH} ]; then cat ${MARKER_PATH}; fi`,
    undefined,
    undefined,
    10
  );
  if (result.exitCode !== 0) return "";
  return commandOutput(result).trim();
}

async function install(
  computer: BrowserHarnessProvisionComputer,
  assets: BrowserHarnessProvisionAssets,
  key: string
): Promise<void> {
  const prepared = await computer.shell.executeCommand(
    ownedDirectoryCommand(
      INSTALL_ROOT,
      "/opt/puffle/bin",
      HARNESS_ENV.BH_HOME,
      HARNESS_ENV.BH_AGENT_WORKSPACE,
      HARNESS_ENV.BH_RUNTIME_DIR
    ),
    undefined,
    undefined,
    // Ownership preparation walks the retained venv, so it needs the install budget.
    PROVISION_TIMEOUT_SECONDS
  );
  if (prepared.exitCode !== 0) throw new Error("Browser Harness installation directory could not be prepared.");
  await Promise.all([
    computer.files.uploadFile(assets.installer, INSTALLER_PATH),
    computer.files.uploadFile(assets.project, `${INSTALL_ROOT}/pyproject.toml`),
    computer.files.uploadFile(assets.lock, `${INSTALL_ROOT}/uv.lock`),
    computer.files.uploadFile(assets.helpers, `${INSTALL_ROOT}/agent_helpers.py`)
  ]);
  const result = await computer.shell.executeCommand(
    `chmod 700 ${INSTALLER_PATH} && ${INSTALLER_PATH}`,
    undefined,
    { ...HARNESS_ENV, PUFFLE_BROWSER_HARNESS_PROVISION_KEY: key },
    PROVISION_TIMEOUT_SECONDS
  );
  if (result.exitCode !== 0) {
    throw new Error(`Browser Harness installation failed with exit code ${String(result.exitCode)}.`);
  }
}

async function healthCheck(
  computer: BrowserHarnessProvisionComputer,
  environment: Record<string, string>,
  prepareScript?: string
): Promise<Record<string, unknown>> {
  // The stock doctor's one-second IPC probe can reject a healthy remote relay.
  // These observations use the reviewed helper deadlines and never act on a page.
  const source = [
    "import json",
    "from importlib.metadata import version",
    'cdp("Target.getTargets")',
    ...(prepareScript === undefined ? [] : [prepareScript]),
    "page_info()",
    'print(json.dumps({"version": version("browser-harness"), "healthy": True, "daemon": {"alive": True, "browser_ready": True}}))'
  ].join("\n");
  const result = await computer.shell.executeCommand(
    `printf %s ${Buffer.from(source).toString("base64")} | base64 -d | ${HARNESS_PATH}`,
    undefined,
    { ...environment },
    HEALTH_TIMEOUT_SECONDS
  );
  if (result.exitCode !== 0) {
    throw new Error(`Browser Harness health check failed with exit code ${String(result.exitCode)}.`);
  }
  let report: unknown;
  try {
    report = JSON.parse(commandOutput(result));
  } catch {
    throw new Error("Browser Harness health check returned malformed JSON.");
  }
  if (typeof report !== "object" || report === null || Array.isArray(report)) {
    throw new Error("Browser Harness health check returned an invalid report.");
  }
  const version = (report as { version?: unknown }).version;
  if (version !== BROWSER_HARNESS_VERSION) {
    throw new Error(`Browser Harness health check reported version ${String(version)}.`);
  }
  return report as Record<string, unknown>;
}

export interface BrowserHarnessProvisionOptions {
  /** Daemon environment; defaults to the VM-local Chrome endpoint. */
  readonly environment?: Record<string, string>;
  /** Respawn the daemon so it binds the environment's endpoint. */
  readonly reloadDaemon?: boolean;
  /** Runtime-owned, repeatable setup on the scoped connection before page inspection. No website actions. */
  readonly prepareScript?: string;
}

async function reloadDaemon(
  computer: BrowserHarnessProvisionComputer,
  environment: Record<string, string>
): Promise<void> {
  const result = await computer.shell.executeCommand(
    `${HARNESS_PATH} --reload`,
    undefined,
    { ...environment },
    HEALTH_TIMEOUT_SECONDS
  );
  if (result.exitCode !== 0) {
    throw new Error(`Browser Harness daemon reload failed with exit code ${String(result.exitCode)}.`);
  }
}

/** Installs the reviewed Python environment without launching a browser daemon. */
export async function ensureBrowserHarnessInstalled(computer: BrowserHarnessProvisionComputer, script?: string): Promise<void> {
  if ((await readProvisionMarker(computer, script)) === BROWSER_HARNESS_PROVISION_KEY) return;
  const assets = await provisionAssets();
  if (browserHarnessProvisionKey([assets.installer, assets.project, assets.lock, assets.helpers]) !== BROWSER_HARNESS_PROVISION_KEY) {
    throw new Error("Browser Harness repair assets do not match the reviewed provision key.");
  }
  await install(computer, assets, BROWSER_HARNESS_PROVISION_KEY);
}

/** Ensures the exact attached VM has the reviewed Harness build and a live connection to the bound browser. */
export async function ensureBrowserHarness(
  computer: BrowserHarnessProvisionComputer,
  options: BrowserHarnessProvisionOptions = {}
): Promise<BrowserHarnessHealth> {
  const environment = options.environment ?? { ...HARNESS_ENV };
  const reused = (await readProvisionMarker(computer)) === BROWSER_HARNESS_PROVISION_KEY;
  let healthError: unknown;
  if (reused) {
    try {
      if (options.reloadDaemon === true) await reloadDaemon(computer, environment);
      const report = await healthCheck(computer, environment, options.prepareScript);
      return {
        version: BROWSER_HARNESS_VERSION,
        provisionKey: BROWSER_HARNESS_PROVISION_KEY,
        reused: true,
        report
      };
    } catch (error) {
      // A matching marker does not prove the retained process state is healthy.
      healthError = error;
    }
    if (options.reloadDaemon !== true) {
      try {
        // Restart only the controller, keeping Chrome, its owned tabs and any
        // in-flight website action intact. Never replay the interrupted script.
        await reloadDaemon(computer, environment);
        const report = await healthCheck(computer, environment, options.prepareScript);
        return { version: BROWSER_HARNESS_VERSION, provisionKey: BROWSER_HARNESS_PROVISION_KEY, reused: true, report };
      } catch (error) {
        healthError = error;
      }
    }
  }
  try {
    const assets = await provisionAssets();
    const assetKey = browserHarnessProvisionKey([assets.installer, assets.project, assets.lock, assets.helpers]);
    if (assetKey !== BROWSER_HARNESS_PROVISION_KEY) {
      throw new Error("Browser Harness repair assets do not match the reviewed provision key.");
    }
    await install(computer, assets, BROWSER_HARNESS_PROVISION_KEY);
    const report = await healthCheck(computer, environment, options.prepareScript);
    return { version: BROWSER_HARNESS_VERSION, provisionKey: BROWSER_HARNESS_PROVISION_KEY, reused: false, report };
  } catch (error) {
    /* The repair is the last resort, so its own failure is what the caller can
       act on; the health failure that sent it here rides along as context. */
    throw healthError instanceof Error && error instanceof Error
      ? new Error(`${error.message} (the harness was already unhealthy: ${healthError.message})`)
      : error;
  }
}

export const browserHarnessEnvironment = (): Record<string, string> => ({
  ...HARNESS_ENV,
  BH_DOMAIN_SKILLS: "0",
  BH_OPEN_LIVE_URL: "0",
  BH_REQUIRE_EXISTING_DAEMON: "1"
});
