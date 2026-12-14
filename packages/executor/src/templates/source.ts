/**
 * Turn a v2 connector template into deployable app source. The generated code
 * runs on the connector runner against the org's retained app files; puffle's
 * part is fixed strings plus the reviewed template values.
 *
 * Every generated tool pauses at the host rule boundary. The host can accept
 * protocol-verified reads automatically, while honoring workspace ask/block
 * rules. MCP read-only hints remain advisory and cannot authorize a call.
 */
import { Effect } from "effect";
import { generateOpenApiApp, generateStdioApp } from "@executor-js/app-templates";
import type { V2ConnectorTemplate, V2TemplateAuth } from "./catalog.ts";

export interface GeneratedSource {
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly toolCount?: number;
}

/** The host decides reads and writes alike; connector code cannot bypass saved rules. */
export const APPROVAL_WRAPPER = `import { always } from "apps/operations/approval"

const approve = (operations) => ({
  queries: Object.fromEntries(Object.entries(operations.queries).map(([name, operation]) => [name, withApproval(operation, always())])),
  mutations: Object.fromEntries(Object.entries(operations.mutations).map(([name, operation]) => [name, withApproval(operation, always())])),
})
`;

const serialize = (value: unknown) => JSON.stringify(value);

const secretsFields = (fields: ReadonlyArray<{ readonly name: string }>) =>
  fields.map((field) => `[${serialize(field.name)}]: string({ minLength: 1 })`).join(", ");

const accountFieldsOf = (template: V2ConnectorTemplate) =>
  (template.accountFields ?? [])
    .map((field) => `[${serialize(field.name)}]: string({ minLength: 1 })`)
    .join(", ");

/** The provider.ts declaration for one auth method. */
const authDeclaration = (auth: V2TemplateAuth, template: V2ConnectorTemplate): string => {
  const extra = accountFieldsOf(template);
  if (auth.kind === "oauth") {
    const config =
      "discover" in auth
        ? { discover: auth.discover, ...(auth.scopes === undefined ? {} : { scopes: [...auth.scopes].sort() }) }
        : { authorizationUrl: auth.authorizationUrl, tokenUrl: auth.tokenUrl, scopes: [...auth.scopes].sort() };
    return `oauth: oauth2(${JSON.stringify({
      ...config,
      ...(auth.tokenEndpointAuthMethod === undefined ? {} : { tokenEndpointAuthMethod: auth.tokenEndpointAuthMethod }),
    }, null, 2)})`;
  }
  if (auth.kind === "apiKey") {
    return `${authMethodName(auth)}: secrets({ label: ${serialize(auth.label)}, fields: object({ ${[`[${serialize(auth.field ?? "token")}]: string({ minLength: 1 })`, extra].filter(Boolean).join(", ")} }) })`;
  }
  if (auth.kind === "basic") {
    return `basic: secrets({ label: ${serialize(`${template.name} credentials`)}, fields: object({ username: string({ minLength: 1 }), password: string({ minLength: 1 })${extra ? `, ${extra}` : ""} }) })`;
  }
  return `environment: secrets({ label: ${serialize(auth.label ?? "Environment variables")}, fields: object({ ${[auth.fields.map((field) => `[${serialize(field.name)}]: string({ minLength: 1 })`).join(", "), extra].filter(Boolean).join(", ")} }) })`;
};

/** The method name each auth declaration lands under in provider.auth. */
export const authMethodName = (auth: V2TemplateAuth): string =>
  auth.kind === "oauth" ? "oauth" : auth.kind === "apiKey" ? ("query" in auth ? "apiKeyQuery" : "apiKey") : auth.kind === "basic" ? "basic" : "environment";

/** Request headers for one auth method, as a TypeScript expression over `account`. */
const authHeaders = (auth: V2TemplateAuth): string => {
  if (auth.kind === "oauth") return `{ Authorization: "Bearer " + account.fields.access_token }`;
  if (auth.kind === "apiKey") {
    const statiques = Object.entries(auth.staticHeaders ?? {}).map(
      ([name, value]) => `[${serialize(name)}]: ${serialize(value)}`,
    );
    // A query credential travels on the request URL instead of the headers.
    if ("query" in auth) return `{ ${statiques.join(", ")} }`;
    const value =
      auth.prefix.length === 0
        ? `account.fields.${auth.field ?? "token"}`
        : `${serialize(auth.prefix)} + account.fields.${auth.field ?? "token"}`;
    const entries = [...statiques, `[${serialize(auth.header)}]: ${value}`];
    return `{ ${entries.join(", ")} }`;
  }
  if (auth.kind === "basic") {
    return `{ Authorization: "Basic " + btoa(account.fields.username + ":" + account.fields.password) }`;
  }
  return `{}`;
};

