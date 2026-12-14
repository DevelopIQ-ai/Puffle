/**
 * Names and prose checks shared by the runtime and its tests.
 *
 * What survives here is deliberately small: the catalog steps model-written
 * code may call
 * (`modelMayUseExecutorCall`), the connector label shown on an approval card
 * (`connectionServiceName`), and the handoff scan the runtime refuses
 * (`looksLikeHandoff`). The v1 claim ledger, delegated-catalog surface, and
 * model-code policies that guarded remote executor writes are gone with the
 * remote executor.
 */

/** A paused call's `connector.scope.account.tool` address, or null for another shape. */
export function pausedCallRule(call: string | null): { connector: string; scope: "org" | "user"; tool: string } | null {
  const parts = call?.split(".") ?? [];
  if (parts.length < 4 || (parts[1] !== "org" && parts[1] !== "user")) return null;
  return { connector: parts[0]!, scope: parts[1], tool: parts.slice(3).join(".") };
}

/**
 * Executor's own tools are never guarded. A block over them is how an instance
 * locks itself out: a rule that catches `policies.create` cannot be taken back
 * off through the same door it closed.
 */
export const RESERVED_INTEGRATION = "executor";

/**
 * The catalog steps model-written code may use, named one by one.
 *
 * Executor asks a person about each of these by default, its own bookkeeping
 * included, so registering a definition or making a connection stops a run the
 * same way a refund does. None of them reaches the person's own service, all of
 * them are steps of a connect somebody asked for in words or with a button, and
 * a card put up for one is a four minute window in which the paused execution is
 * lost and the connect ends half done with nothing on screen. So a workspace
 * gets an org-owned approve row over them once, and executor stops stopping.
 * Credential inventory, OAuth state and policy operations are deliberately
 * absent. Puffle performs those through fixed trusted programs, while exposing
 * them here would let one member inspect or alter another member's connection.
 *
 * Named rather than wildcarded, because the point is that nothing else rides
 * along: no rule change, nothing that removes a connection or a client a person
 * is using, and no handoff, which puffle refuses outright anyway. A step this
 * list has never heard of is refused from model-written code, which is the safe
 * way for it to be out of date.
 */
export const SETUP_ALLOWED = [
  // Registration of a genuinely no-auth connector creates its empty account
  // as part of the same Executor operation. It carries no saved credential.
  "executor.coreTools.connections.create",
  "executor.coreTools.integrations.detect",
  "executor.coreTools.integrations.list",
  "executor.graphql.addIntegration",
  "executor.graphql.getIntegration",
  "executor.coreTools.graphql.addIntegration",
  "executor.coreTools.graphql.getIntegration",
  "executor.mcp.addServer",
  "executor.mcp.getServer",
  "executor.mcp.probeEndpoint",
  "executor.coreTools.mcp.addServer",
  "executor.coreTools.mcp.getServer",
  "executor.coreTools.mcp.probeEndpoint",
  "executor.openapi.addSpec",
  "executor.openapi.previewSpec",
  "executor.coreTools.openapi.addSpec",
  "executor.coreTools.openapi.previewSpec"
];

const MODEL_EXECUTOR_CALLS = new Set(SETUP_ALLOWED);

/**
 * The only Executor control-plane calls model-written code may make.
 *
 * These are catalog discovery and connector registration. Connections, OAuth
 * state, providers and policies are Puffle's trusted server paths instead. If
 * model code could reach them, it could list another member's account metadata
 * or change the policy whose pause lets Puffle verify a private owner.
 */
export function modelMayUseExecutorCall(call: string): boolean {
  return MODEL_EXECUTOR_CALLS.has(call);
}


/**
 * A short public name for the service a registration call is adding.
 *
 * This value is shown on an approval card and stored beside the paused run. It
 * is deliberately extracted only from literal registration metadata, never
 * from a tool result or a credential field. React escapes it when rendered,
 * and the tight character and length bounds keep it a label rather than prose.
 */
