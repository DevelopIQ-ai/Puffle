/** Operator-only API. Private plans contain credentials and must never be logged. */
export type MigrationBlocker =
  | "source-reconnect-required" | "source-scopes-incomplete" | "source-scopes-unknown"
  | "source-health-unknown" | "managed-github-renewal-required" | "openid-metadata-required"
  | "expired-nonrenewable-grant";
export interface PrivateNativeAccountPlan {
  readonly kind: "secrets" | "oauth" | "managed-github";
  readonly method: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly blockers: readonly MigrationBlocker[];
  readonly connectorKind: "mcp" | "openapi";
  readonly requiresSourceBlob: boolean;
  readonly grant?: {
    readonly grant?: "authorization_code" | "client_credentials";
    readonly server: {
      readonly issuer: string;
      readonly token_endpoint: string;
      readonly authorization_endpoint?: string;
      readonly jwks_uri?: string;
      readonly id_token_signing_alg_values_supported?: readonly string[];
    };
    readonly client: {
      readonly client_id: string;
      readonly token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
      readonly client_secret?: string;
    };
    readonly response: Readonly<Record<string, unknown>>;
    readonly fields: Readonly<Record<string, unknown>>;
    readonly refreshToken?: string;
    readonly expiresAt?: number;
    readonly openid?: boolean;
    readonly resource?: string;
    readonly scopes?: readonly string[];
  };
}
export interface NativeAccountPlanSummary {
  readonly kind: PrivateNativeAccountPlan["kind"];
  readonly sourceMethodVerified: boolean;
  readonly connectorKind: PrivateNativeAccountPlan["connectorKind"];
  readonly requiresSourceBlob: boolean;
  readonly grantSchemaVerified: boolean;
  readonly hasRefreshToken: boolean;
  readonly blockers: readonly MigrationBlocker[];
  readonly accountProjectionReady: boolean;
  readonly cutoverReady: false;
}
export class MigrationProjectionError extends Error {}
export function planNativeAccount(privateState: unknown, now: number): PrivateNativeAccountPlan;
export function nativeAccountPlanSummary(plan: unknown): NativeAccountPlanSummary;
export function verifyNativeIssuerMetadata(plan: unknown, metadata: unknown): PrivateNativeAccountPlan;
export function discoverNativeMigrationIssuer(plan: unknown): Promise<PrivateNativeAccountPlan>;
/** Encrypted native records only. The caller verifies tenant binding, ownership and deployed provider identity. */
export interface PreparedNativeAccount {
  readonly account: {
    readonly id: string;
    readonly owner: string;
    readonly provider: string;
    readonly method: string;
    readonly label: string;
    readonly createdAt: Date;
  };
  readonly encryptedCredentials: Uint8Array;
  readonly encryptedGrant?: Uint8Array;
}
export function prepareNativeAccount(input: {
  readonly privateState: unknown;
  readonly now: number;
  readonly account: unknown;
  readonly provider: unknown;
  readonly credentialKey: string;
  readonly issuerMetadata?: unknown;
  readonly retainedGrant?: unknown;
}): Promise<PreparedNativeAccount>;

/** Only for disabled managed GitHub bridge profiles, never ordinary API keys. */
export function prepareManagedGitHubAccount(input: {
  readonly privateState: unknown;
  readonly now: number;
  readonly account: unknown;
  readonly provider: unknown;
  readonly credentialKey: string;
}): Promise<PreparedNativeAccount>;
