/** Operator-only, credential-free OpenID metadata verification. */
import { ByteSize, Effect } from "effect";
import { HttpIncomingMessage } from "effect/unstable/http";
import { safeHttpClient } from "@executor-js/utils/safe-fetch";
import { httpsOnlyUrlPolicy, parseDestination } from "@executor-js/utils/url-policy";
import {
  MigrationProjectionError,
  verifyNativeIssuerMetadata,
  type PrivateNativeAccountPlan,
} from "./migration-plan.ts";

export async function discoverNativeMigrationIssuer(
  plan: PrivateNativeAccountPlan,
): Promise<PrivateNativeAccountPlan> {
  try {
    const grant = plan.grant;
    if (!grant || grant.grant === "client_credentials" || !grant.openid)
      throw new MigrationProjectionError();
    const issuer = new URL(grant.server.issuer);
    if (issuer.search || issuer.hash || !parseDestination(issuer.href, httpsOnlyUrlPolicy))
      throw new MigrationProjectionError();
    const discovery = new URL(issuer.href);
    discovery.pathname =
      discovery.pathname.replace(/\/$/u, "") + "/.well-known/openid-configuration";
    const metadata = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* safeHttpClient(httpsOnlyUrlPolicy);
          const response = yield* client.get(discovery.href, {
            headers: { accept: "application/json" },
          });
          if (response.status !== 200) return yield* Effect.fail(new MigrationProjectionError());
          const body = yield* response.text;
          if (Buffer.byteLength(body) > 1024 * 1024)
            return yield* Effect.fail(new MigrationProjectionError());
          return yield* Effect.try(() => JSON.parse(body) as unknown);
        }),
      ).pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(1)),
        Effect.timeout("15 seconds"),
      ),
    );
    return verifyNativeIssuerMetadata(plan, metadata);
  } catch {
    throw new MigrationProjectionError();
  }
}
