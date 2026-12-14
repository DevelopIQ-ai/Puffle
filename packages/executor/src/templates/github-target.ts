import { connectorTargetResult, targetRecord, type ConnectorTargetBinding } from "../targets.ts";

const repositoryReads = new Set([
  "search_repositories", "get_file_contents", "list_branches", "list_tags", "get_tag", "get_commit", "list_commits",
  "list_releases", "get_release_by_tag", "get_latest_release", "list_pull_requests", "pull_request_read", "issue_read",
  "list_issues", "list_issue_types", "get_label", "get_discussion", "list_discussions", "get_pull_request",
  "get_pull_request_comments", "get_pull_request_files", "get_pull_request_reviews", "get_pull_request_status",
  "get_issue", "get_issue_comments", "get_code_scanning_alert", "list_code_scanning_alerts",
  "get_secret_scanning_alert", "list_secret_scanning_alerts", "get_dependabot_alert", "list_dependabot_alerts",
]);
const repositoryWrites = new Set([
  "create_branch", "create_or_update_file", "delete_file", "push_files", "create_pull_request",
  "update_pull_request", "update_pull_request_branch", "merge_pull_request", "issue_write", "add_issue_comment",
]);
const providerId = (value: unknown): string | null => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value) ? value
  : typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null;

export function githubRepositoryBinding(locator: string): ConnectorTargetBinding {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u.test(locator)) throw new Error("Use an exact repository owner/name.");
  const repository = locator.toLowerCase();
  return {
    locator: repository,
    verification: [{ tool: "queries.search_repositories", input: { query: `repo:${locator}`, minimal_output: false, perPage: 1 },
      accepts: input => input.query === `repo:${locator}` && input.minimal_output === false && input.perPage === 1
        && (input.page === undefined || input.page === 1) && Object.keys(input).every(key => ["query", "minimal_output", "perPage", "page"].includes(key)) }],
    resolve(results) {
      const result = connectorTargetResult(results[0]);
      const item = result?.incomplete_results === false && result.total_count === 1 && Array.isArray(result.items) && result.items.length === 1
        ? targetRecord(result.items[0]) : null;
      const owner = targetRecord(item?.owner);
      const repositoryId = providerId(item?.id), ownerId = providerId(owner?.id);
      return typeof item?.full_name === "string" && item.full_name.toLowerCase() === repository
        && typeof owner?.login === "string" && owner.login.toLowerCase() === repository.split("/")[0] && repositoryId && ownerId
        ? { repositoryId, ownerId } : null;
    },
    covers(operation, input, readOnly) {
      const matches = operation === "search_repositories" ? input.query === `repo:${locator}`
        : typeof input.owner === "string" && typeof input.repo === "string" && `${input.owner}/${input.repo}`.toLowerCase() === repository;
      return matches && (readOnly ? repositoryReads.has(operation) : repositoryWrites.has(operation));
    },
  };
}
