export type RedactionCategory = "private_key" | "authorization" | "cookie" | "assignment" | "jwt" | "database_url" | "url_credentials" | "signed_url" | "data_url" | "provider_token" | "credential_block";
export interface RedactedPrompt { text: string; categories: RedactionCategory[]; }

const INLINE_IMAGE_LIMIT = 5 * 1024 * 1024;
const inlineImage = /data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})/giu;

function validInlineImage(mediaType: string, encoded: string): boolean {
  if (encoded.length > Math.ceil(INLINE_IMAGE_LIMIT * 4 / 3) + 4 || encoded.length % 4 !== 0) return false;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > INLINE_IMAGE_LIMIT) return false;
  const canonical = bytes.toString("base64");
  if (canonical !== encoded) return false;
  if (mediaType.toLowerCase() === "image/png") {
    return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mediaType.toLowerCase() === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mediaType.toLowerCase() === "image/gif") return bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a";
  return bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
}

const patterns: Array<[RedactionCategory, RegExp]> = [
  ["private_key", /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/giu],
  ["authorization", /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]+=*/giu],
  ["cookie", /\b(?:cookie|set-cookie|session(?:[_-]?token)?)\s*[=:]\s*[^\s;,&]+/giu],
  ["assignment", /["']?(?:password|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|refresh[_-]?token|private[_-]?key)["']?\s*[=:]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/giu],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu],
  ["provider_token", /\b(?:sk-(?:live|proj|ant|or|svcacct)-|sk_live_|gh[opsu]_|github_pat_|xox[baprs]-|AIza|ya29\.|AKIA|pplx-|phc_|pat_|npm_|hf_)[A-Za-z0-9_./=-]{12,}|\bsk-[A-Za-z0-9_-]{20,}\b/gu],
  ["database_url", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+[^\s]*/giu],
  ["url_credentials", /\b(?:https?|amqps?|ftps?|sftp):\/\/[^\s/@]+:[^\s/@]+@[^\s]+/giu],
  ["signed_url", /([?&](?:X-Amz-(?:Algorithm|Credential|Date|Expires|Security-Token|Signature)|X-Goog-(?:Algorithm|Credential|Date|Expires|Signature)|(?:sig|signature|token|access_token|api[_-]?key))=)[^&#\s]+/giu],
  ["data_url", /\bdata:[^,\s]+,[^\s]+/giu],
  ["credential_block", /\b[A-Za-z0-9+/]{160,}={0,2}\b/gu]
];

/** Keeps operator content while removing credential-shaped values. */
export function redactPrompt(input: unknown): RedactedPrompt | undefined {
  if (typeof input !== "string") return undefined;
  let text = input.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  const categories: RedactionCategory[] = [];
  for (const [category, expression] of patterns) {
    let matched = false;
    text = text.replace(expression, (_value, prefix: string | undefined) => {
      matched = true;
      return category === "signed_url" && typeof prefix === "string" ? `${prefix}[REDACTED_SIGNED_URL]` : `[REDACTED_${category.toUpperCase()}]`;
    });
    if (matched) categories.push(category);
  }
  return { text, categories };
}

/** Keeps validated raster images while applying the normal credential redaction to everything around them. */
export function redactPromptPreservingImages(input: unknown): RedactedPrompt | undefined {
  if (typeof input !== "string") return undefined;
  let start = 0;
  let text = "";
  let preservedEncodedBytes = 0;
  const categories = new Set<RedactionCategory>();
  for (const match of input.matchAll(inlineImage)) {
    const [value, mediaType, encoded] = match;
    const overAggregateLimit = encoded !== undefined
      && preservedEncodedBytes + encoded.length > Math.ceil(INLINE_IMAGE_LIMIT * 4 / 3) + 4;
    if (match.index === undefined || !mediaType || !encoded || overAggregateLimit || !validInlineImage(mediaType, encoded)) continue;
    const prefix = redactPrompt(input.slice(start, match.index));
    text += prefix?.text ?? "";
    for (const category of prefix?.categories ?? []) categories.add(category);
    text += value;
    preservedEncodedBytes += encoded.length;
    start = match.index + value.length;
  }
  const suffix = redactPrompt(input.slice(start));
  text += suffix?.text ?? "";
  for (const category of suffix?.categories ?? []) categories.add(category);
  return { text, categories: [...categories] };
}
