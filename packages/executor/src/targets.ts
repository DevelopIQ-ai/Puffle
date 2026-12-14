import { githubRepositoryBinding } from "./templates/github-target.ts";
import { slackChannelBinding } from "./templates/slack-target.ts";

export interface ConnectorTarget {
  resource: string;
  locator: string;
  identity: Record<string, string>;
}

type TargetInput = { [key: string]: string | number | boolean | TargetInput };

export interface ConnectorTargetBinding {
  readonly locator: string;
  readonly verification: readonly { tool: string; input: TargetInput; accepts(input: Record<string, unknown>): boolean }[];
  /** Only complete provider answers attest to an identity. */
  resolve(results: readonly unknown[]): Record<string, string> | null;
  covers(operation: string, input: Record<string, unknown>, readOnly: boolean): boolean;
}

/** Adapters belong to reviewed connectors, not the automation runtime. */
export function connectorTargetBinding(connector: string, resource: string, locator: string): ConnectorTargetBinding {
  const adapter = bindings[`${connector}.${resource}`];
  if (!adapter) throw new Error("This connector cannot verify that target. The saved account restriction remains in place.");
  return adapter(locator);
}

const bindings: Record<string, ((locator: string) => ConnectorTargetBinding) | undefined> = {
  "github.repository": githubRepositoryBinding,
  "slack.channel": slackChannelBinding,
};

export function connectorTargetResources(connector: string): string[] {
  return Object.keys(bindings).filter(key => key.startsWith(`${connector}.`)).map(key => key.slice(connector.length + 1));
}

export const targetRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Decode the selected account's live schema, never an account named by a model. */
export function connectorOperationInput(tool: string, input: unknown,
  binding?: { accountId?: string | null; inputSchema?: unknown }): { operation: string; values: Record<string, unknown> | null } {
  const qualified = /^(?:queries|mutations)\.([A-Za-z0-9_]+)$/u.exec(tool);
  const value = targetRecord(input);
  if (!qualified) return { operation: tool, values: value };
  const schema = targetRecord(binding?.inputSchema);
  const variants = schema && (Array.isArray(schema.anyOf) ? schema.anyOf : [schema]);
  const fields = variants?.map(variant => targetRecord(targetRecord(variant)?.properties));
  const valid = variants?.length && fields?.every((field, index) => field && targetRecord(variants[index])?.type === "object");
  if (!valid || !fields) return { operation: qualified[1]!, values: null };
  if (fields.every(field => field?.accountId === undefined)) return { operation: qualified[1]!, values: value };
  const matching = variants!.filter(variant => {
    const item = targetRecord(variant), properties = targetRecord(item?.properties);
    const payload = targetRecord(properties?.input);
    return typeof binding?.accountId === "string" && targetRecord(properties?.accountId)?.const === binding.accountId
      && payload !== null && (payload.type === undefined || payload.type === "object") && Array.isArray(item?.required)
      && item.required.includes("accountId");
  });
  return { operation: qualified[1]!, values: fields.every(field => field?.accountId !== undefined)
    && matching.length === 1 && value?.accountId === binding?.accountId ? targetRecord(value?.input) : null };
}

/** Format verification reads through the same schema used to dispatch the operation. */
export function connectorTargetVerificationInput(tool: string, input: TargetInput,
  binding: { accountId?: string | null; inputSchema?: unknown }): TargetInput {
  if (connectorOperationInput(tool, input, binding).values === input) return input;
  if (typeof binding.accountId !== "string") throw new Error("The selected account could not be verified. Nothing was sent.");
  const wrapped = { accountId: binding.accountId, input };
  if (connectorOperationInput(tool, wrapped, binding).values !== input) throw new Error("The selected account schema cannot verify this target. Nothing was sent.");
  return wrapped;
}

/** MCP errors and partial answers must not become provider identity evidence. */
export function connectorTargetResult(result: unknown): Record<string, unknown> | null {
  if (typeof result === "string") {
    try { return connectorTargetResult(JSON.parse(result)); } catch { return null; }
  }
  const value = targetRecord(result);
  if (!value || value.isError === true || value.ok === false) return null;
  if (Array.isArray(value.content)) {
    return value.content.length === 1 && targetRecord(value.content[0])?.type === "text"
      ? connectorTargetResult(targetRecord(value.content[0])?.text) : null;
  }
  return value;
}
