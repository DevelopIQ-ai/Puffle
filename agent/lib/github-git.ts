import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  githubAppSlug,
  githubInstallations,
  githubInstallationToken,
  githubInstallationVisibleTo,
  type GitHubInstallation
} from "./official-registrations.ts";

/**
 * Authenticated git for the chat computer. Plain `git` in bash has no GitHub
 * credential, so a private clone or any push goes through here instead.
 *
 * This is the one place a credential enters the sandbox. The runtime mints a
 * short-lived GitHub App token for one repository, writes it to a file only
 * the sandbox user can read, and runs one git command whose credential helper
 * reads that file for github.com only. The token never appears in the command
 * text, the remote URL, or git config, and the file is removed when the
 * command ends. Every output is scrubbed of the token.
 */

const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock$)(?!.*\/$)[A-Za-z0-9._/-]{1,200}$/;
const COMMAND_TIMEOUT_SECONDS = 900;
const OUTPUT_LIMIT = 4000;

export const gitOperationSchema = z.object({
  op: z.enum(["clone", "push"]).describe("clone copies the repository into path. push sends the checkout's current commit to branch."),
  repository: z.string().regex(REPOSITORY).describe("GitHub repository as owner/name."),
  path: z.string().min(1).max(1000).refine((path) => !path.startsWith("-"), "path must not start with -")
    .describe("Checkout directory in the sandbox. For clone it must not exist yet. A relative path resolves from /workspace."),
  branch: z.string().regex(BRANCH).optional()
    .describe("For clone, the branch to check out (default branch when omitted). For push, the remote branch to create or update; required.")
}).strict();

export type GitOperation = z.infer<typeof gitOperationSchema>;

export interface GitSandbox {
  resolvePath(path: string): string;
  run(options: { command: string }): PromiseLike<{ exitCode: number; stdout: string; stderr: string }>;
  writeTextFile(options: { path: string; content: string }): PromiseLike<void>;
  removePath?(options: { path: string; force?: boolean }): PromiseLike<void>;
}

export interface GitCommitIdentity {
  name: string;
  email: string;
}

/** A push already claimed for this tool call. */
export interface GitPushRecord {
  commit: string;
  state: "sending" | "sent";
  result: unknown;
}

/** Binds one approved push to its tool call, so a retry never sends again. */
export interface GitPushLedger {
  find(): Promise<GitPushRecord | null>;
  /** False when this call already holds a claim. */
  claim(push: { repository: string; branch: string; commit: string }): Promise<boolean>;
  /** A result records how a started push ended; null releases one that never started. */
  settle(result: GitOperationResult | null): Promise<void>;
}

const UNKNOWN_PUSH = "An earlier attempt of this push may already have reached GitHub, so it was not sent again. Check the branch on GitHub before asking for another push.";

function earlierPush(record: GitPushRecord): GitOperationResult {
  if (record.state === "sent" && typeof record.result === "object" && record.result !== null && typeof (record.result as { ok?: unknown }).ok === "boolean") {
    return record.result as GitOperationResult;
  }
  return { ok: false, reason: UNKNOWN_PUSH };
}

export type GitOperationResult =
  | { ok: true; op: GitOperation["op"]; repository: string; path: string; branch?: string; commit?: string; output: string }
  | { ok: false; reason: string; output?: string };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** What a push sends, read from the checkout before any credential exists. */
export interface PushSource {
  commit: string;
  /** The checkout's object directory, borrowed read-only through alternates. */
  objects: string;
  objectFormat: "sha1" | "sha256";
  /** Present when the checkout is shallow; the push repository needs the same boundary. */
  shallow: string | null;
}

/**
 * Settings for every git process that can see the token. Global and system
 * config are ignored because the sandbox user can write them, and only https
 * may run, so a planted `url.*.insteadOf` cannot route through ssh or ext and
 * run `core.sshCommand` or another command.
 */
const ISOLATED_ENVIRONMENT = "export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ASKPASS= SSH_ASKPASS=; unset GIT_DIR GIT_WORK_TREE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_SSH GIT_SSH_COMMAND GIT_PROXY_COMMAND";

/** Reads the commit to push without any credential in the sandbox. */
export function pushSourceCommand(checkout: string): string {
  const git = (args: string[]) => ["git", "-C", checkout, ...args].map(shellQuote).join(" ");
  const common = `$(${git(["rev-parse", "--path-format=absolute", "--git-common-dir"])})`;
  return [
    ISOLATED_ENVIRONMENT,
    `${git(["rev-parse", "--verify", "HEAD^{commit}"])}`,
    `common=${common} && printf '%s\\n' "$common/objects"`,
    git(["rev-parse", "--show-object-format"]),
    `if [ -f "$common/shallow" ]; then printf '%s\\n' "$common/shallow"; fi`
  ].join(" && ");
}