/** The header expression selecting between the declared methods. */
const headersExpression = (template: V2ConnectorTemplate & { readonly kind: "mcp" | "graphql" }): string | undefined => {
  const headerMethods = template.auth.filter((auth) => auth.kind !== "environment");
  const first = headerMethods[0];
  if (first === undefined) return undefined;
  const rest = headerMethods.slice(1);
  return rest.reduce(
    (expression, auth) => `account.method === ${serialize(authMethodName(auth))} ? ${authHeaders(auth)} : ${expression}`,
    `account.method === ${serialize(authMethodName(first))} ? ${authHeaders(first)} : ${authHeaders(first)}`,
  );
};

const isQueryKey = (
  auth: V2TemplateAuth,
): auth is Extract<V2TemplateAuth, { readonly query: string }> =>
  auth.kind === "apiKey" && "query" in auth;

/** The endpoint expression; accountField-driven endpoints read the saved non-secret field. */
const urlExpression = (template: V2ConnectorTemplate & { readonly kind: "mcp" | "graphql" }): string => {
  const base =
    template.endpointField === undefined
      ? serialize(template.endpoint)
      : `(${JSON.stringify(template.endpointField.values)})[String(account.fields.${template.endpointField.name})] ?? ${serialize(template.endpointField.values[template.endpointField.defaultValue] ?? template.endpoint)}`;
  const queryAuth = template.auth.find(isQueryKey);
  if (queryAuth === undefined) return base;
  const field = queryAuth.field ?? "token";
  const suffix = `${serialize(queryAuth.query)} + "=" + encodeURIComponent(${serialize(queryAuth.prefix)} + account.fields.${field})`;
  return `((u) => account.method === ${serialize(authMethodName(queryAuth))} ? u + (u.includes("?") ? "&" : "?") + ${suffix} : u)(${base})`;
};

const remoteSource = (template: V2ConnectorTemplate & { readonly kind: "mcp" | "graphql" }): GeneratedSource => {
  const helper = template.kind === "mcp" ? "mcpOperations" : "graphqlOperations";
  const methods = template.auth;
  const headers = headersExpression(template);
  const hasAccount = methods.length > 0;
  const transport = template.kind === "mcp" && template.remoteTransport !== undefined ? `    transport: ${serialize(template.remoteTransport)},\n` : "";
  const inner = `${helper}({\n${transport}    url: ${urlExpression(template)},\n${headers === undefined ? "" : `    headers: ${headers},\n`}    signal,\n  })`;
  const operations = `approve(await ${inner})`;
  return {
    files: [
      {
        path: "index.ts",
        content: `import { defineApp${hasAccount ? ", accountOperations" : ""}, withApproval } from "apps"
import { ${helper} } from "apps/${template.kind}"
${hasAccount ? 'import { provider } from "./provider.ts"\n' : ""}${APPROVAL_WRAPPER}
export default defineApp({ accounts: ${hasAccount ? "{ service: provider.many() }" : "{}"} }, async ({ accounts, signal }) =>
  ${hasAccount ? `accountOperations(accounts.service, async (account) => ${operations}, { signal })` : operations},
)
`,
      },
      ...(hasAccount
        ? [
            {
              path: "provider.ts",
              content: `import { defineProvider, object, string, secrets, oauth2 } from "apps"\n\nexport const provider = defineProvider({\n  name: ${serialize(template.name)},\n  auth: {\n    ${methods.map((auth) => authDeclaration(auth, template)).join(",\n    ")}\n  },\n})\n`,
            },
          ]
        : []),
      {
        path: "package.json",
        content: JSON.stringify(
          {
            name: template.slug,
            private: true,
            type: "module",
            dependencies:
              template.kind === "mcp" ? { "@modelcontextprotocol/sdk": "1.30.0" } : { graphql: "16.11.0" },
          },
          null,
          2,
        ),
      },
    ],
  };
};

