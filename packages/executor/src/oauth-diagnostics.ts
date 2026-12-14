/** OAuth protocol diagnostics contain authored enums and an HTTP status only. */
import { Effect, Tracer } from "effect";

export interface OAuthProtocolDiagnostic {
  readonly stage: "exchange";
  readonly reason: "request" | "invalid_grant" | "invalid_client" | "invalid_response" | "metadata_missing" | "destination_blocked";
  readonly code?: string;
  readonly status?: number;
  readonly providerError?: string;
  /** A provider's own documented error code, such as Slack's `bad_redirect_uri`. */
  readonly providerDetail?: string;
  readonly field?: string;
}

const reasons = new Set(["request", "invalid_grant", "invalid_client", "invalid_response", "metadata_missing", "destination_blocked"]);
const codes = new Set([
  "OAUTH_WWW_AUTHENTICATE_CHALLENGE", "OAUTH_RESPONSE_BODY_ERROR", "OAUTH_UNSUPPORTED_OPERATION",
  "OAUTH_AUTHORIZATION_RESPONSE_ERROR", "OAUTH_PARSE_ERROR", "OAUTH_INVALID_RESPONSE", "OAUTH_INVALID_REQUEST",
  "OAUTH_RESPONSE_IS_NOT_JSON", "OAUTH_RESPONSE_IS_NOT_CONFORM", "OAUTH_HTTP_REQUEST_FORBIDDEN",
  "OAUTH_REQUEST_PROTOCOL_FORBIDDEN", "OAUTH_JWT_TIMESTAMP_CHECK_FAILED", "OAUTH_JWT_CLAIM_COMPARISON_FAILED",
  "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED", "OAUTH_KEY_SELECTION_FAILED", "OAUTH_MISSING_SERVER_METADATA",
  "OAUTH_INVALID_SERVER_METADATA", "schema_decode", "timeout",
]);
const providerErrors = new Set([
  "invalid_grant", "invalid_client", "invalid_request", "invalid_scope", "unauthorized_client",
  "unsupported_grant_type", "invalid_redirect_uri", "invalid_client_metadata", "access_denied",
  "server_error", "temporarily_unavailable",
]);
// Slack's documented token endpoint error codes, mirrored from the SDK's enum.
const providerDetails = new Set([
  "invalid_code", "code_already_used", "invalid_refresh_token", "invalid_client_id", "bad_client_secret",
  "bad_redirect_uri", "oauth_authorization_url_mismatch", "invalid_grant_type", "invalid_arguments",
  "invalid_form_data", "invalid_post_type", "missing_post_type", "invalid_code_verifier", "missing_code_verifier",
  "cannot_install_an_org_installed_app", "team_added_to_org", "preview_feature_not_available", "ratelimited",
  "request_timeout", "service_unavailable", "fatal_error", "internal_error",
]);
const fields = new Set([
  "client_id", "client_secret", "client_secret_expires_at", "access_token", "token_type", "expires_in",
  "refresh_token", "id_token", "issuer", "audience", "nonce", "authorization_endpoint", "token_endpoint", "jwt_alg",
]);

const allowedString = (value: unknown, allowed: ReadonlySet<string>): value is string =>
  typeof value === "string" && allowed.has(value);

/** Preserve the host tracer while observing only the SDK's allowlisted exchange annotations. */
export const oauthDiagnosticTracer = (
  base: Tracer.Tracer,
  observe: (diagnostic: OAuthProtocolDiagnostic) => void,
): Tracer.Tracer => ({
  ...base,
  span(options) {
    const span = base.span(options);
    if (options.name !== "oauth.exchange") return span;
    // Never inspect an Exit/cause, an event, a header, a URL or an arbitrary
    // attribute map. The SDK writes these exact protocol annotations itself.
    const safe: { reason?: OAuthProtocolDiagnostic["reason"]; code?: string; status?: number; providerError?: string; providerDetail?: string; field?: string } = {};
    let ended = false;
    return {
      _tag: "Span",
      get name() { return span.name; },
      get spanId() { return span.spanId; },
      get traceId() { return span.traceId; },
      get parent() { return span.parent; },
      get annotations() { return span.annotations; },
      get status() { return span.status; },
      get attributes() { return span.attributes; },
      get links() { return span.links; },
      get sampled() { return span.sampled; },
      get kind() { return span.kind; },
      attribute(key, value) {
        if (key === "oauth.error.reason" && allowedString(value, reasons)) safe.reason = value as OAuthProtocolDiagnostic["reason"];
        else if (key === "oauth.error.code" && allowedString(value, codes)) safe.code = value;
        else if (key === "oauth.error.provider_code" && allowedString(value, providerErrors)) safe.providerError = value;
        else if (key === "oauth.error.provider_detail" && allowedString(value, providerDetails)) safe.providerDetail = value;
        else if (key === "oauth.error.field" && allowedString(value, fields)) safe.field = value;
        else if (key === "http.response.status_code" && typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) safe.status = value;
        span.attribute(key, value);
      },
      event: (name, time, attributes) => span.event(name, time, attributes),
      addLinks: (links) => span.addLinks(links),
      end(time, exit) {
        span.end(time, exit);
        if (ended) return;
        ended = true;
        if (safe.reason === undefined) return;
        try {
          observe(Object.freeze({ stage: "exchange", ...safe, reason: safe.reason }));
        } catch {
          // An optional diagnostic observer cannot alter connection completion.
        }
      },
    };
  },
});

/** Promise facade calls start fresh fibers, so provide tracing at the operation boundary. */
export const withOAuthDiagnostics = <A, E, R>(
  operation: Effect.Effect<A, E, R>,
  observe: ((diagnostic: OAuthProtocolDiagnostic) => void) | undefined,
): Effect.Effect<A, E, R> => observe === undefined ? operation : Effect.gen(function* () {
  const base = yield* Tracer.Tracer;
  return yield* operation.pipe(Effect.provideService(Tracer.Tracer, oauthDiagnosticTracer(base, observe)));
});
