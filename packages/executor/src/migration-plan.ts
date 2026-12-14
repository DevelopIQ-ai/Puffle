/** Operator-only account projection. Private plans must never be logged or sent to the model. */
import { Schema } from "effect";
import {
  OAuthGrant,
  OAuthServer,
} from "../../../vendor/executor/packages/sdk/src/contracts/oauth.ts";

export class MigrationProjectionError extends Error {
  constructor() {
    super("Native account projection refused.");
    this.name = "MigrationProjectionError";
  }
}

export type MigrationBlocker =
  | "source-reconnect-required"
  | "source-scopes-incomplete"
  | "source-scopes-unknown"
  | "source-health-unknown"
  | "managed-github-renewal-required"
  | "openid-metadata-required"
  | "expired-nonrenewable-grant";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new MigrationProjectionError();
  return value as RecordValue;
};
const string = (value: unknown): string => {
  if (typeof value !== "string" || !value.length) throw new MigrationProjectionError();
  return value;
};
const optionalString = (value: unknown): string | undefined =>
  value == null || value === "" ? undefined : string(value);
const parsed = (value: unknown): RecordValue =>
  typeof value === "string" ? record(JSON.parse(value)) : record(value);
const endpoint = (value: unknown): string => {
  const url = new URL(string(value));
  // The runtime's public-address policy must still validate every outbound endpoint.
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new MigrationProjectionError();
  return url.href;
};

export interface PrivateNativeAccountPlan {
  readonly kind: "secrets" | "oauth" | "managed-github";
  readonly method: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly grant?: OAuthGrant;
  readonly blockers: readonly MigrationBlocker[];
  readonly connectorKind: "mcp" | "openapi";
  readonly requiresSourceBlob: boolean;
}

/** Preserve effective legacy authentication: no secret uses None regardless of transport; confidential clients default to body. */
const clientRegistration = (client: RecordValue) => {
  const clientId = string(client.client_id);
  const secret = optionalString(client.clientSecret);
  const auth = client.token_endpoint_auth_method;
  if (auth != null && !["body", "basic", "none"].includes(string(auth)))
    throw new MigrationProjectionError();
  if (!secret) {
    return { client_id: clientId, token_endpoint_auth_method: "none" as const };
  }
  if (auth === "none") throw new MigrationProjectionError();
  return {
    client_id: clientId,
    client_secret: secret,
    token_endpoint_auth_method:
      auth === "basic" ? ("client_secret_basic" as const) : ("client_secret_post" as const),
  };
};

/** Validate source structure and native grant schemas without calling providers or writing accounts.
 * A blocker is retained as a blocker, never converted into a healthy account.
 * Source OAuth access fields named `token` become the native `access_token` projection.
 * Secrets retain their authored names until the connector declares the exact same method.
 */