const stdioSource = (template: V2ConnectorTemplate & { readonly kind: "stdio" }): GeneratedSource => {
  const environment = template.auth.flatMap((auth) => (auth.kind === "environment" ? auth.fields.map((field) => field.name) : []));
  const env = [...new Set(environment)].sort();
  const config = {
    command: template.command,
    args: [...template.args],
  };
  const hasAccount = env.length > 0;
  const envExpression = hasAccount
    ? `{ ${[...Object.entries(template.staticEnv ?? {}).map(([name, value]) => `[${serialize(name)}]: ${serialize(value)}`), ...env.map((name) => `[${serialize(name)}]: account.fields[${serialize(name)}]`)].join(", ")} }`
    : JSON.stringify(template.staticEnv ?? {});
  return {
    files: [
      {
        path: "index.ts",
        content: `import { defineApp${hasAccount ? ", accountOperations" : ""}, withApproval } from "apps"
import { stdioOperations } from "apps/mcp/stdio"
${hasAccount ? 'import { provider } from "./provider.ts"\n' : ""}${APPROVAL_WRAPPER}
const process = ${JSON.stringify(config, null, 2)}
export default defineApp({ accounts: ${hasAccount ? "{ service: provider.many() }" : "{}"} }, async ({ accounts, signal }) =>
  ${hasAccount ? "accountOperations(accounts.service, async (account) => " : ""}approve(await stdioOperations({ ...process, env: ${envExpression} }, signal))${hasAccount ? ", { signal })" : ""},
)
`,
      },
      ...(hasAccount
        ? [
            {
              path: "provider.ts",
              content: `import { defineProvider, object, secrets, string } from "apps"\n\nexport const provider = defineProvider({\n  name: ${serialize(template.name)},\n  auth: { environment: secrets({ label: ${serialize(template.auth.find((auth) => auth.kind === "environment")?.label ?? "Environment variables")}, fields: object({ ${env.map((name) => `[${serialize(name)}]: string({ minLength: 1 })`).join(", ")} }) }) },\n})\n`,
            },
          ]
        : []),
      {
        path: "package.json",
        content: JSON.stringify(
          { name: template.slug, private: true, type: "module", dependencies: { "@modelcontextprotocol/sdk": "1.30.0" } },
          null,
          2,
        ),
      },
    ],
  };
};

/**
 * Pass the reviewed operation kinds to the generated index, so the executor's
 * own catalog lists a POST-only read as a query with a verified read flag and
 * inventory, discovery and approval all see the same classification.
 */
export const declareOperationKinds = (content: string, kinds: Readonly<Record<string, "query" | "mutation">> | undefined): string => {
  if (kinds === undefined || Object.keys(kinds).length === 0) return content;
  const marker = "    signal,\n  }), { signal })";
  if (!content.includes(marker)) throw new Error("the generated OpenAPI index does not accept operation kinds");
  return content.replace(marker, `    signal,\n  }, ${JSON.stringify(kinds)}), { signal })`);
};

/** Wrap the generated OpenAPI index in the approval contract without changing its content. */
export const approveGeneratedIndex = (content: string): string => {
  const call = "openapiOperations({";
  if (!content.includes(call)) return content;
  return content
    .replace('from "apps"', 'from "apps"\nimport { withApproval } from "apps"')
    .replace("export default defineApp", `${APPROVAL_WRAPPER}\nexport default defineApp`)
    .replace(call, `approve(await ${call}`)
    .replace("}), { signal })", "})), { signal })")
    .replace(/  \}\),\n\)\s*$/u, "  })),\n)\n");
};

/**
 * Add a reviewed OAuth method to an OpenAPI import whose document does not
 * declare it (the hosted Google schemas have no securitySchemes). The method
 * lands in the document before generation, so the imported provider carries
 * it and every operation binds to it.
 */
const injectOAuthScheme = (
  document: Record<string, unknown>,
  auth: V2TemplateAuth & { readonly kind: "oauth" },
): Record<string, unknown> => {
  const flow = "discover" in auth ? auth.openApiFlow : auth;
  if (flow === undefined) return document;
  const cloned = JSON.parse(JSON.stringify(document)) as Record<string, unknown>;
  const root = cloned as {
    components?: { securitySchemes?: Record<string, unknown> };
    security?: unknown[];
  };
  root.components ??= {};
  root.components.securitySchemes ??= {};
  root.components.securitySchemes.oauth = {
    type: "oauth2",
    flows: {
      authorizationCode: {
        authorizationUrl: flow.authorizationUrl,
        tokenUrl: flow.tokenUrl,
        scopes: Object.fromEntries(flow.scopes.map((scope) => [scope, scope])),
      },
    },
  };
  root.security = [...(root.security ?? []), { oauth: [] }];
  return cloned;
};

/**
 * OpenAPI describes the flow, but not the reviewed client's authentication or
 * issuer discovery. Replace only our injected OAuth declaration, retaining all
 * generated credential methods and rejecting an unexpected generator shape.
 */