export function connectionServiceName(code: string): string | null {
  const start = CONNECTING
    .map((surface) => code.indexOf(surface))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0];
  if (start === undefined) return null;
  const registration = code.slice(start, start + 8_000);
  for (const field of ["displayName", "label", "title", "name", "slug"]) {
    const found = new RegExp(`\\b${field}\\s*:\\s*(["'])([^"'\\r\\n]{1,80})\\1`, "u").exec(registration);
    const label = found?.[2] === undefined ? null : connectionServiceDisplayName(found[2]);
    if (label !== null) return label;
  }
  return null;
}

/**
 * Turns registration metadata into the connector name shown to a person.
 *
 * OpenAPI registrations often put an authentication label such as "Seer API
 * Token" before the specification title. That label describes the field the
 * person will fill in later, not the service they are approving now. Removing
 * only well-known credential and connector suffixes keeps this provider-neutral
 * while leaving the actual brand name intact.
 */
export function connectionServiceDisplayName(value: string): string | null {
  const trimmed = value.trim();
  if (!/[A-Za-z]/u.test(trimmed) || [...trimmed].some((character) => "<>={}[]`".includes(character))) return null;
  if (/^authorization$/iu.test(trimmed) || /^x[-_].*(?:key|token)$/iu.test(trimmed)) return null;
  let words = trimmed
    .replace(/[-_]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  words = words
    .replace(/\s+(?:(?:personal\s+)?(?:access\s+)?(?:api\s+)?(?:token|key)|credentials?|secret|password|authentication|auth)(?:\s+(?:field|value))?$/iu, "")
    .replace(/\s+(?:api|oauth|mcp(?:\s+server)?|plugin|connector|integration)$/iu, "")
    .trim();
  if (words.length === 0 || words.length > 80) return null;
  return words
    .split(" ")
    .map((word) => {
      const upper = word.toUpperCase();
      if (["AI", "API", "MCP", "CRM", "DNS"].includes(upper)) return upper;
      return `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;
    })
    .join(" ");
}

const CONNECTING = [
  "connections.create",
  "connections.createHandoff",
  "connections.refresh",
  "integrations.list",
  "oauth.start",
  "oauth.clients.create",
  "mcp.addServer",
  "openapi.addSpec"
];

/**
 * The calls that exist only to hand a person a page of executor's own.
 *
 * A handoff answers with an address on the workspace's instance, and a person
 * clicking it lands in a second product with its own words for everything. That
 * is not something to be careful about, it is something puffle does not do: a key
 * is typed into puffle's own secure chat form, which posts it to puffle's
 * server. So code that reaches for one is refused before it is sent.
 *
 * Only code is refused. A program that names one in a comment, a string it
 * prints, or a word it searches its own notes for is doing no such thing, and
 * refusing that would stop honest work over a mention.
 *
 * The name itself is what is looked for, wherever prose is not, because a call
 * has too many shapes to list: `connections?.createHandoff()`,
 * `connections["createHandoff"]()`, an aliased receiver, a destructured
 * function. Code that reaches for the name at all is reaching for the address.
 */
const HANDOFF = /\bcreateHandoff\b/u;

/**
 * The code with its prose blanked out: comments, and the text of quoted strings
 * and templates. Every character kept sits where it did, so nothing that is code
 * is ever joined to something that is not.
 *
 * A program that prints the name of a handoff, searches its notes for it, or says
 * in a comment that it will not use one is doing no such thing, so that text is
 * not code and is not read as any. The source is walked once rather than pattern
 * matched, because a template holds code in its `${}` and prose everywhere else,
 * and either one can hold a quote, a comment or a brace that would end the other
 * early if each kind of prose were taken out on its own. A pattern between two
 * slashes is taken out for the same reason: its own quotes and braces are not
 * the code's.
 */
function withoutProse(code: string, everySlashOpensAPattern: boolean): string {
  const kept: string[] = [];
  const inTemplate: boolean[] = [false];
  const braces: number[] = [0];
  let at = 0;

  const blank = (through: number): void => {
    for (; at < through && at < code.length; at++) kept.push(" ");
  };

  const keep = (through: number): void => {
    for (; at < through && at < code.length; at++) kept.push(code[at]);
  };

  /**
   * A quoted name straight after a `[` is a property being reached for, not
   * prose: `connections["createHandoff"]` is the call written another way. So
   * that one is kept as the code it is, while the same words in a message or a
   * search go the way of every other string.
   */
  const namingAProperty = (): boolean => {
    for (let back = kept.length - 1; back >= 0; back--) {
      if (/\s/u.test(kept[back])) continue;
      return kept[back] === "[";
    }
    return false;
  };

  /**
   * Whether the thing before here was a value, which is what tells a `/` that
   * divides from one that opens a pattern. A pattern can hold a quote, a `//`,
   * or a brace of its own, so one read as division ends the enclosing quote or
   * comment early and the code after it stops being read as code. Prose that
   * was blanked counts as the value it was, since `"a" / b` divides.
   */
  let afterValue = false;

  /**
   * The end of a pattern, or nothing if this `/` only looked like one. A `/`
   * inside `[]` is a character, and a pattern does not run past its line, so
   * anything unterminated is read as division and its text stays code. Failing
   * that way keeps a later real call visible rather than blanked away.
   */
  const patternEnds = (from: number): number => {
    let cursor = from + 1;
    let inClass = false;
    while (cursor < code.length) {
      const char = code[cursor];
      if (char === "\n") return -1;
      if (char === "\\") {
        cursor += 2;
        continue;
      }
      if (inClass) {
        if (char === "]") inClass = false;
      } else if (char === "[") inClass = true;
      else if (char === "/") {
        cursor++;
        while (cursor < code.length && /[a-z]/u.test(code[cursor])) cursor++;
        return cursor;
      }
      cursor++;
    }
    return -1;
  };

  while (at < code.length) {
    const here = code[at];
    const next = code[at + 1];

    if (inTemplate[inTemplate.length - 1]) {
      if (here === "\\") blank(at + 2);
      else if (here === "`") {
        inTemplate.pop();
        braces.pop();
        afterValue = true;
        blank(at + 1);
      } else if (here === "$" && next === "{") {
        inTemplate.push(false);
        braces.push(0);
        afterValue = false;
        blank(at + 2);
      } else blank(at + 1);
      continue;
    }

    if (here === "/" && next === "*") {
      const close = code.indexOf("*/", at + 2);
      blank(close === -1 ? code.length : close + 2);
      continue;
    }
    if (here === "/" && next === "/") {
      const line = code.indexOf("\n", at);
      blank(line === -1 ? code.length : line);
      continue;
    }
    if (here === '"' || here === "'" || (here === "`" && namingAProperty())) {
      let end = at + 1;
      while (end < code.length && code[end] !== here && code[end] !== "\n") {
        end += code[end] === "\\" ? 2 : 1;
      }
      afterValue = true;
      const through = Math.min(end + 1, code.length);
      // Only a plain name is kept, so nothing kept here can hold a brace or a
      // quote of its own and change how the code around it reads.
      const name = /^[A-Za-z_$][\w$]*$/u.test(code.slice(at + 1, end));
      if (name && namingAProperty()) keep(through);
      else blank(through);
      continue;
    }
    if (here === "/" && (!afterValue || everySlashOpensAPattern)) {
      const ends = patternEnds(at);
      if (ends !== -1) {
        afterValue = true;
        blank(ends);
        continue;
      }
    }
    if (here === "`") {
      inTemplate.push(true);
      braces.push(0);
      blank(at + 1);
      continue;
    }
    if (here === "}" && braces[braces.length - 1] === 0 && inTemplate.length > 1) {
      inTemplate.pop();
      braces.pop();
      afterValue = true;
      blank(at + 1);
      continue;
    }
    if (here === "{") braces[braces.length - 1]++;
    else if (here === "}") braces[braces.length - 1]--;
    if (!/\s/u.test(here)) afterValue = /[\w$)\]]/u.test(here);
    kept.push(here);
    at++;
  }

  return kept.join("");
}

/**
 * Whether this code reaches for a handoff.
 *
 * A `/` after a value divides in some programs and opens a pattern in others,
 * and no lexer settles that without parsing, so the source is read both ways and
 * either reading naming the call is enough. Read only one way, a pattern holding
 * a backtick would open a template over the rest of the program and blank a real
 * call away; read only the other, a division would end a quote early.
 */
export function looksLikeHandoff(code: string): boolean {
  return HANDOFF.test(withoutProse(code, false)) || HANDOFF.test(withoutProse(code, true));
}
