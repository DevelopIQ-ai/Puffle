/**
 * v2 connector templates derive from puffle's reviewed official registrations
 * (agent/lib/official-registrations.ts owns the list; this file owns the
 * translation). A registration becomes the files `executor.apps.deploy`
 * installs into an org's own executor, with approval declared per the shared
 * contract: all operations pause at the host rule boundary. The host accepts
 * protocol-verified reads by default; saved restrictions still apply. MCP
 * read-only hints are advisory and require approval or a saved rule.
 */

/** How a person proves the account to the provider. Method names are app-authored. */
type V2OAuthOptions = {
  /** Preserve the reviewed confidential-client authentication method. */
  readonly tokenEndpointAuthMethod?: "client_secret_post" | "client_secret_basic";
};

export type V2TemplateAuth =
  /** The provider's own sign-in, discovered against the connector endpoint. */
  | (V2OAuthOptions & {
      readonly kind: "oauth";
      readonly discover: string;
      readonly scopes?: readonly string[];
      /** Reviewed flow used to bind an OpenAPI document before source generation. */
      readonly openApiFlow?: { readonly authorizationUrl: string; readonly tokenUrl: string; readonly scopes: readonly string[] };
    })
  /** The provider's own sign-in with endpoints puffle reviewed. */
  | (V2OAuthOptions & {
      readonly kind: "oauth";
      readonly authorizationUrl: string;
      readonly tokenUrl: string;
      readonly scopes: readonly string[];
    })
  /** One secret value typed into puffle's form and sent as a request header. */
  | {
      readonly kind: "apiKey";
      readonly label: string;
      readonly header: string;
      readonly prefix: string;
      /** The form variable; defaults to "token". */
      readonly field?: string;
      /** Fixed provider configuration carried beside the credential on every request. */
      readonly staticHeaders?: Readonly<Record<string, string>>;
    }
  /** One secret value typed into puffle's form and sent as a query parameter. */
  | {
      readonly kind: "apiKey";
      readonly label: string;
      /** The query parameter name carrying the credential. */
      readonly query: string;
      readonly prefix: string;
      /** The form variable; defaults to "token". */
      readonly field?: string;
      /** Fixed provider configuration carried beside the credential on every request. */
      readonly staticHeaders?: Readonly<Record<string, string>>;
    }
  /** A public and secret key combined only inside the connector's runtime. */
  | { readonly kind: "basic"; readonly usernameLabel: string; readonly passwordLabel: string }
  /** Values placed in a local process's environment. */
  | {
      readonly kind: "environment";
      readonly label?: string;
      readonly fields: readonly { readonly name: string; readonly label: string }[];
    };

/** A non-secret account field puffle's form asks for, such as a hosted region. */
export interface V2AccountField {
  readonly name: string;
  readonly label: string;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly defaultValue?: string;
}

interface V2TemplateBase {
  /** The catalog slug, the same one the marketplace and v1 connections use. */
  readonly slug: string;
  /** The service name a person reads. */
  readonly name: string;
  readonly auth: readonly V2TemplateAuth[];
  /** Non-secret fields joined into the account method's declared fields. */
  readonly accountFields?: readonly V2AccountField[];
  /** Retained for existing accounts; no longer offered for new connections. */
  readonly legacy?: boolean;
}

export type V2ConnectorTemplate = V2TemplateBase &
  (
    | {
        readonly kind: "mcp" | "graphql";
        readonly endpoint: string;
        /** MCP transport selection; automatic negotiation remains the default. */
        readonly remoteTransport?: "auto" | "streamable-http" | "sse";
        /** The endpoint follows a non-secret account field instead of a fixed value. */
        readonly endpointField?: {
          readonly name: string;
          readonly values: Readonly<Record<string, string>>;
          readonly defaultValue: string;
        };
      }
    | {
        readonly kind: "openapi";
        readonly spec: { readonly kind: "url"; readonly url: string } | { readonly kind: "blob"; readonly value: string };
        readonly baseUrl?: string;
        readonly displayDomain?: string;
        /** Prefer protected-resource discovery when the API supports dynamic client registration. */
        readonly oauthDiscoveryUrl?: string;
        /** Operations whose read or write nature the reviewed source states
         * outright, such as a POST-only search that only reads. The executor
         * then lists them as queries itself, so every caller agrees. */
        readonly operationKinds?: Readonly<Record<string, "query" | "mutation">>;
      }
    | {
        readonly kind: "stdio";
        readonly command: string;
        readonly args: readonly string[];
        readonly staticEnv?: Readonly<Record<string, string>>;
      }
  );

/**
 * The shape of a v1 official registration this module can translate. Declared
 * structurally so agent/lib/official-registrations.ts keeps owning the list.
 */
export interface OfficialRegistrationLike {
  readonly slug: string;
  readonly name: string;
  readonly legacy?: boolean;
  readonly auth:
    | {
        readonly kind: "oauth2";
        /** Reviewed discovery scopes; omitted when the provider's defaults apply. */
        readonly scopes?: readonly string[];
        readonly manualClient?: { readonly tokenEndpointAuthMethod: "body" | "basic" };
        readonly descriptor?: {
          readonly slug: string;
          readonly authorizationUrl: string;
          readonly tokenUrl: string;
          readonly scopes: readonly string[];
          /** A reviewed issuer can differ from the token endpoint's origin. */
          readonly discoveryUrl?: string;
        };
      }
    | {
        readonly kind: "apikey";
        readonly label: string;
        readonly header: string;
        readonly prefix: string;
        readonly field?: string;
        readonly staticHeaders?: Readonly<Record<string, string>>;
      }
    | { readonly kind: "basic"; readonly usernameLabel: string; readonly passwordLabel: string };
}

