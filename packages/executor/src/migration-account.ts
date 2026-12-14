/** Operator-only native account preparation. No writes, provider calls or profile activation. */
import { Effect, Redacted, Schema } from "effect";
import { aesGcmCredentials } from "../../../vendor/executor/packages/sdk/src/implementation/credentials.ts";
import { validateFields } from "../../../vendor/executor/packages/sdk/src/implementation/provider.ts";
import { Account } from "../../../vendor/executor/packages/sdk/src/contracts/account.ts";
import { Provider } from "../../../vendor/executor/packages/sdk/src/contracts/provider.ts";
import { JsonObject } from "../../../vendor/executor/packages/sdk/src/contracts/shared.ts";
import { OAuthGrant } from "../../../vendor/executor/packages/sdk/src/contracts/oauth.ts";
import {
  MigrationProjectionError,
  planNativeAccount,
  verifyNativeIssuerMetadata,
} from "./migration-plan.ts";

/** Ciphertexts use the native account ID as AAD, not the staging resource ID.
 * The OAuth grant retains renewal material separately from the access fields.
 * Store both atomically through a trusted, tenant-bound import transaction.
 */
export interface PreparedNativeAccount {
  readonly account: typeof Account.Type;
  readonly encryptedCredentials: Uint8Array;
  readonly encryptedGrant?: Uint8Array;
}

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

/** Recompute the private plan from authenticated source state. An operator must
 * verify membership, binding, source digests and actual deployed provider identity
 * before supplying these inputs. A public projection summary is never an import
 * authorization. Blocked accounts, including managed GitHub, are refused.
 */
export async function prepareNativeAccount(input: {
  readonly privateState: unknown;
  readonly now: number;
  readonly account: unknown;
  readonly provider: unknown;
  readonly credentialKey: string;
  readonly issuerMetadata?: unknown;
  /** Only an authenticated, receipt-matching native grant from this account. */
  readonly retainedGrant?: unknown;
}): Promise<PreparedNativeAccount> {
  try {
    let plan = planNativeAccount(input.privateState, input.now);
    if (input.retainedGrant !== undefined) {
      if (!plan.grant || plan.kind !== "oauth") throw new MigrationProjectionError();
      const retained = Schema.decodeUnknownSync(OAuthGrant)(input.retainedGrant);
      if (plan.blockers.includes("openid-metadata-required"))
        plan = verifyNativeIssuerMetadata(plan, retained.server);
      const grant = plan.grant!;
      const endpoint = (value: string) => {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password || url.hash)
          throw new MigrationProjectionError();
        return url.href;
      };
      if (endpoint(retained.server.issuer) !== endpoint(grant.server.issuer)
        || endpoint(retained.server.token_endpoint) !== endpoint(grant.server.token_endpoint)
        || (grant.server.authorization_endpoint !== undefined
          && (retained.server.authorization_endpoint === undefined
            || endpoint(retained.server.authorization_endpoint) !== endpoint(grant.server.authorization_endpoint)))
        || canonical({...grant,server:retained.server}) !== canonical(retained))
        throw new MigrationProjectionError();
      // Discovery capability lists can change without changing a saved grant.
      // Preserve authenticated metadata while proving every source-owned field.
      plan = {...plan,grant:retained};
    } else if (plan.blockers.includes("openid-metadata-required") && input.issuerMetadata !== undefined)
      plan = verifyNativeIssuerMetadata(plan, input.issuerMetadata);
    if (plan.blockers.length || plan.kind === "managed-github") throw new MigrationProjectionError();
    const account = Schema.decodeUnknownSync(Account)(input.account);
    const provider = Schema.decodeUnknownSync(Provider)(input.provider);
    if (account.provider !== provider.id) throw new MigrationProjectionError();
    const method = Object.hasOwn(provider.definition.auth, account.method)
      ? provider.definition.auth[account.method] : undefined;
    const fields = Redacted.make(Schema.decodeUnknownSync(JsonObject)(plan.fields));
    if (plan.kind === "oauth") {
      // A changed response projection can lose access fields on the next refresh.
      if (!plan.grant || method?.type !== "oauth2" || canonical(method.response) !== canonical(plan.grant.response))
        throw new MigrationProjectionError();
    } else {
      // Retain all authored fields, and validate against the actual native method.
      await Effect.runPromise(validateFields(provider.id, provider.definition, account.method, fields));
    }
    const credentials = await Effect.runPromise(
      aesGcmCredentials(Redacted.make(input.credentialKey), globalThis.crypto),
    );
    const encryptedCredentials = await Effect.runPromise(credentials.encrypt(account.id, fields));
    if (plan.grant === undefined) return { account, encryptedCredentials };
    const grant = Redacted.make(Schema.decodeUnknownSync(JsonObject)(plan.grant));
    const encryptedGrant = await Effect.runPromise(credentials.encrypt(account.id, grant));
    return { account, encryptedCredentials, encryptedGrant };
  } catch {
    // Schema and crypto errors can include submitted values. Never propagate them.
    throw new MigrationProjectionError();
  }
}

/** Managed GitHub tokens are prepared only for a disabled bridge profile. The
 * operator must verify the current installation renewal grant and retain expiry
 * in its bridge receipt. No OAuth grant is created for this credential.
 */
export async function prepareManagedGitHubAccount(input: {
  readonly privateState: unknown;
  readonly now: number;
  readonly account: unknown;
  readonly provider: unknown;
  readonly credentialKey: string;
}): Promise<PreparedNativeAccount> {
  try {
    const plan = planNativeAccount(input.privateState, input.now);
    if (plan.kind !== "managed-github" || plan.connectorKind !== "mcp"
      || plan.blockers.length !== 1 || plan.blockers[0] !== "managed-github-renewal-required"
      || Object.keys(plan.fields).length !== 1 || !plan.fields.token) throw new MigrationProjectionError();
    const account = Schema.decodeUnknownSync(Account)(input.account);
    const provider = Schema.decodeUnknownSync(Provider)(input.provider);
    const method = provider.definition.auth.apiKey;
    if (account.provider !== provider.id || account.method !== "apiKey"
      || Object.keys(provider.definition.auth).length !== 1 || method?.type !== "secrets")
      throw new MigrationProjectionError();
    const fields = Redacted.make(Schema.decodeUnknownSync(JsonObject)({token: plan.fields.token}));
    await Effect.runPromise(validateFields(provider.id, provider.definition, account.method, fields));
    const credentials = await Effect.runPromise(aesGcmCredentials(Redacted.make(input.credentialKey), globalThis.crypto));
    return {account, encryptedCredentials: await Effect.runPromise(credentials.encrypt(account.id, fields))};
  } catch { throw new MigrationProjectionError(); }
}