export function parsePushSource(stdout: string): PushSource | null {
  const [commit, objects, objectFormat, shallow, ...rest] = stdout.trim().split("\n");
  if (rest.length > 0 || commit === undefined || objects === undefined || objectFormat === undefined) return null;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit) || (objectFormat !== "sha1" && objectFormat !== "sha256")) return null;
  if (!objects.startsWith("/") || (shallow !== undefined && !shallow.startsWith("/"))) return null;
  return { commit, objects, objectFormat, shallow: shallow ?? null };
}

/** Builds the one shell command that holds the token. The token file path is not itself a secret. */
export function gitCommand(
  operation: GitOperation,
  checkout: string,
  tokenFile: string,
  identity: GitCommitIdentity | null,
  push: { source: PushSource; scratch: string } | null = null
): string {
  const helper = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$(cat ${shellQuote(tokenFile)})"; }; f`;
  const url = `https://github.com/${operation.repository}.git`;
  // An empty helper resets any inherited helper, and the replacement answers
  // for github.com only, even if a URL rewrite points somewhere else.
  const auth = [
    "-c", "credential.helper=", "-c", `credential.https://github.com.helper=${helper}`,
    "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.sslVerify=true"
  ];
  const git = (args: string[]) => ["timeout", String(COMMAND_TIMEOUT_SECONDS), "git", ...args].map(shellQuote).join(" ");
  const quoted = (args: string[]) => args.map(shellQuote).join(" ");
  let steps: string[];
  let cleanup = `rm -f ${shellQuote(tokenFile)}`;
  if (operation.op === "clone") {
    steps = [
      git([...auth, "clone", ...(operation.branch ? ["--branch", operation.branch] : []), "--", url, checkout]),
      ...(identity === null ? [] : [
        git(["-C", checkout, "config", "user.name", identity.name]),
        git(["-C", checkout, "config", "user.email", identity.email])
      ])
    ];
  } else {
    if (push === null) throw new Error("push needs its source");
    const { source, scratch } = push;
    // Push from an empty repository that borrows the checkout's objects. Git
    // never reads the checkout's config or hooks while the token exists.
    steps = [
      quoted(["git", "init", "-q", "--bare", "--template=", `--object-format=${source.objectFormat}`, scratch]),
      `printf '%s\\n' ${shellQuote(source.objects)} > ${shellQuote(`${scratch}/objects/info/alternates`)}`,
      ...(source.shallow === null ? [] : [quoted(["cp", source.shallow, `${scratch}/shallow`])]),
      git(["--git-dir", scratch, ...auth, "push", url, `${source.commit}:refs/heads/${operation.branch!}`])
    ];
    cleanup = `${cleanup}; rm -rf ${shellQuote(scratch)}`;
  }
  return [
    ISOLATED_ENVIRONMENT,
    `chmod 600 ${shellQuote(tokenFile)}`,
    `( ${steps.join(" && ")} ); status=$?`,
    cleanup,
    "exit $status"
  ].join("; ");
}

/** Removes the token from anything that leaves this module, then keeps the useful tail. */
export function scrubGitOutput(output: string, token: string): string {
  const scrubbed = token.length === 0 ? output : output.replaceAll(token, "[redacted]");
  return scrubbed.length > OUTPUT_LIMIT ? `...${scrubbed.slice(-OUTPUT_LIMIT)}` : scrubbed;
}

/** The connected installation that owns this repository's account, if the caller may use it. */
export function installationForRepository(
  installations: readonly GitHubInstallation[],
  repository: string,
  member: string | null
): GitHubInstallation | null {
  const owner = repository.split("/")[0]!.toLowerCase();
  return installations.find((installation) =>
    installation.status === "connected"
    && installation.accountLabel?.toLowerCase() === owner
    && githubInstallationVisibleTo(installation, member)) ?? null;
}

let botIdentity: Promise<GitCommitIdentity | null> | null = null;

/** Commits are authored by the GitHub App's bot account, never by a guessed personal email. */
async function githubBotIdentity(token: string): Promise<GitCommitIdentity | null> {
  botIdentity ??= (async () => {
    const login = `${githubAppSlug()}[bot]`;
    try {
      const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { id?: unknown };
      if (typeof body.id !== "number") return null;
      return { name: login, email: `${String(body.id)}+${login}@users.noreply.github.com` };
    } catch {
      return null;
    }
  })();
  const identity = await botIdentity;
  if (identity === null) botIdentity = null;
  return identity;
}

/** Mints a token for this repository only; falls back to the installation token if Connect refuses the narrower request. */
async function repositoryToken(installationId: string, repository: string): Promise<string> {
  const [owner, name] = repository.split("/") as [string, string];
  try {
    return (await githubInstallationToken(installationId, { forceRefresh: true, repository: { owner, name } })).token;
  } catch (cause) {
    console.warn("github repository-scoped token refused, using installation token", cause instanceof Error ? cause.name : "unknown");
    return (await githubInstallationToken(installationId, { forceRefresh: true })).token;
  }
}