export type OfficialRegistrationLikeFull = OfficialRegistrationLike &
  (
    | { readonly kind: "mcp"; readonly transport: "remote"; readonly endpoint: string }
    | {
        readonly kind: "mcp";
        readonly transport: "stdio";
        readonly command: string;
        readonly args: readonly string[];
        readonly envVars: readonly string[];
        readonly staticEnv?: Readonly<Record<string, string>>;
      }
    | {
        readonly kind: "openapi";
        readonly spec: { readonly kind: "url"; readonly url: string } | { readonly kind: "blob"; readonly value: string };
        readonly baseUrl?: string;
        readonly displayDomain?: string;
        /** Non-GET operations Puffle reviewed as reads; they become query kinds. */
        readonly readOnlyOperations?: readonly string[];
      }
  );

const authTemplate = (official: OfficialRegistrationLikeFull): readonly V2TemplateAuth[] => {
  const auth = official.auth;
  if (auth.kind === "oauth2") {
    const options = auth.manualClient === undefined ? {} : {
      tokenEndpointAuthMethod: auth.manualClient.tokenEndpointAuthMethod === "body"
        ? "client_secret_post" as const : "client_secret_basic" as const,
    };
    if (auth.descriptor !== undefined) {
      const { authorizationUrl, tokenUrl, scopes, discoveryUrl } = auth.descriptor;
      return [discoveryUrl === undefined
        ? { kind: "oauth", authorizationUrl, tokenUrl, scopes, ...options }
        : { kind: "oauth", discover: discoveryUrl, scopes, openApiFlow: { authorizationUrl, tokenUrl, scopes }, ...options }];
    }
    const endpoint =
      (official.kind === "mcp" && official.transport === "remote" && official.endpoint) ||
      (official.kind === "openapi" && official.baseUrl) ||
      undefined;
    return endpoint === undefined ? [] : [{ kind: "oauth", discover: endpoint,
      ...(auth.scopes === undefined ? {} : { scopes: auth.scopes }), ...options }];
  }
  if (auth.kind === "basic") {
    return [{ kind: "basic", usernameLabel: auth.usernameLabel, passwordLabel: auth.passwordLabel }];
  }
  if (official.kind === "mcp" && official.transport === "stdio") {
    return [
      {
        kind: "environment",
        fields: official.envVars.map((name) => ({ name, label: auth.label })),
      },
    ];
  }
  return [
    {
      kind: "apiKey",
      label: auth.label,
      header: auth.header,
      prefix: auth.prefix,
      ...(auth.field === undefined ? {} : { field: auth.field }),
      ...(auth.staticHeaders === undefined ? {} : { staticHeaders: auth.staticHeaders }),
    },
  ];
};

/**
 * One official registration as a v2 template, or null when its shape has no
 * v2 equivalent (none today; the list is exhaustive by construction).
 */
export const v2TemplateForRegistration = (
  official: OfficialRegistrationLikeFull,
): V2ConnectorTemplate | null => {
  const base = {
    slug: official.slug,
    name: official.name,
    auth: authTemplate(official),
    ...(official.legacy === true ? { legacy: true } : {}),
  } as const;
  if (official.kind === "mcp" && official.transport === "remote") {
    return { ...base, kind: "mcp", endpoint: official.endpoint };
  }
  if (official.kind === "mcp" && official.transport === "stdio") {
    return {
      ...base,
      kind: "stdio",
      command: official.command,
      args: official.args,
      ...(official.staticEnv === undefined ? {} : { staticEnv: official.staticEnv }),
    };
  }
  return {
    ...base,
    kind: "openapi",
    spec: official.spec,
    ...(official.baseUrl === undefined ? {} : { baseUrl: official.baseUrl }),
    ...(official.displayDomain === undefined ? {} : { displayDomain: official.displayDomain }),
    ...(official.readOnlyOperations === undefined || official.readOnlyOperations.length === 0 ? {} : {
      operationKinds: Object.fromEntries(official.readOnlyOperations.map((name) => [name, "query" as const])),
    }),
  };
};

/**
 * The hosted Langfuse registration is selected per cloud region. The endpoint
 * becomes a non-secret account field so one app serves every region.
 */
export const langfuseV2Template = (regions: readonly { value: string; label: string; endpoint: string }[]): V2ConnectorTemplate => {
  const values = Object.fromEntries(regions.map((region) => [region.value, region.endpoint]));
  const defaultValue = regions[0]?.value ?? "eu";
  return {
    slug: "langfuse",
    name: "Langfuse",
    kind: "mcp",
    endpoint: values[defaultValue] ?? regions[0]?.endpoint ?? "",
    endpointField: { name: "region", values, defaultValue },
    auth: [{ kind: "basic", usernameLabel: "public key", passwordLabel: "secret key" }],
    accountFields: [
      {
        name: "region",
        label: "cloud region",
        options: regions.map(({ value, label }) => ({ value, label })),
        defaultValue,
      },
    ],
  };
};
