import { Option, Schema, type Effect } from "effect";
import { ProviderError } from "apps/contracts";
import { AppProviderFailed } from "../contracts/tools.ts";
import type { snapshot } from "./tools.ts";

/** Resolve attribution against this invocation's selected accounts; never trust authored labels or IDs. */
export function appProviderFailure(
  state: Effect.Success<ReturnType<typeof snapshot>>,
  error: ProviderError,
) {
  const selected = state.selections.flatMap(({ required, accounts }) =>
    accounts.map((account) => ({ account, provider: required.definition.name })),
  );
  const match = selected.find(({ account }) => account.id === error.accountId);
  return new AppProviderFailed({
    app: state.app.id,
    deployment: state.deployment.id,
    reason: error.reason,
    status: error.status,
    ...(match === undefined
      ? {}
      : {
          account: { id: match.account.id, label: match.account.label, provider: match.provider },
        }),
  });
}

const ProviderFacts = Schema.Struct({
  _tag: Schema.Literal("ProviderError"),
  reason: ProviderError.fields.reason,
  status: ProviderError.fields.status,
});

/**
 * A provider failure's fixed facts, matched by tag like `runtimeFailure`: an
 * error decoded from a runner is a plain tagged object, not a class instance.
 */
export function providerFailureFacts(error: unknown) {
  const facts = Schema.decodeUnknownOption(ProviderFacts)(error);
  if (Option.isNone(facts)) return undefined;
  return {
    reason: facts.value.reason,
    ...(facts.value.status === undefined ? {} : { status: facts.value.status }),
  };
}
