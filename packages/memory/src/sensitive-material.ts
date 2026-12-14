export class MemorySafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemorySafetyError";
  }
}

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /xox[baprs]-[A-Za-z0-9-]{20,}/gi,
  /xapp-[A-Za-z0-9-]{20,}/gi,
  /gh[opsu]_[A-Za-z0-9_]{30,}/gi,
  /github_pat_[A-Za-z0-9_]{80,}/gi,
  /AKIA[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/gi,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)(?!\[redacted\]@)[^\s@/]+@/gi
];

const CREDENTIAL_KEY = String.raw`(?:authorization|proxy[-_]?authorization|x[-_]?api[-_]?key|api[-_]?key|api[-_]?token|oauth(?:[-_ ]?(?:access|refresh))?[-_ ]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|auth(?:entication|orization)?|tokens?|cookies?|set[-_]?cookie|session[-_ ]?(?:token|cookie|secret)|passwords?|passwd|credentials?|secrets?|recovery(?:[-_ ]?(?:code|material))?)`;
const CREDENTIAL_VALUE = String.raw`(?:\\?"(?:\\.|[^"\\\r\n])*\\?"|\\?'(?:\\.|[^'\\\r\n])*\\?'|[^\r\n,}]*)`;
const CREDENTIAL_ASSIGNMENT = new RegExp(
  String.raw`\b(${CREDENTIAL_KEY})(\\?["'])?(\s*[:=]\s*)(${CREDENTIAL_VALUE})`,
  "gi"
);
const CREDENTIAL_SCHEME = /\b(?:basic|bearer|token|api[-_]?key)\s+[A-Za-z0-9._~+/=:-]+/gi;
const SENSITIVE_KEY_PARTS = new Set([
  "access", "api", "apikey", "auth", "authentication", "authorization", "bearer", "client", "cookie", "cookies", "credential", "credentials", "key", "oauth", "password", "passwords", "passwd", "private", "recovery", "refresh", "secret", "secrets", "token", "tokens"
]);
// Catches short request / approval ids (e.g. 8F3b12-c7A9-4d5E, 16 chars) as well as long API keys.
const HIGH_ENTROPY_TOKEN = /\b(?=[A-Za-z0-9_-]{16,}\b)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g;
const BASE64_CANDIDATE = /\b[A-Za-z0-9+/]{8,}={0,2}\b/g;

function patternMatches(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(text);
}

function decodedBase64(value: string): string | null {
  // Match Buffer's base64 leniency without importing Node into browser cards:
  // stop at padding, ignore non-alphabet bytes and discard an incomplete sextet.
  const alphabet = value.split("=", 1)[0]!.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
  const unpadded = alphabet.length % 4 === 1 ? alphabet.slice(0, -1) : alphabet;
  try {
    const decoded = atob(unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "="));
    if (!/^[\x20-\x7E]+$/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function decodedBase64ContainsSensitiveMaterial(value: string): boolean {
  const decoded = decodedBase64(value);
  if (decoded == null) return false;
  if (/^[^:\s]{1,128}:[^\s]{0,256}$/.test(decoded)) return true;
  if (containsUnredactedCredentialLine(decoded) || patternMatches(CREDENTIAL_SCHEME, decoded)) return true;
  if (SECRET_VALUE_PATTERNS.some((pattern) => patternMatches(pattern, decoded))) return true;
  HIGH_ENTROPY_TOKEN.lastIndex = 0;
  return HIGH_ENTROPY_TOKEN.test(decoded);
}

function containsSensitiveBase64(text: string): boolean {
  BASE64_CANDIDATE.lastIndex = 0;
  return [...text.matchAll(BASE64_CANDIDATE)].some((match) => decodedBase64ContainsSensitiveMaterial(match[0]));
}

function containsUnredactedCredentialLine(text: string): boolean {
  CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  for (const match of text.matchAll(CREDENTIAL_ASSIGNMENT)) {
    if (credentialValue(match[4] ?? "").value !== "[redacted]") return true;
  }
  return false;
}

function credentialValue(raw: string): { opening: string; closing: string; trailingWhitespace: string; value: string } {
  const trimmed = raw.trimEnd();
  const trailingWhitespace = raw.slice(trimmed.length);
  for (const quote of ['\\"', "\\'", '"', "'"]) {
    if (trimmed.startsWith(quote) && trimmed.endsWith(quote) && trimmed.length >= quote.length * 2) {
      return {
        opening: quote,
        closing: quote,
        trailingWhitespace,
        value: trimmed.slice(quote.length, -quote.length).trim()
      };
    }
  }
  return { opening: "", closing: "", trailingWhitespace, value: trimmed.trim() };
}

export function containsSensitiveMaterial(value: unknown): boolean {
  const text = String(value ?? "");
  const matchedPattern = [CREDENTIAL_SCHEME, ...SECRET_VALUE_PATTERNS].some((pattern) => patternMatches(pattern, text));
  HIGH_ENTROPY_TOKEN.lastIndex = 0;
  return containsUnredactedCredentialLine(text) || matchedPattern || HIGH_ENTROPY_TOKEN.test(text) || containsSensitiveBase64(text);
}

/**
 * Third-party skill documents legitimately discuss credentials: setup
 * headings, variable names, and placeholder values are not secrets. This is a
 * weaker bar than containsSensitiveMaterial, which protects memory and
 * first-party config: imported text is rejected only when a value is actually
 * shaped like a live credential rather than documented placeholder prose.
 */
const CREDENTIAL_PLACEHOLDER_WORDS =
  /example|samples?|placeholder|changeme|change[-_ ]?me|dummy|fake|redacted|not[-_ ]?real|n\/a|\b(?:tests?|testing|demo|demos|your|insert|paste|enter|here|setup|config|replace|fill[-_ ]?in|todo|fixme|none|null|undefined)\b/iu;
// A value whose every part is a credential-ish word (your_api_key, mypassword,
// Bearer token123) is a label, not a secret. The word list is closed so a PEM
// header like "BEGIN RSA PRIVATE KEY" cannot pass through "private key".
const COMMON_CREDENTIAL_LABEL =
  /^(?:(?:your|my|the|a|an|x|api|test|fake|dummy|example|sample|placeholder|service|provider|anon|public|private|secret|access|user|client|app|bearer|auth|token|key|password|passwd|credential|value|setup|config|id)\d*[-_ .]?){1,6}$/iu;
const PLACEHOLDER_SHAPE = /^(?:\[redacted\]|<[^>]*>|\{[^}]*\}|\[[^\]]*\]|\.{2,}|\*{2,}|x{3,}|z{3,}|-{2,}|_{2,}|0{3,}|\?{2,}|#{2,}|\$+)$/iu;
const SEQUENTIAL_VALUE = /^(?:0123|1234|2345|3456|4567|5678|6789|7890|abcd|bcde|qwer|asdf|aaaa)/iu;

/**
 * A credential value looks live when it is not placeholder prose and it is
 * shaped like a real secret: a known token form or a high-entropy string. An
 * ordinary word or short value in a credential position cannot be told apart
 * from documentation, so it does not count.
 */
function credentialValueLooksLive(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 6 || trimmed === "[redacted]") return false;
  const normalized = trimmed.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/gu, "");
  if (!normalized || PLACEHOLDER_SHAPE.test(trimmed) || PLACEHOLDER_SHAPE.test(normalized)) return false;
  if (/^([A-Za-z0-9])\1{3,}$/u.test(normalized)) return false;
  if (SEQUENTIAL_VALUE.test(normalized)) return false;
  if (CREDENTIAL_PLACEHOLDER_WORDS.test(normalized)) return false;
  if (COMMON_CREDENTIAL_LABEL.test(normalized)) return false;
  if (SECRET_VALUE_PATTERNS.some((pattern) => patternMatches(pattern, trimmed))) return true;
  HIGH_ENTROPY_TOKEN.lastIndex = 0;
  return HIGH_ENTROPY_TOKEN.test(normalized);
}