export async function runGitOperation(
  sandbox: GitSandbox,
  operation: GitOperation,
  scope: { orgId: string; member: string | null; requiredInstallationId?: string },
  ledger: GitPushLedger | null = null
): Promise<GitOperationResult> {
  if (operation.op === "push") {
    if (operation.branch === undefined) return { ok: false, reason: "push needs branch, the remote branch to create or update." };
    if (ledger === null) return { ok: false, reason: "push is unavailable without its tool call record." };
    const earlier = await ledger.find();
    if (earlier !== null) return earlierPush(earlier);
  }
  const installations = await githubInstallations(scope.orgId);
  const installation = installationForRepository(scope.requiredInstallationId === undefined ? installations
    : installations.filter(installation => installation.installationId === scope.requiredInstallationId), operation.repository, scope.member);
  if (installation === null) {
    return {
      ok: false,
      reason: `No GitHub connection this person can use covers ${operation.repository.split("/")[0]}. `
        + "A public repository can still be cloned with git in bash. To clone a private repository or push, connect GitHub with workspace connection_connect and install the app on that account."
    };
  }
  const checkout = sandbox.resolvePath(operation.path);
  const id = randomBytes(12).toString("hex");
  let push: { source: PushSource; scratch: string } | null = null;
  if (operation.op === "push") {
    const inspected = await sandbox.run({ command: pushSourceCommand(checkout) });
    const source = inspected.exitCode === 0 ? parsePushSource(inspected.stdout) : null;
    if (source === null) {
      return { ok: false, reason: `${operation.path} is not a git checkout with a commit to push.`, output: scrubGitOutput(inspected.stderr.trim(), "") };
    }
    push = { source, scratch: `/tmp/.puffle-git-push-${id}.git` };
  }
  let token: string;
  try {
    token = await repositoryToken(installation.installationId, operation.repository);
  } catch {
    return { ok: false, reason: "GitHub did not issue a credential for this repository. Check that the GitHub app is installed on it." };
  }
  const identity = operation.op === "clone" ? await githubBotIdentity(token) : null;
  if (push !== null && ledger !== null) {
    const claimed = await ledger.claim({ repository: operation.repository, branch: operation.branch!, commit: push.source.commit });
    if (!claimed) {
      const earlier = await ledger.find();
      return earlier === null ? { ok: false, reason: UNKNOWN_PUSH } : earlierPush(earlier);
    }
  }
  // Settling never decides the answer: a record that fails to save stays
  // claimed, and a retry then reports an unknown outcome instead of resending.
  const settle = async (result: GitOperationResult | null) => {
    try {
      await ledger?.settle(result);
    } catch {
      console.error("github git push record could not be settled");
    }
  };
  const tokenFile = `/tmp/.puffle-git-${id}`;
  let dispatched = false;
  try {
    await sandbox.writeTextFile({ path: tokenFile, content: token });
    dispatched = true;
    const result = await sandbox.run({ command: gitCommand(operation, checkout, tokenFile, identity, push) });
    const output = scrubGitOutput(`${result.stdout}${result.stderr}`.trim(), token);
    if (result.exitCode !== 0) {
      const failed: GitOperationResult = { ok: false, reason: result.exitCode === 124 ? "git timed out." : `git exited with ${String(result.exitCode)}.`, output };
      // A push can reach GitHub and still exit nonzero if the reply is lost,
      // so a started push is never released. A timeout stays unknown; any
      // other exit is recorded, and a retry of this call replays it.
      if (push !== null && result.exitCode !== 124) await settle(failed);
      return failed;
    }
    const done: GitOperationResult = {
      ok: true,
      op: operation.op,
      repository: operation.repository,
      path: checkout,
      ...(operation.branch === undefined ? {} : { branch: operation.branch }),
      ...(push === null ? {} : { commit: push.source.commit }),
      output
    };
    if (push !== null) await settle(done);
    return done;
  } catch (cause) {
    if (push !== null && !dispatched) {
      await settle(null);
      return { ok: false, reason: "The computer could not start the push. Nothing was sent; try again." };
    }
    // A computer that drops mid-command leaves the outcome of a push unknown.
    return {
      ok: false,
      reason: operation.op === "push"
        ? "The computer stopped responding during the push, so it may or may not have reached GitHub. Check the branch on GitHub before pushing again."
        : `The computer could not run git: ${scrubGitOutput(cause instanceof Error ? cause.message : String(cause), token)}`
    };
  } finally {
    // The command removes the file itself; this covers a failed upload or run.
    try {
      await sandbox.removePath?.({ path: tokenFile, force: true });
    } catch {
      // Already gone, or the machine is unreachable and takes the file with it.
    }
  }
}
