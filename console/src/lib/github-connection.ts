import type { ExternalConnection, GitHubConnectionAccount, GitHubConnectionSummary } from "./console-api";

/** A GitHub connect flow finishes when an installation appears or changes audience. */
export function hasNewGitHubInstallation(
  before: GitHubConnectionSummary | null,
  after: GitHubConnectionSummary | null
): boolean {
  if (after === null) return false;
  const identity = (account: NonNullable<GitHubConnectionSummary>["accounts"][number]) =>
    JSON.stringify([account.installationId, account.owner, account.member]);
  const existing = new Set(before?.accounts.map(identity) ?? []);
  return after.accounts.some(account => !existing.has(identity(account)));
}

/** The GitHub installation behind one saved account, matched by the name the server gives it. */
export function githubAccountFor(
  github: GitHubConnectionSummary | null,
  connection: Pick<ExternalConnection, "name" | "owner">
): GitHubConnectionAccount | undefined {
  return github?.accounts.find(account => connection.name === `github-${account.installationId}` && connection.owner === account.owner);
}

/**
 * The accounts a GitHub view lists. Legacy GitHub installations have their own
 * stable identity, named the way the server names them; a delegated executor
 * exposes real connection names, which are used unchanged.
 */
export function githubAccountConnections(
  github: GitHubConnectionSummary | null,
  executorIsolated: boolean,
  connections: ExternalConnection[]
): ExternalConnection[] {
  if (github === null || github.accounts.length === 0 || executorIsolated) return connections;
  return github.accounts.map((account) => ({
    name: `github-${account.installationId}`, label: account.accountLabel,
    owner: account.owner, member: account.member, oauth: true,
  }));
}