function liveCredentialInText(text: string, allowBase64: boolean): boolean {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      // The URL-password pattern captures scheme://user:; the candidate is the
      // password segment. Every other pattern's whole match is the candidate.
      const candidate = match[1] !== undefined ? match[0].slice(match[1].length).replace(/@$/u, "") : match[0];
      if (credentialValueLooksLive(candidate)) return true;
    }
  }
  CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  for (const match of text.matchAll(CREDENTIAL_ASSIGNMENT)) {
    if (credentialValueLooksLive(credentialValue(match[4] ?? "").value)) return true;
  }
  CREDENTIAL_SCHEME.lastIndex = 0;
  for (const match of text.matchAll(CREDENTIAL_SCHEME)) {
    const token = match[0].replace(/^\S+\s+/u, "");
    if (credentialValueLooksLive(token)) return true;
  }
  if (allowBase64) {
    BASE64_CANDIDATE.lastIndex = 0;
    for (const match of text.matchAll(BASE64_CANDIDATE)) {
      const decoded = decodedBase64(match[0]);
      if (decoded !== null && liveCredentialInText(decoded, false)) return true;
    }
  }
  return false;
}

/** Imported documents pass when they only discuss credentials; a live-shaped secret still blocks. */
export function containsLiveCredential(value: unknown): boolean {
  return liveCredentialInText(String(value ?? ""), true);
}

export function assertSafeMemoryText(value: unknown, label: string): void {
  if (containsSensitiveMaterial(value)) {
    throw new MemorySafetyError(`${label} contains sensitive material`);
  }
}

export function redactSensitiveText(value: string, redactHighEntropy = false): string {
  let text = value.replace(CREDENTIAL_ASSIGNMENT, (_match, key: string, keyQuote: string | undefined, separator: string, rawValue: string) => {
    const { opening, closing, trailingWhitespace } = credentialValue(rawValue);
    return `${key}${keyQuote || ""}${separator}${opening}[redacted]${closing}${trailingWhitespace}`;
  })
    .replace(CREDENTIAL_SCHEME, (match) => `${match.split(/\s+/, 1)[0]} [redacted]`);
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (_match, capture: unknown) => typeof capture === "string" ? `${capture}[redacted]@` : "[redacted]");
  }
  text = text.replace(BASE64_CANDIDATE, (match) => decodedBase64ContainsSensitiveMaterial(match) ? "[redacted]" : match);
  if (redactHighEntropy) text = text.replace(HIGH_ENTROPY_TOKEN, "[redacted]");
  return text;
}

export function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const parts = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((part) => SENSITIVE_KEY_PARTS.has(part));
}

export function redactSensitiveValue(value: unknown): unknown {
  if (typeof value === "string") return redactSensitiveText(value, true);
  if (Array.isArray(value)) return value.map(redactSensitiveValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      isSensitiveKey(key) ? "[redacted]" : redactSensitiveValue(child)
    ]));
  }
  return value;
}