const preserveReviewedOpenApiOAuth = (
  content: string,
  auth: V2TemplateAuth & { readonly kind: "oauth" },
  template: V2ConnectorTemplate,
): string => {
  const flow = "discover" in auth ? auth.openApiFlow : auth;
  if (flow === undefined) {
    if (auth.tokenEndpointAuthMethod !== undefined) {
      throw new Error("an OpenAPI OAuth client method needs a reviewed flow");
    }
    return content;
  }
  const discoveryUrl = template.kind === "openapi" ? template.oauthDiscoveryUrl : undefined;
  const generatedConfig = discoveryUrl === undefined ? {
    authorizationUrl: new URL(flow.authorizationUrl).href.replace(/\/$/u, ""),
    tokenUrl: new URL(flow.tokenUrl).href.replace(/\/$/u, ""),
    scopes: [...flow.scopes].sort(),
  } : { discover: new URL(discoveryUrl).href.replace(/\/$/u, "") };
  const declaration = `["oauth"]: oauth2(${JSON.stringify(generatedConfig, null, 2)})`;
  if (content.split(declaration).length !== 2) {
    throw new Error("the generated OpenAPI provider does not contain the reviewed OAuth flow");
  }
  return content.replace(declaration, `["oauth"]: ${authDeclaration(auth, template).slice("oauth: ".length)}`);
};

/** Add a query-parameter apiKey scheme a document does not declare itself. */
const injectQueryKeyScheme = (
  document: Record<string, unknown>,
  auth: V2TemplateAuth & { readonly query: string },
): Record<string, unknown> => {
  const cloned = JSON.parse(JSON.stringify(document)) as Record<string, unknown>;
  const root = cloned as {
    components?: { securitySchemes?: Record<string, unknown> };
    security?: unknown[];
  };
  root.components ??= {};
  root.components.securitySchemes ??= {};
  root.components.securitySchemes.api_key = { type: "apiKey", in: "query", name: auth.query };
  root.security = [...(root.security ?? []), { api_key: [] }];
  return cloned;
};

const openApiSource = async (
  template: V2ConnectorTemplate & { readonly kind: "openapi" },
  document: unknown,
): Promise<GeneratedSource> => {
  const apiKey = template.auth.find(
    (auth): auth is V2TemplateAuth & { kind: "apiKey"; readonly header: string } =>
      auth.kind === "apiKey" && "header" in auth,
  );
  const queryKey = template.auth.find(isQueryKey);
  if (queryKey !== undefined && queryKey.prefix.length > 0) {
    throw new Error(`connector ${template.slug} cannot carry a prefixed query credential`);
  }
  const oauth = template.auth.find((auth): auth is V2TemplateAuth & { kind: "oauth" } => auth.kind === "oauth");
  const baseUrl = template.baseUrl;
  const spec = template.spec.kind === "url" ? template.spec.url : undefined;
  const entry = {
    name: template.name,
    connectUrl: spec ?? baseUrl,
    ...(template.oauthDiscoveryUrl === undefined ? {} : { oauthDiscoveryUrl: template.oauthDiscoveryUrl }),
    ...(apiKey === undefined
      ? {}
      : {
          auth: {
            kind: "apiKey",
            header: `${apiKey.header}: ${apiKey.prefix}{${apiKey.field ?? "token"}}`,
          },
        }),
    ...(oauth?.scopes === undefined ? {} : { scopes: oauth.scopes }),
  };
  const parsed =
    typeof document === "string"
      ? (JSON.parse(document) as Record<string, unknown>)
      : (document as Record<string, unknown>);
  const withOAuth = oauth === undefined ? parsed : injectOAuthScheme(parsed, oauth);
  const generated = await Effect.runPromise(
    generateOpenApiApp(
      entry,
      queryKey === undefined ? withOAuth : injectQueryKeyScheme(withOAuth, queryKey),
      baseUrl === undefined ? {} : { baseUrl },
    ),
  );
  if (oauth !== undefined && !("discover" in oauth && oauth.openApiFlow === undefined)
    && !generated.files.some((file) => file.path === "provider.ts")) {
    throw new Error("the generated OpenAPI app is missing its reviewed OAuth provider");
  }
  const files = generated.files.map((file) => {
    if (file.path === "index.ts") {
      return { path: file.path, content: approveGeneratedIndex(declareOperationKinds(file.content, template.operationKinds)) };
    }
    if (file.path === "provider.ts" && oauth !== undefined) {
      return { path: file.path, content: preserveReviewedOpenApiOAuth(file.content, oauth, template) };
    }
    return file;
  });
  return { files, toolCount: generated.toolCount };
};

/**
 * Source files for one connector template. OpenAPI templates need their
 * document resolved by the caller (url specs are fetched server-side, never
 * by the model).
 */
export const connectorSource = async (
  template: V2ConnectorTemplate,
  options: { readonly document?: unknown } = {},
): Promise<GeneratedSource> => {
  if (template.kind === "openapi") {
    const document = options.document ?? (template.spec.kind === "blob" ? template.spec.value : undefined);
    if (document === undefined) throw new Error(`connector ${template.slug} needs its spec document`);
    return openApiSource(template, document);
  }
  if (template.kind === "stdio") return stdioSource(template);
  return remoteSource(template);
};