export function planNativeAccount(privateState: unknown, now: number): PrivateNativeAccountPlan {
  try {
    if (!Number.isSafeInteger(now) || now < 0) throw new MigrationProjectionError();
    const state = record(privateState);
    const connection = record(state.connection),
      definition = record(state.definition);
    const config = parsed(definition.config),
      inputFields = record(state.fields);
    const fields: Record<string, string> = Object.fromEntries(
      Object.entries(inputFields).map(([key, value]) => [key, string(value)]),
    );
    const plugin = definition.plugin_id;
    if (plugin !== "mcp" && plugin !== "openapi") throw new MigrationProjectionError();
    if (plugin === "mcp" && config.transport !== "remote") throw new MigrationProjectionError();
    const templates = config.authenticationTemplate;
    if (!Array.isArray(templates)) throw new MigrationProjectionError();
    const methods = templates.map(record).filter((method) => method.slug === connection.template);
    if (methods.length !== 1) throw new MigrationProjectionError();
    const method = methods[0]!;
    const blockers: MigrationBlocker[] = [];
    const health = connection.provider_state == null ? {} : parsed(connection.provider_state);
    if (
      Object.keys(health).some(
        (key) => !["missingOAuthScopes", "oauthReauthRequiredAt"].includes(key),
      )
    )
      blockers.push("source-health-unknown");
    if (health.oauthReauthRequiredAt != null) blockers.push("source-reconnect-required");
    if (health.missingOAuthScopes != null) {
      if (
        !Array.isArray(health.missingOAuthScopes) ||
        health.missingOAuthScopes.some((scope) => typeof scope !== "string")
      )
        throw new MigrationProjectionError();
      if (health.missingOAuthScopes.length) blockers.push("source-scopes-incomplete");
    }
    const base = {
      blockers,
      connectorKind: plugin,
      requiresSourceBlob: plugin === "openapi" && config.specHash != null,
    } as const;
    if (method.kind === "apikey") {
      if (state.oauthClient != null || state.refreshToken != null || connection.expires_at != null)
        throw new MigrationProjectionError();
      return { ...base, kind: "secrets", method: string(connection.template), fields };
    }
    if (method.kind !== "oauth2" || Object.keys(fields).length !== 1 || !fields.token)
      throw new MigrationProjectionError();
    const client = record(state.oauthClient);
    const refreshToken = optionalString(state.refreshToken);
    const expiresAt = connection.expires_at == null ? undefined : Number(connection.expires_at);
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt < 0))
      throw new MigrationProjectionError();
    // GitHub App installations mint tokens through Puffle's trusted installation bridge,
    // despite the legacy connection's client_credentials marker. Never redeem these
    // as an ordinary OAuth client or import the expired token as a permanent API key.
    if (definition.slug === "github" && client.grant === "client_credentials") {
      blockers.push("managed-github-renewal-required");
      return { ...base, kind: "managed-github", method: "apiKey", fields };
    }
    const registration = clientRegistration(client);
    const tokenUrl = endpoint(connection.oauth_token_url ?? client.token_url);
    const issuer = endpoint(client.origin_issuer ?? new URL(tokenUrl).origin);
    const resource = optionalString(client.resource);
    const scopeValue = optionalString(connection.oauth_scope);
    if (client.grant === "authorization_code" && scopeValue === undefined)
      blockers.push("source-scopes-unknown");
    const scopes = scopeValue?.split(/\s+/u).filter(Boolean) ?? [];
    const openid = scopes.includes("openid");
    if (openid) blockers.push("openid-metadata-required");
    const nativeFields = { access_token: fields.token };
    // Use the native host's exact default projection document. Metadata such as
    // $defs and $schema is retained so refreshed grants match deployed providers.
    const responseDocument = Schema.toJsonSchemaDocument(Schema.Struct({ access_token: Schema.String }));
    const common = {
      client: registration,
      response: {
        ...responseDocument.schema,
        $defs: responseDocument.definitions,
        $schema: "https://json-schema.org/draft/2020-12/schema",
      },
      fields: nativeFields,
      ...(resource === undefined ? {} : { resource: endpoint(resource) }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
    let grant: OAuthGrant;
    if (client.grant === "authorization_code") {
      if (!refreshToken && expiresAt !== undefined && expiresAt <= now)
        blockers.push("expired-nonrenewable-grant");
      grant = Schema.decodeUnknownSync(OAuthGrant)({
        ...common,
        grant: "authorization_code",
        openid,
        server: {
          issuer,
          token_endpoint: tokenUrl,
          authorization_endpoint: endpoint(client.authorization_url),
        },
        ...(refreshToken === undefined ? {} : { refreshToken }),
      });
    } else if (client.grant === "client_credentials") {
      if (refreshToken || registration.token_endpoint_auth_method === "none")
        throw new MigrationProjectionError();
      grant = Schema.decodeUnknownSync(OAuthGrant)({
        ...common,
        grant: "client_credentials",
        scopes,
        server: { issuer, token_endpoint: tokenUrl },
      });
    } else throw new MigrationProjectionError();
    return { ...base, kind: "oauth", method: "oauth", fields: nativeFields, grant };
  } catch {
    throw new MigrationProjectionError();
  }
}

/** The only projection of a private account plan allowed in reports or operator stdout. */
export function nativeAccountPlanSummary(plan: PrivateNativeAccountPlan) {
  return {
    kind: plan.kind,
    sourceMethodVerified: true,
    connectorKind: plan.connectorKind,
    requiresSourceBlob: plan.requiresSourceBlob,
    grantSchemaVerified: plan.grant !== undefined,
    hasRefreshToken:
      plan.grant !== undefined &&
      "refreshToken" in plan.grant &&
      plan.grant.refreshToken !== undefined,
    blockers: [...plan.blockers],
    accountProjectionReady: plan.blockers.length === 0,
    cutoverReady: false,
  };
}

/** Accept only discovery evidence for the same saved issuer and token endpoints.
 * This retains OpenID validation on refresh; it never downgrades an identity grant.
 */
export function verifyNativeIssuerMetadata(
  plan: PrivateNativeAccountPlan,
  metadata: unknown,
): PrivateNativeAccountPlan {
  try {
    const grant = plan.grant;
    if (!grant || grant.grant === "client_credentials" || !grant.openid)
      throw new MigrationProjectionError();
    const discovered = Schema.decodeUnknownSync(OAuthServer)(metadata);
    if (
      endpoint(discovered.issuer) !== endpoint(grant.server.issuer) ||
      endpoint(discovered.token_endpoint) !== endpoint(grant.server.token_endpoint) ||
      endpoint(discovered.authorization_endpoint) !==
        endpoint(grant.server.authorization_endpoint) ||
      !discovered.jwks_uri ||
      !discovered.id_token_signing_alg_values_supported?.length
    )
      throw new MigrationProjectionError();
    endpoint(discovered.jwks_uri);
    return {
      ...plan,
      grant: Schema.decodeUnknownSync(OAuthGrant)({ ...grant, server: discovered }),
      blockers: plan.blockers.filter((blocker) => blocker !== "openid-metadata-required"),
    };
  } catch {
    throw new MigrationProjectionError();
  }
}
